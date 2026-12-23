// A sender's turn at its endpoint (M12-13; PADR-050): may a request go now, and which delivery? Everything is decided under
// the endpoint's row lock, in one short transaction that commits before anything is sent.
//
//  * The delivery becomes `sending` with a lease and one more attempt. That attempt number is its fence: only the sender that
//    got it may record how it ended (outcome.ts).
//  * What can never be sent any more is closed here: `dropped` when nobody may get it (endpoint deleted, client disabled),
//    `dead` when the endpoint is paused or disabled (it can be replayed, M12-14).
//  * A tenant that is suspended, in maintenance or offboarding: nothing is taken, nothing is closed, nothing is counted.
import { sql, type TenantTx } from '../db/index.ts';
import { WEBHOOK_AT_ONCE } from './fan-out.ts';

/** Longer than one attempt can take: 5 s for the keys and 15 s for the request. */
export const WEBHOOK_LEASE_MS = 60_000;
/** Attempts per delivery; the times between them are in outcome.ts. */
export const WEBHOOK_MAX_ATTEMPTS = 10;
/** Per endpoint: 5 requests a second over time, at most 10 in one go (PADR-050 asks for a rate and gives no number). */
export const WEBHOOK_INTERVAL_MS = 200;
export const WEBHOOK_BURST = 10;
/** A request that goes this much later than it could have gone was held (maintenance, suspension, a worker that was down). */
const HELD_MS = 10 * 60_000;
const CLOSE_BATCH = 1_000;

export interface Turn {
  deliveryId: string;
  attempt: number;
  startedAt: Date;
  /** `ping`: a test a person asked for (history.ts); it has no entry */
  kind: 'change' | 'ping';
  entryId: string | null;
  createdAt: Date;
  endpoint: { id: string; url: string; clientId: string };
}

export interface EndpointRow {
  id: string;
  service_client_id: string;
  url: string | null;
  state: 'healthy' | 'failing' | 'paused' | 'disabled';
  consecutive_failures: number;
  failing_since: Date | null;
  last_success_at: Date | null;
  slow_until: Date | null;
  next_send_at: Date | null;
}

/** NO KEY UPDATE: the feed can go on adding deliveries for the endpoint (their foreign key takes a KEY SHARE lock). */
export const lockSending = (tx: TenantTx, endpointId: string): Promise<EndpointRow | undefined> =>
  tx.db
    .selectFrom('platform.webhook_endpoint')
    .select([
      'id',
      'service_client_id',
      'url',
      'state',
      'consecutive_failures',
      'failing_since',
      'last_success_at',
      'slow_until',
      'next_send_at',
    ])
    .where('id', '=', endpointId)
    .forNoKeyUpdate()
    .executeTakeFirst();

/** Why nothing of this endpoint is sent any more, or null. */
async function closedBecause(tx: TenantTx, e: EndpointRow): Promise<['dropped' | 'dead', string] | null> {
  if (e.url === null) return ['dropped', 'endpoint_deleted'];
  const client = await tx.db
    .selectFrom('iam.service_client')
    .select('status')
    .where('id', '=', e.service_client_id)
    .executeTakeFirst();
  if (client?.status !== 'active') return ['dropped', 'client_disabled'];
  if (e.state === 'paused') return ['dead', 'endpoint_paused'];
  if (e.state === 'disabled') return ['dead', 'endpoint_disabled'];
  return null;
}

const tenantRuns = async (tx: TenantTx): Promise<boolean> => {
  const t = await tx.db
    .selectFrom('platform.tenant')
    .select(['state', 'mode'])
    .where('id', '=', tx.tenantId)
    .executeTakeFirst();
  return t?.state === 'active' && t.mode === 'normal';
};

/**
 * A sender that died left its delivery behind: due again since its lease ended, or dead when that was its last attempt. A ping is
 * tried once, so it is dead. `died`: a change did, which somebody must be told.
 */
const takeBack = async (tx: TenantTx, endpointId: string, now: Date): Promise<{ died: boolean }> => {
  const over = sql`(kind = 'ping' or attempts >= ${WEBHOOK_MAX_ATTEMPTS})`;
  const r = await sql<{ state: string; kind: string }>`
    update platform.webhook_delivery
       set state = case when ${over} then 'dead' else 'waiting' end,
           finished_at = case when ${over} then ${now}::timestamptz end,
           lease_until = null, next_attempt_at = lease_until, last_error = 'interrupted',
           last_status = null, last_duration_ms = null
     where endpoint_id = ${endpointId} and state = 'sending' and lease_until < ${now}
    returning state, kind`.execute(tx.db);
  return { died: r.rows.some((d) => d.state === 'dead' && d.kind === 'change') };
};

const sendingNow = async (tx: TenantTx, endpointId: string): Promise<{ n: number; until: Date | null }> => {
  const r = await sql<{ n: number; until: Date | null }>`
    select count(*)::int as n, min(lease_until) as until from platform.webhook_delivery
     where endpoint_id = ${endpointId} and state = 'sending'`.execute(tx.db);
  return r.rows[0] ?? { n: 0, until: null };
};

/**
 * The clock of `paused` (`failing_since`) runs only while a change that was tried and failed is still owed. Called when a delivery
 * ended without an answer that says so itself: the clock then starts at the oldest one that is left, or stops when there is none.
 */
export async function keepFailingSince(tx: TenantTx, endpointId: string): Promise<void> {
  await sql`
    update platform.webhook_endpoint e
       set failing_since = (select case when count(*) > 0 then greatest(e.failing_since, min(d.created_at)) end
                              from platform.webhook_delivery d
                             where d.endpoint_id = ${endpointId} and d.state in ('waiting', 'sending')
                               and d.kind = 'change' and d.attempts > 0)
     where e.id = ${endpointId} and e.failing_since is not null`.execute(tx.db);
}

/**
 * A new address, or an endpoint that is turned on again: what still waits is due now and has all its attempts. One that is being sent
 * right now is not touched; its sender writes how that ended.
 */
export async function startAgain(tx: TenantTx, endpointId: string, now: Date): Promise<void> {
  await sql`
    update platform.webhook_delivery set attempts = 0, next_attempt_at = least(next_attempt_at, ${now})
     where endpoint_id = ${endpointId} and state = 'waiting' and attempts > 0`.execute(tx.db);
}

/** Until when the endpoint takes no request, or null: `Retry-After`, the pause of a failing endpoint, and its rate. */
function waitsUntil(e: EndpointRow, now: Date): Date | null {
  const rate =
    e.next_send_at === null ? 0 : e.next_send_at.getTime() - (WEBHOOK_BURST - 1) * WEBHOOK_INTERVAL_MS;
  const until = Math.max(rate, e.slow_until?.getTime() ?? 0);
  return until > now.getTime() ? new Date(until) : null;
}

/** An attempt this long marks its endpoint as slow, also when it ended well. */
export const WEBHOOK_SLOW_MS = 5_000;
const SLOW_MEMORY_MS = 10 * 60_000;
/**
 * One request at a time for an endpoint that is failing (a probe, not the whole queue), and for one that was slow in the last
 * 10 minutes: its `slow_until` then lies in the past. So a slow receiver takes one place of the pool, not two.
 */
const atOnce = (e: EndpointRow, now: Date): number =>
  e.state === 'failing' || (e.slow_until !== null && e.slow_until.getTime() > now.getTime() - SLOW_MEMORY_MS)
    ? 1
    : WEBHOOK_AT_ONCE;

/** The caller has checked, in this transaction, that its work item is still its own. */
export async function takeTurn(
  tx: TenantTx,
  endpointId: string,
  now: Date,
  /** a delivery died here, without an answer of the receiver */
  onDeath: () => Promise<void>,
): Promise<Turn | null> {
  let e = await lockSending(tx, endpointId);
  if (!e || !(await tenantRuns(tx))) return null;
  if ((await takeBack(tx, endpointId, now)).died) {
    await onDeath();
    await keepFailingSince(tx, endpointId);
    e = (await lockSending(tx, endpointId)) ?? e;
  }
  const closed = await closedBecause(tx, e);
  if (closed) {
    await sql`
      update platform.webhook_delivery
         set state = ${closed[0]}, finished_at = ${now}, last_error = ${closed[1]}
       where id in (select id from platform.webhook_delivery
                     where endpoint_id = ${endpointId} and state = 'waiting' limit ${CLOSE_BATCH})`.execute(
      tx.db,
    );
    return null;
  }
  if (waitsUntil(e, now) !== null || (await sendingNow(tx, endpointId)).n >= atOnce(e, now)) return null;
  const next = await tx.db
    .selectFrom('platform.webhook_delivery')
    .select(['id', 'next_attempt_at'])
    .where('endpoint_id', '=', endpointId)
    .where('state', '=', 'waiting')
    .where('next_attempt_at', '<=', now)
    .orderBy('next_attempt_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  if (!next) return null;
  const d = await tx.db
    .updateTable('platform.webhook_delivery')
    .set((eb) => ({
      state: 'sending',
      attempts: eb('attempts', '+', 1),
      lease_until: new Date(now.getTime() + WEBHOOK_LEASE_MS),
      last_attempt_at: now,
    }))
    .where('id', '=', next.id)
    .returning(['id', 'attempts', 'kind', 'change_entry_id', 'created_at'])
    .executeTakeFirstOrThrow();
  // Time in which nothing could be tried is not time in which the receiver failed. Measured from the moment this request could
  // have gone, under the row lock and together with `next_send_at`: whichever sender comes first after a hold finds it, once.
  const could = Math.max(
    new Date(next.next_attempt_at).getTime(),
    e.slow_until?.getTime() ?? 0,
    e.next_send_at?.getTime() ?? 0,
  );
  const held = now.getTime() - could;
  const notHeld =
    held > HELD_MS && e.failing_since !== null
      ? { failing_since: new Date(Math.min(now.getTime(), e.failing_since.getTime() + held)) }
      : {};
  const from = Math.max(now.getTime(), e.next_send_at?.getTime() ?? 0);
  await tx.db
    .updateTable('platform.webhook_endpoint')
    .set({ next_send_at: new Date(from + WEBHOOK_INTERVAL_MS), ...notHeld })
    .where('id', '=', endpointId)
    .execute();
  return {
    deliveryId: d.id,
    attempt: d.attempts,
    startedAt: now,
    kind: d.kind,
    entryId: d.change_entry_id,
    createdAt: new Date(d.created_at),
    endpoint: { id: e.id, url: e.url as string, clientId: e.service_client_id },
  };
}

/**
 * When the endpoint's senders are needed again, or null: nothing waits. `afterCrash`: this item was claimed before and lost, so
 * a delivery may be `sending` with nobody behind it; look again when its lease is over.
 */
export async function nextTurnAt(
  tx: TenantTx,
  endpointId: string,
  now: Date,
  afterCrash: boolean,
): Promise<Date | null> {
  const e = await tx.db
    .selectFrom('platform.webhook_endpoint')
    .selectAll()
    .where('id', '=', endpointId)
    .executeTakeFirst();
  if (!e) return null;
  const waiting = await tx.db
    .selectFrom('platform.webhook_delivery')
    .select((eb) => eb.fn.min('next_attempt_at').as('at'))
    .where('endpoint_id', '=', endpointId)
    .where('state', '=', 'waiting')
    .executeTakeFirst();
  const sending = await sendingNow(tx, endpointId);
  const times: number[] = [];
  if (waiting?.at) {
    const at = Math.max(now.getTime(), new Date(waiting.at).getTime(), waitsUntil(e, now)?.getTime() ?? 0);
    // no free place: the sender that ends first asks again itself; its lease is the latest time for that
    times.push(
      sending.n >= atOnce(e, now) && sending.until !== null ? Math.max(at, sending.until.getTime()) : at,
    );
  }
  if (afterCrash && sending.until !== null) times.push(sending.until.getTime());
  return times.length === 0 ? null : new Date(Math.max(now.getTime(), Math.min(...times)));
}

/**
 * Asked just before the request, after the entry was checked and the keys were read: is everything still as it was when the turn
 * was given? If not, nothing goes out and the next turn decides again (a new address, a hold, or the end of the delivery).
 */
export async function stillGoes(tx: TenantTx, turn: Turn): Promise<boolean> {
  const e = await tx.db
    .selectFrom('platform.webhook_endpoint as e')
    .innerJoin('iam.service_client as c', (j) =>
      j.onRef('c.tenant_id', '=', 'e.tenant_id').onRef('c.id', '=', 'e.service_client_id'),
    )
    .select('e.id')
    .where('e.id', '=', turn.endpoint.id)
    .where('e.url', '=', turn.endpoint.url)
    .where('e.deleted_at', 'is', null)
    .where('e.state', 'in', ['healthy', 'failing'])
    .where('c.status', '=', 'active')
    .executeTakeFirst();
  return e !== undefined && (await tenantRuns(tx));
}
