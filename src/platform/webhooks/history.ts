// What an administrator or a partner sees of the deliveries of an endpoint, and what they can ask for (M12-14; PADR-050): its health,
// its recent deliveries, a replay of a dead one, a test ping. Everything runs in the caller's tenant transaction and reaches an
// endpoint only through `lockEndpoint` or `getWebhookEndpoint`: another tenant's, another client's or a deleted one is unknown.
//
//  * Nothing is sent here. A replay puts the same row back in the queue, a ping adds a row; both wake the endpoint's own senders,
//    so its rate, its two requests at once, the address check and the signature are those of every delivery.
//  * A row keeps the number of attempts and the LAST attempt only (PADR-099), so every time, code and duration here is of that one.
//  * No answer, audit row or log holds a record's id, the body, the address or what the receiver said. The type of the change is
//    shown only when a request went out: before that nobody has asked whether the client may know of it.
//  * A service client is not even told how many there are (M12-25): a delivery that never went out is shown to it, and counted, only
//    when it holds the view right of the changed record's type (`viewTypes`), and never one dropped as `not_visible`. Staff see them all.
import { sql, type TenantTx } from '../db/index.ts';
import { FEED_RETENTION_DAYS } from '../feed/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { auditAs, type WebhookActor, type WebhookDeps, type WebhookEndpointView } from './endpoints.ts';
import { wakeSenders } from './fan-out.ts';
import { WEBHOOK_PING_TYPE } from './prepare.ts';
import { nextTurnAt } from './turn.ts';

const DAY_MS = 86_400_000;
/** The answers of so many of the newest deliveries, tried in the last 7 days, make the 95th percentile. */
const LATENCY_SAMPLE = 200;
const LATENCY_WINDOW_MS = 7 * DAY_MS;

export const WEBHOOK_DELIVERY_STATES = ['waiting', 'sending', 'delivered', 'dead', 'dropped'] as const;
export type WebhookDeliveryState = (typeof WEBHOOK_DELIVERY_STATES)[number];

export interface WebhookDeliveryView {
  id: string;
  webhook_id: string;
  kind: 'change' | 'ping';
  type: string | null;
  state: WebhookDeliveryState;
  attempts: number;
  replays: number;
  created_at: string;
  next_attempt_at: string | null;
  last_attempt_at: string | null;
  last_status: number | null;
  last_error: string | null;
  last_duration_ms: number | null;
  finished_at: string | null;
}

export interface WebhookEndpointHealth {
  state: WebhookEndpointView['state'];
  state_changed_at: string;
  consecutive_failures: number;
  failing_since: string | null;
  last_success_at: string | null;
  waits_until: string | null;
  waiting: number;
  oldest_waiting_at: string | null;
  response_time_p95_ms: number | null;
  response_time_sample: number;
}

/** The types whose unsent deliveries the caller may know of; null for staff: all. */
export type ViewTypes = readonly string[] | null;

/** The whole view, for a delivery the caller was already shown or has just made. */
const ASKED: ViewTypes = null;

/**
 * Over `platform.webhook_delivery as d` and its entry `c`. An entry that is gone has no type any more, so it is not shown. A client
 * is not shown one that was dropped because it may not read the record (`not_visible`): that would tell it how many there were, and when.
 */
const knownTo = (viewTypes: ViewTypes) =>
  viewTypes === null
    ? sql<boolean>`true`
    : sql<boolean>`not (d.state = 'dropped' and coalesce(d.last_error, '') = 'not_visible')
        and (d.kind = 'ping' or d.last_duration_ms is not null or coalesce(c.entity_type = any(${[...viewTypes]}::text[]), false))`;

const iso = (d: Date | string) => new Date(d).toISOString();
const isoOrNull = (d: Date | string | null) => (d === null ? null : iso(d));

/** `endpointId` is one the caller was already shown. */
export async function webhookEndpointHealth(
  tx: TenantTx,
  endpointId: string,
  now: Date,
  viewTypes: ViewTypes,
): Promise<WebhookEndpointHealth> {
  const e = await tx.db
    .selectFrom('platform.webhook_endpoint')
    .select([
      'state',
      'state_changed_at',
      'consecutive_failures',
      'failing_since',
      'last_success_at',
      'slow_until',
    ])
    .where('id', '=', endpointId)
    .executeTakeFirstOrThrow();
  const waiting = await sql<{ n: number; oldest: Date | null }>`
    select count(*)::int as n, min(d.created_at) as oldest
      from platform.webhook_delivery d
      left join platform.change_entry c on c.tenant_id = d.tenant_id and c.id = d.change_entry_id
     where d.endpoint_id = ${endpointId} and d.state = 'waiting' and ${knownTo(viewTypes)}`.execute(tx.db);
  const times = await sql<{ p95: number | null; n: number }>`
    select percentile_disc(0.95) within group (order by ms) as p95, count(*)::int as n
      from (select last_duration_ms as ms from platform.webhook_delivery
             where endpoint_id = ${endpointId} and kind = 'change' and last_status is not null
               and last_attempt_at >= ${new Date(now.getTime() - LATENCY_WINDOW_MS)}
             order by id desc limit ${LATENCY_SAMPLE}) recent`.execute(tx.db);
  const slowUntil = e.slow_until === null ? null : new Date(e.slow_until);
  return {
    state: e.state,
    state_changed_at: iso(e.state_changed_at),
    consecutive_failures: e.consecutive_failures,
    failing_since: isoOrNull(e.failing_since),
    last_success_at: isoOrNull(e.last_success_at),
    waits_until: slowUntil !== null && slowUntil > now ? iso(slowUntil) : null,
    waiting: waiting.rows[0]?.n ?? 0,
    oldest_waiting_at: isoOrNull(waiting.rows[0]?.oldest ?? null),
    response_time_p95_ms: times.rows[0]?.p95 ?? null,
    response_time_sample: times.rows[0]?.n ?? 0,
  };
}

/** Newest first. `before`: the id of the last one of the page before. */
export async function listWebhookDeliveries(
  tx: TenantTx,
  endpointId: string,
  q: {
    state?: WebhookDeliveryState | undefined;
    before?: string | undefined;
    limit: number;
    viewTypes: ViewTypes;
  },
): Promise<{ deliveries: WebhookDeliveryView[]; more: boolean }> {
  const rows = await deliveries(tx, endpointId)
    .where(knownTo(q.viewTypes))
    .$if(q.state !== undefined, (b) => b.where('d.state', '=', q.state as WebhookDeliveryState))
    .$if(q.before !== undefined, (b) => b.where('d.id', '<', q.before as string))
    .orderBy('d.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  return { deliveries: rows.slice(0, q.limit).map(view), more: rows.length > q.limit };
}

/** Null for an unknown or malformed id, a delivery of another endpoint, and one the caller may not know of. */
export async function getWebhookDelivery(
  tx: TenantTx,
  endpointId: string,
  id: string,
  viewTypes: ViewTypes,
): Promise<WebhookDeliveryView | null> {
  if (!isUuid(id)) return null;
  const row = await deliveries(tx, endpointId)
    .where('d.id', '=', id)
    .where(knownTo(viewTypes))
    .executeTakeFirst();
  return row ? view(row) : null;
}

const deliveries = (tx: TenantTx, endpointId: string) =>
  tx.db
    .selectFrom('platform.webhook_delivery as d')
    .leftJoin('platform.change_entry as c', (j) =>
      j.onRef('c.tenant_id', '=', 'd.tenant_id').onRef('c.id', '=', 'd.change_entry_id'),
    )
    .select([
      'd.id',
      'd.kind',
      'd.state',
      'd.attempts',
      'd.replays',
      'd.created_at',
      'd.next_attempt_at',
      'd.last_attempt_at',
      'd.last_status',
      'd.last_error',
      'd.last_duration_ms',
      'd.finished_at',
      'c.entity_type',
      'c.op',
    ])
    .where('d.endpoint_id', '=', endpointId);

type Row = Awaited<ReturnType<ReturnType<typeof deliveries>['execute']>>[number];

function view(r: Row): WebhookDeliveryView {
  const wentOut = r.last_duration_ms !== null;
  return {
    id: r.id,
    webhook_id: webhookIdOf(r.id),
    kind: r.kind,
    type:
      r.kind === 'ping'
        ? WEBHOOK_PING_TYPE
        : wentOut && r.entity_type !== null
          ? `${r.entity_type}.${r.op}`
          : null,
    state: r.state,
    attempts: r.attempts,
    replays: r.replays,
    created_at: iso(r.created_at),
    next_attempt_at: r.state === 'waiting' ? iso(r.next_attempt_at) : null,
    last_attempt_at: isoOrNull(r.last_attempt_at),
    last_status: r.last_status,
    last_error: r.last_error,
    last_duration_ms: r.last_duration_ms,
    finished_at: isoOrNull(r.finished_at),
  };
}

/** The `webhook-id` header of a delivery: the same on every attempt and every replay. */
export const webhookIdOf = (deliveryId: string): string => `msg_${deliveryId}`;

export type SendRefusal =
  | 'client_disabled'
  | 'endpoint_paused'
  | 'endpoint_disabled'
  /** a ping, or a delivery that arrived or was never to be sent */
  | 'not_replayable'
  /** its change has left the feed, after 30 days */
  | 'delivery_too_old';
export type SendAnswer = { ok: true; delivery: WebhookDeliveryView } | { ok: false; code: SendRefusal };

/** Why this endpoint takes nothing at all now, or null. */
function stopped(cur: WebhookEndpointView): SendRefusal | null {
  if (cur.service_client_status !== 'active') return 'client_disabled';
  if (cur.state === 'paused') return 'endpoint_paused';
  return cur.state === 'disabled' ? 'endpoint_disabled' : null;
}

async function wake(tx: TenantTx, deps: WebhookDeps, endpointId: string, correlationId: string) {
  const at = await nextTurnAt(tx, endpointId, deps.clock.now(), false);
  if (at) await wakeSenders(tx, deps.registry, deps.clock, endpointId, at, correlationId);
}

/**
 * Sends a dead delivery once more, with ten new attempts and the same `webhook-id`. `cur` from `lockEndpoint`, whose lock the senders
 * take too. One that is already on its way is answered as it is, so asking twice sends once. It goes behind everything that is due.
 * Null: no such delivery. The route has asked first, with the caller's own view, whether the caller may know of this one.
 */
export async function replayWebhookDelivery(
  tx: TenantTx,
  deps: WebhookDeps,
  actor: WebhookActor,
  cur: WebhookEndpointView,
  id: string,
): Promise<SendAnswer | null> {
  const found = await getWebhookDelivery(tx, cur.id, id, ASKED);
  if (!found) return null;
  const no = stopped(cur);
  if (no) return { ok: false, code: no };
  if (found.kind === 'ping') return { ok: false, code: 'not_replayable' };
  if (found.state === 'waiting' || found.state === 'sending') return { ok: true, delivery: found };
  if (found.state !== 'dead') return { ok: false, code: 'not_replayable' };
  const now = deps.clock.now();
  const oldest = new Date(now.getTime() - FEED_RETENTION_DAYS * DAY_MS);
  const again = await sql`
    update platform.webhook_delivery d
       set state = 'waiting', attempts = 0, next_attempt_at = ${now}, finished_at = null, replays = replays + 1
     where d.id = ${found.id} and d.endpoint_id = ${cur.id} and d.state = 'dead'
       and exists (select 1 from platform.change_entry c
                    where c.tenant_id = d.tenant_id and c.id = d.change_entry_id and c.sequenced_at >= ${oldest})`.execute(
    tx.db,
  );
  if (again.numAffectedRows !== 1n) return { ok: false, code: 'delivery_too_old' };
  await wake(tx, deps, cur.id, actor.correlationId);
  await auditAs(tx, actor, 'delivery_replayed', cur.id, { delivery_id: found.id });
  return {
    ok: true,
    delivery: (await getWebhookDelivery(tx, cur.id, found.id, ASKED)) as WebhookDeliveryView,
  };
}

/** Queues a test message. While one is on its way that one is the answer, so pings never pile up. `cur` from `lockEndpoint`. */
export async function pingWebhookEndpoint(
  tx: TenantTx,
  deps: WebhookDeps,
  actor: WebhookActor,
  cur: WebhookEndpointView,
): Promise<SendAnswer> {
  const no = stopped(cur);
  if (no) return { ok: false, code: no };
  const open = await deliveries(tx, cur.id)
    .where('d.kind', '=', 'ping')
    .where('d.state', 'in', ['waiting', 'sending'])
    .limit(1)
    .executeTakeFirst();
  if (open) return { ok: true, delivery: view(open) };
  const now = deps.clock.now();
  const id = uuidv7(now.getTime());
  await tx.db
    .insertInto('platform.webhook_delivery')
    .values({ id, endpoint_id: cur.id, kind: 'ping', next_attempt_at: now, created_at: now })
    .execute();
  await wake(tx, deps, cur.id, actor.correlationId);
  await auditAs(tx, actor, 'pinged', cur.id, { delivery_id: id });
  return { ok: true, delivery: (await getWebhookDelivery(tx, cur.id, id, ASKED)) as WebhookDeliveryView };
}
