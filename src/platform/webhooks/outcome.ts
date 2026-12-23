// How one attempt ended, and what that says about the endpoint (M12-13; PADR-050). One transaction, under the endpoint's row
// lock. It writes only while the delivery is still `sending` with the attempt number this sender was given.
//
//  * healthy -> failing after 5 failures in a row -> paused after 3 to 4 days of them; 410 -> disabled at once. A success ends
//    `failing`. Only an administrator ends `paused` and `disabled` (M12-14).
//  * 429, 502, 503 and 504 only slow the endpoint down (PADR-050) and are no step towards `failing`. But an endpoint that gives nothing
//    else for the whole retry period is `paused` like any other: nobody is asked for ever.
//  * That period is one limit for every kind of failure, the longest ten attempts can take, and it counts the waits a receiver
//    asked for (M12-14). No wait goes past its end: the last attempt is made at that moment, and a failure then is `paused`.
//  * A ping is a person's test, tried once. It changes nothing here but the pause the receiver asked for.
//  * A receiver that answers well but slowly, twice in a row, is told to the administrators once, until it was fast again.
//  * An attempt of 5 s or more leaves the endpoint one request at a time for a while, also when it was a success (turn.ts).
//  * An answer that was asked at an address the endpoint no longer has says nothing about its health.
import { randomInt } from 'node:crypto';
import { type AuditInput, audit } from '../audit/index.ts';
import { sql, type TenantTx, type Updateable } from '../db/index.ts';
import type { WebhookDeliveryTable, WebhookEndpointTable } from '../db/schema.ts';
import type { WebhookNoticeKind } from '../mail/index.ts';
import type { NotSent } from './prepare.ts';
import {
  type EndpointRow,
  keepFailingSince,
  lockSending,
  type Turn,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_SLOW_MS,
} from './turn.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** The waits after attempt 1 to 9, the example of the Standard Webhooks specification: 75.6 hours in all. */
const RETRY_AFTER_MS = [
  5 * SECOND,
  5 * MINUTE,
  30 * MINUTE,
  2 * HOUR,
  5 * HOUR,
  10 * HOUR,
  14 * HOUR,
  20 * HOUR,
  24 * HOUR,
];
const FAILING_AFTER = 5;
const JITTER = 0.2;
/** The longest the ten attempts of one delivery can take: almost 91 hours. Nothing taken for so long: `paused`. */
export const WEBHOOK_PAUSED_AFTER_MS = Math.ceil(RETRY_AFTER_MS.reduce((a, b) => a + b, 0) * (1 + JITTER));
/** How long an endpoint waits after 429, 502, 503 or 504 without a `Retry-After`. */
const SLOW_MS = MINUTE;
const SLOW_STATUS: ReadonlySet<number> = new Set([429, 502, 503, 504]);
/** The pause between two probes of a failing endpoint: 10 s, doubling up to 5 minutes. */
const probePause = (failures: number) =>
  Math.min(5 * MINUTE, 10 * SECOND * 2 ** Math.min(failures - FAILING_AFTER, 10));
/** After this long we ask again for a key that could not be used. */
const NO_KEY_PAUSE_MS = 5 * MINUTE;

export type Attempt =
  | { kind: 'answered'; status: number; retryAfterSeconds: number | undefined; durationMs: number }
  /** no answer: the egress code */
  | { kind: 'failed'; code: string; durationMs: number }
  | { kind: 'not_sent'; reason: NotSent }
  /** nothing went out, or we stopped it ourselves: the attempt does not count. `pause`: the endpoint waits before the next one */
  | { kind: 'released'; pause: boolean; mayHaveArrived?: boolean }
  /** our own fault, for this delivery only: it counts for the delivery, not for the endpoint */
  | { kind: 'our_error' };

export interface OutcomeDeps {
  now: Date;
  correlationId: string;
  tell: (code: WebhookNoticeKind) => Promise<void>;
}

/** false: the delivery is no longer this sender's, and nothing was written. */
export async function recordAttempt(
  tx: TenantTx,
  deps: OutcomeDeps,
  turn: Turn,
  a: Attempt,
): Promise<boolean> {
  const { now } = deps;
  const e = await lockSending(tx, turn.endpoint.id);
  if (!e) return false;
  const sameAddress = e.url === turn.endpoint.url;
  const write = async (set: Updateable<WebhookDeliveryTable>): Promise<boolean> => {
    const r = await tx.db
      .updateTable('platform.webhook_delivery')
      .set({ lease_until: null, ...set })
      .where('id', '=', turn.deliveryId)
      .where('state', '=', 'sending')
      .where('attempts', '=', turn.attempt)
      // the number starts again after a replay, a new address or an enable
      .where('last_attempt_at', '=', turn.startedAt)
      .executeTakeFirst();
    return r.numUpdatedRows === 1n;
  };
  if (a.kind === 'released' && a.mayHaveArrived && turn.kind === 'ping')
    return write({ state: 'dead', finished_at: now, last_error: 'interrupted' }); // tried once, also when we cut it off
  if (a.kind === 'released') {
    // the number is given back: only its own holder does this, and it is the last thing it does with it
    const attempts = sameAddress ? turn.attempt - 1 : 0;
    if (!(await write({ state: 'waiting', attempts, next_attempt_at: now }))) return false;
    if (a.pause)
      await setEndpoint(tx, e, {
        slow_until: later(e.slow_until, now, NO_KEY_PAUSE_MS),
        // our fault: this pause is not time in which the receiver failed
        ...(e.failing_since
          ? { failing_since: new Date(Math.min(now.getTime(), e.failing_since.getTime() + NO_KEY_PAUSE_MS)) }
          : {}),
      });
    return true;
  }
  if (a.kind === 'not_sent') {
    if (!(await write({ state: 'dropped', finished_at: now, last_error: a.reason }))) return false;
    if (a.reason === 'entry_gone') {
      // it waited longer than the feed keeps entries (a long hold): the others like it end here too, and somebody is told once
      await sql`
        update platform.webhook_delivery d set state = 'dropped', finished_at = ${now}, last_error = 'entry_gone'
         where d.endpoint_id = ${e.id} and d.state = 'waiting' and d.kind = 'change'
           and not exists (select 1 from platform.change_entry c
                            where c.tenant_id = d.tenant_id and c.id = d.change_entry_id)`.execute(tx.db);
      await deps.tell('webhook_undelivered');
    }
    await keepFailingSince(tx, e.id);
    return true;
  }

  const status = a.kind === 'answered' ? a.status : null;
  const facts = {
    last_status: status,
    last_duration_ms: a.kind === 'our_error' ? null : Math.round(a.durationMs),
  };
  if (turn.kind === 'ping') {
    const taken = status !== null && status >= 200 && status < 300;
    const set = { ...facts, finished_at: now, last_error: taken ? null : errorOf(a) };
    if (!(await write({ ...set, state: taken ? 'delivered' : 'dead' }))) return false;
    if (sameAddress && a.kind !== 'our_error' && (e.state === 'healthy' || e.state === 'failing'))
      await setEndpoint(tx, e, { slow_until: inTime(e.failing_since, now, slowUntilAfter(e, turn, a, now)) });
    return true;
  }
  if (status !== null && status >= 200 && status < 300) {
    if (!(await write({ ...facts, state: 'delivered', finished_at: now, last_error: null }))) return false;
    if (sameAddress) await succeeded(tx, deps, e, turn, facts.last_duration_ms ?? 0);
    else await keepFailingSince(tx, e.id);
    return true;
  }
  if (!sameAddress) {
    // the address it was tried at is no longer the endpoint's: all ten attempts belong to the new one
    if (
      !(await write({
        ...facts,
        last_error: errorOf(a),
        state: 'waiting',
        attempts: 0,
        next_attempt_at: now,
      }))
    )
      return false;
    await keepFailingSince(tx, e.id);
    return true;
  }
  const gone = status === 410;
  const over = gone || turn.attempt >= WEBHOOK_MAX_ATTEMPTS;
  const written = await write({
    ...facts,
    last_error: errorOf(a),
    ...(over
      ? { state: 'dead', finished_at: now }
      : { state: 'waiting', next_attempt_at: inTime(e.failing_since ?? now, now, retryAt(turn, now)) }),
  });
  if (!written) return false;
  const stopped = a.kind === 'our_error' ? false : await failed(tx, deps, e, turn, a, over);
  if (over && !stopped) {
    await deps.tell('webhook_undelivered');
    await keepFailingSince(tx, e.id);
  }
  return true;
}

const answerCode = (status: number): string =>
  status === 410 ? 'gone' : status >= 300 && status < 400 ? 'redirect_refused' : 'http_error';

const errorOf = (a: Extract<Attempt, { kind: 'answered' | 'failed' | 'our_error' }>): string =>
  a.kind === 'answered' ? answerCode(a.status) : a.kind === 'failed' ? a.code : 'internal_error';

/** The planned time after this attempt, 20 % earlier or later, so receivers are not hit by everything at one moment. */
function retryAt(turn: Turn, now: Date): Date {
  const wait = RETRY_AFTER_MS[turn.attempt - 1] ?? 24 * HOUR;
  return new Date(now.getTime() + Math.round((wait * (800 + randomInt(401))) / 1000));
}

const later = (current: Date | null, now: Date, ms: number): Date =>
  new Date(Math.max(current?.getTime() ?? 0, now.getTime() + ms));

/**
 * A wait never goes past the moment that ends the retry period, so that the attempt which decides is made then. `since`: the first
 * failure. After that moment nothing is cut.
 */
function inTime<D extends Date | null>(since: Date | null, now: Date, wait: D): D | Date {
  if (since === null || wait === null) return wait;
  const end = since.getTime() + WEBHOOK_PAUSED_AFTER_MS;
  return end > now.getTime() && wait.getTime() > end ? new Date(end) : wait;
}

const setEndpoint = (tx: TenantTx, e: EndpointRow, set: Updateable<WebhookEndpointTable>) =>
  tx.db.updateTable('platform.webhook_endpoint').set(set).where('id', '=', e.id).execute();

const auditState = (
  tx: TenantTx,
  deps: OutcomeDeps,
  e: EndpointRow,
  state: string,
  data: AuditInput['data'],
) =>
  audit(tx, {
    actorType: 'system',
    actorId: null,
    action: `webhook_endpoint.${state}`,
    entityType: 'webhook_endpoint',
    entityId: e.id,
    correlationId: deps.correlationId,
    ...(data ? { data } : {}),
  });

async function succeeded(
  tx: TenantTx,
  deps: OutcomeDeps,
  e: EndpointRow,
  turn: Turn,
  ms: number,
): Promise<void> {
  const recovers = e.state === 'failing';
  const before = recovers ? null : e.slow_until;
  // it took this one while it had asked, for another one, to wait: that one is still owed, and its time starts now
  const waits = before !== null && before > deps.now && e.failing_since !== null;
  await setEndpoint(tx, e, {
    last_success_at: deps.now,
    consecutive_failures: 0,
    failing_since: waits ? deps.now : null,
    slow_until: ms >= WEBHOOK_SLOW_MS ? later(before, deps.now, 0) : before,
    // the pause between probes ends; a `Retry-After` that a healthy endpoint gave on its other request stays
    ...(recovers ? { state: 'healthy', state_changed_at: deps.now } : {}),
  });
  if (waits) await keepFailingSince(tx, e.id);
  if (recovers) await auditState(tx, deps, e, 'recovered', { failures: e.consecutive_failures });
  if (ms >= WEBHOOK_SLOW_MS && (await slowPeriodStarts(tx, turn))) await deps.tell('webhook_slow');
}

/**
 * Is this slow success the second in a row? One alone is chance, and the third was told already: so once until a fast one ends it
 * (and once a day at most, notice.ts). Asked under the endpoint's lock, of what was delivered last among its neighbours in the queue.
 */
async function slowPeriodStarts(tx: TenantTx, turn: Turn): Promise<boolean> {
  const near = (side: 'before' | 'after') => sql`
    (select id, kind, state, last_duration_ms, finished_at from platform.webhook_delivery
      where endpoint_id = ${turn.endpoint.id} and ${side === 'before' ? sql`id < ${turn.deliveryId} order by id desc` : sql`id > ${turn.deliveryId} order by id`}
      limit 100)`;
  const r = await sql<{ ms: number }>`
    select last_duration_ms as ms from (${near('before')} union all ${near('after')}) d
     where state = 'delivered' and kind = 'change' and last_duration_ms is not null
     order by finished_at desc, id desc limit 2`.execute(tx.db);
  const [last, beforeIt] = r.rows.map((x) => x.ms >= WEBHOOK_SLOW_MS);
  return last === true && beforeIt !== true;
}

/** The wait of the whole endpoint after an answer, or after none: what the receiver asked for, and the mark of a slow one. */
function slowUntilAfter(
  e: EndpointRow,
  turn: Turn,
  a: Extract<Attempt, { kind: 'answered' | 'failed' }>,
  now: Date,
): Date | null {
  const wasSlow = a.durationMs >= WEBHOOK_SLOW_MS ? later(e.slow_until, now, 0) : e.slow_until;
  if (a.kind !== 'answered' || !SLOW_STATUS.has(a.status)) return wasSlow;
  // `Retry-After: 1` must not mean a request every second: at least this attempt's own wait, up to a minute
  const least = Math.min(SLOW_MS, RETRY_AFTER_MS[turn.attempt - 1] ?? SLOW_MS);
  const asked = a.retryAfterSeconds === undefined ? SLOW_MS : a.retryAfterSeconds * SECOND;
  return later(wasSlow, now, Math.max(least, asked));
}

/** Counts a failure of the receiver. Answers whether the endpoint is stopped now (or was already). */
async function failed(
  tx: TenantTx,
  deps: OutcomeDeps,
  e: EndpointRow,
  turn: Turn,
  a: Extract<Attempt, { kind: 'answered' | 'failed' }>,
  over: boolean,
): Promise<boolean> {
  if (e.state === 'paused' || e.state === 'disabled') return true;
  const { now } = deps;
  const slowDown = a.kind === 'answered' && SLOW_STATUS.has(a.status);
  const failures = e.consecutive_failures + (slowDown ? 0 : 1);
  const since = e.failing_since ?? now;
  const failing = failures >= FAILING_AFTER;
  // Every attempt of a delivery failed, and nothing else got through in all that time. Or as long a time without a success, which
  // a long queue and a receiver that asks for long waits reach first; `since` moves with a hold (turn.ts).
  const wholePeriod = over && (e.last_success_at === null || e.last_success_at < turn.createdAt);
  const state =
    a.kind === 'answered' && a.status === 410
      ? 'disabled'
      : ((failing || slowDown) && wholePeriod) || now.getTime() - since.getTime() >= WEBHOOK_PAUSED_AFTER_MS
        ? 'paused'
        : failing
          ? 'failing'
          : e.state;
  const stopped = state === 'paused' || state === 'disabled';

  let slowUntil = slowUntilAfter(e, turn, a, now);
  if (failing) slowUntil = later(slowUntil, now, probePause(failures));
  const changed = state !== e.state;
  await setEndpoint(tx, e, {
    consecutive_failures: failures,
    failing_since: since,
    slow_until: stopped ? null : inTime(since, now, slowUntil),
    ...(changed ? { state, state_changed_at: now } : {}),
  });
  if (changed) {
    await auditState(tx, deps, e, state, {
      failures,
      ...(a.kind === 'answered' ? { status: a.status } : { error: a.code }),
    });
    // only the change of state tells, and it happens under the row lock: one notice
    await deps.tell(`webhook_${state}` as WebhookNoticeKind);
  }
  return stopped;
}
