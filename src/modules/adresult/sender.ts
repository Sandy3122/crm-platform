// M16-12a part 2a (plan 5.3; outline m16-12a2 with its two blocks on top): the sender of ad results. One work item stands for the
// sender of one business and platform (ordering key `ad_results:<platform>`), as the webhook sender stands for an endpoint
// (platform/webhooks/deliver.ts). A claim sends one result after the other for at most 5 seconds of new requests and 10 requests,
// then queues itself for the next due time and ends: it never waits in the pool.
//
// Names for the tests (settled; the test-writer uses these):
//   AD_RESULTS_SEND_KIND = 'ad_results.send', AD_RESULT_SENDER_REF = 'ad_result_sender', adResultSenderKey(platform)
//     = 'ad_results:<platform>' (ordering and dedupe key), AD_RESULT_REQUEST_MS = 15_000, AD_RESULT_RUN_MS = 5_000,
//     AD_RESULT_RETRY_MS = 60_000 (a turn that gave its attempt back comes again after this), AD_RESULT_LEASE_MS (turn.ts) = 60_000
//   type OpenAdSender = (o: { tenantId, platform }) => AdResultSender | undefined   (src/app: the simulator outside production)
//   type AdResultOpsCode = 'no_sender' | 'no_connection' | 'invalid_message' | 'not_supported' | 'unusable' | 'no_check'
//     | 'our_error' | 'sender_died' | 'match_key_unreadable' | 'daily_limit';
//   type AdResultOps = (o: { tenantId, platform, code }) => void   (operations only: codes)
//   interface AdResultSendDeps { clock; registry: () => WorkRegistry; openSender?; rate?: AdSendRate; ops?: AdResultOps;
//     check?: CheckDeps; random?: () => number; requestMs?: number }
//   adResultSendKind(deps): WorkKind      pool c, priority 3, ordering required, never expires, hold/hold, 8 retries 1 s..60 s,
//                                         lease 60 s, timeout 45 s, dead letter platform_operations
//   wakeAdResultSender(tx, registry, clock, platform, at, correlationId?)   queue (keepEarliest) in the caller's transaction
//   adResultWakeOf(registry: () => WorkRegistry, clock): AdResultWake       for AdResultCtx.wake, ConnectionDeps.wake, consumer
//   ensureAdResultSenders(tx, registry, clock, correlationId, now?) -> number   the hourly check: wakes the sender of every platform
//     with open rows (waiting, checking, sending) and no ready or claimed item; ends waiting rows too old for the platform
//   turn.ts: takeAdResultTurn(tx, now, platform, deps) (T1), nextAdResultTurnAt(tx, platform, now, sender), endLeaseExpired,
//     usableChannels, purposeOf, repeatOf, type AdResultTurn, type TakeResult
//   outcome.ts: recordAdResultAnswer(tx, ctx, turn, answer) -> { recorded, told } (T3), questionsAsked(takenAt, now)
//   message.ts: buildAdResultMessage(facts, fieldNumber?), adResultValue(facts, fieldNumber), PLATFORM_ID_KIND_OF
//   notice.ts: queueAdResultConnectionNotice(tx, registry, clock, { code, connectionId, correlationId }), codes
//     'ad_results_access_expired' and 'ad_results_blocked', AD_RESULT_CONNECTION_REF = 'ad_result_connection'
//   settings.ts: lockAdResultSettingRow(tx, now, platform) (the one lock order: setting, connections, results)
//   The worker's hourly log code: 'ad_results.sender_check_failed'. Ops log code of the app: 'ad_results.ops' with `code`.
//   Work queue: WorkerPoolOptions.kindGroup { has(kind), cap } and runtime KIND_GROUP_CAP (pool c: `ad_results.*`, cap 4).
//   Port: busy { retryAt, taken: 'no' | 'maybe' }; simulator `{ kind: 'busy', taken: 'maybe' }` counts the event.
//
// One request, three short transactions, none open during the call:
//   T1 (turn.ts)  lock the setting row, pick one due row, read it again (`checkBeforeSending`), make it `sending` (turn + 1)
//   T2            `stillGoesNow` right before the request, the hashes, and `last_attempt_at` (nothing else)
//   call          the port, with a heartbeat; aborted at 15 s or when the claim is lost
//   T3 (outcome)  lock the setting row, record the answer where the row is still `sending` with this turn
// A database error inside the read of the answer to sharing (`retry`) rolls T1 back; the attempt is given back in a new
// transaction, only where the row is still `waiting` with the turn T1 read.
//
// M16-12a part 2b (outline m16-12a2b with its DECIDED block):
//   AdResultSendDeps.stopped (config CRM_AD_RESULTS_STOPPED): T1 takes no new row (`stop`) and T2 sends nothing for those platforms;
//     rows whose lease ended are still closed by the no-answer rules first (a request that was in the air is not lost). A stop
//     marker of the tool in `slow_until` written after T1 is seen in T2's last look, and the attempt is given back.
//   AdResultSendDeps.pause: one DailyPause per sender kind (this process); a `daily_limit` answer of scope `app` sets it until the
//     next Pacific midnight (T1 then only asks questions about taken results, T2 sends nothing) and raises the ops code
//     `daily_limit` once per platform and day; scope `account` moves only this business's `slow_until` (outcome.ts).
//   T2 makes the hashes (`hashedKeysOf`) from what its last look read (`stillGoesNow`: the switches now and the person whose answer
//     to sharing it checked; the lead is not read a second time): only the keys the business switched on and the sender matches by
//     (`sender.matchKeys`), only on the main way, never with a gbraid or wbraid (Google ignores them there). A hash-only turn with
//     no hash left (the point was removed, or a sharer of it refused) gives its attempt back and ends `no_click_id`: no request.
//     The final message is built here. Ops code `match_key_unreadable` when a stored value cannot be normalised (code only).
import type { AdResultSender, AdSendRate } from '../../platform/adresults/index.ts';
import {
  DailyPause,
  isAdResultsError,
  MAX_SENDS_PER_RUN,
  PROBE_AFTER_NO_ANSWERS,
} from '../../platform/adresults/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { uuidv7 } from '../../platform/ids.ts';
import type { SecretRef } from '../../platform/secrets/index.ts';
import { tenantOpenIn } from '../../platform/tenancy/index.ts';
import { enqueue, type WorkContext, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { AD_RESULT_LIMITS, type CheckDeps, type StillGoes, stillGoesNow } from './checks.ts';
import { turnAdConnection } from './connections.ts';
import { type HashedKeys, hashedKeysOf } from './match-keys.ts';
import { buildAdResultMessage, misfitReason } from './message.ts';
import { recordAdResultAnswer } from './outcome.ts';
import { isStopMarker } from './stop-marker.ts';
import {
  type AdResultTurn,
  MISFIT_WAIT_MS,
  nextAdResultTurnAt,
  noAnswerStreak,
  type TakeResult,
  takeAdResultTurn,
} from './turn.ts';
import { AD_PLATFORMS, type AdPlatform, type AdResultWake, isAdPlatform } from './types.ts';

export const AD_RESULTS_SEND_KIND = 'ad_results.send';
export const AD_RESULT_SENDER_REF = 'ad_result_sender';
export const AD_RESULT_REQUEST_MS = 15_000;
export const AD_RESULT_RUN_MS = 5_000;
export const AD_RESULT_RETRY_MS = 60_000;
/** rows read again and ended in one claim (no request), so a long list of rows to close never holds a place for long */
const RUN_ENDED = 100;
const HEARTBEAT_MS = 5_000;

export const adResultSenderKey = (platform: AdPlatform): string => `ad_results:${platform}`;

export type OpenAdSender = (o: { tenantId: string; platform: AdPlatform }) => AdResultSender | undefined;
export type AdResultOpsCode =
  | 'no_sender'
  | 'no_connection'
  | 'invalid_message'
  | 'not_supported'
  | 'unusable'
  | 'no_check'
  | 'our_error'
  | 'sender_died'
  | 'match_key_unreadable'
  /** M16-12a part 2b: our app's daily limit (scope `app`) is used up; once per platform and Pacific day in this process */
  | 'daily_limit';
export type AdResultOps = (o: { tenantId: string; platform: AdPlatform; code: AdResultOpsCode }) => void;

export interface AdResultSendDeps {
  clock: Clock;
  registry: () => WorkRegistry;
  /** absent where the kind is only queued (the API), and in production until M16-13a and M16-14a */
  openSender?: OpenAdSender | undefined;
  rate?: AdSendRate | undefined;
  ops?: AdResultOps | undefined;
  check?: CheckDeps | undefined;
  random?: (() => number) | undefined;
  requestMs?: number | undefined;
  /** M16-12a part 2b: the platforms stopped for this process (config CRM_AD_RESULTS_STOPPED); nothing is taken or sent for them */
  stopped?: readonly AdPlatform[] | undefined;
  /** M16-12a part 2b: the daily pause of this process (one is made per kind when absent) */
  pause?: DailyPause | undefined;
}

/** Queues the sender of a platform for `at`, in the caller's transaction; an earlier wake-up wins. */
export async function wakeAdResultSender(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  platform: AdPlatform,
  at: Date,
  correlationId: string = uuidv7(),
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: AD_RESULTS_SEND_KIND,
    correlationId,
    refType: AD_RESULT_SENDER_REF,
    orderingKey: adResultSenderKey(platform),
    dedupeKey: adResultSenderKey(platform),
    notBefore: at,
    keepEarliest: true,
  });
}

/** The wake hook of the commands and the consumer (AdResultCtx.wake). */
export function adResultWakeOf(registry: () => WorkRegistry, clock: Clock): AdResultWake {
  return (tx, platform, at) => wakeAdResultSender(tx, registry(), clock, platform, at);
}

/** The send kinds made with a sender (`openSender`): production has none today, and then nothing is woken for it. */
const WITH_SENDER = new WeakSet<WorkKind>();

/** Does this registry's sender of ad results have a sender at all (the simulator outside production; none in production today)? */
export function adResultSendersIn(registry: WorkRegistry): boolean {
  const kind = registry.all().find((k) => k.name === AD_RESULTS_SEND_KIND);
  return kind !== undefined && WITH_SENDER.has(kind);
}

export function adResultSendKind(deps: AdResultSendDeps): WorkKind {
  const kind = makeSendKind({ ...deps, pause: deps.pause ?? new DailyPause() });
  if (deps.openSender) WITH_SENDER.add(kind);
  return kind;
}

function makeSendKind(deps: AdResultSendDeps): WorkKind {
  return {
    name: AD_RESULTS_SEND_KIND,
    pool: 'c', // a platform that hangs never takes a place from a customer's message; at most half of pool c (KIND_GROUP_CAP)
    priority: 3, // partner webhooks go first
    orderingKey: 'required', // one sender per business and platform
    expiry: { kind: 'never', reason: 'the results it stands for have their own end (too old, unknown)' },
    pause: { maintenance: 'hold', suspended: 'hold' },
    // for our own faults only: the platform's answers are recorded on the rows. Dead: the hourly check wakes it again.
    retry: { maxAttempts: 8, baseDelayMs: 1_000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 45_000,
    deadLetterOwner: 'platform_operations',
    onDeadLetter: (item) => {
      const platform = platformOfKey(item.orderingKey);
      if (platform) deps.ops?.({ tenantId: item.tenantId, platform, code: 'sender_died' });
    },
    handler: async (ctx) => {
      const platform = platformOfKey(ctx.item.orderingKey);
      if (!platform) return { status: 'dead', errorCode: 'bad_work_item' };
      const { correlationId } = await ctx.details();
      const sender = deps.openSender?.({ tenantId: ctx.item.tenantId, platform });
      if (!sender) {
        // no row is touched; the hourly check comes back. No sender in this process at all (production today): said once an hour
        // by the hourly check as a count, not here per business
        if (deps.openSender) deps.ops?.({ tenantId: ctx.item.tenantId, platform, code: 'no_sender' });
        return ctx.inTenant(async (tx) => {
          await ctx.completeIn(tx);
          return { status: 'done' as const };
        });
      }
      const run = new Run(ctx, deps, sender, platform, correlationId);
      const end = await run.sendWhatIsDue();
      await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return; // the pool records "fenced"
        const at =
          end.kind === 'none'
            ? null
            : nextWake(
                await nextAdResultTurnAt(
                  tx,
                  platform,
                  deps.clock.now(),
                  sender,
                  deps.pause?.until(platform, deps.clock.now()) ?? null,
                ),
                end,
                deps.clock.now(),
              );
        if (at) await wakeAdResultSender(tx, deps.registry(), deps.clock, platform, at, correlationId);
        await ctx.completeIn(tx);
      });
      return { status: 'done' };
    },
  };
}

/**
 * How a claim ends. The one rule of the wake: every stop of a run names its next time or `none`, and the end of the run uses only
 * that.
 *   none   nobody is woken: a business that is not open (moved out, closing; also a lead held for a move), the claim lost. Whoever
 *          opens the business again, the hourly check, or the holder of the claim wakes it.
 *   next   the earliest due row of a channel that can send (`nextAdResultTurnAt`), never before `notBefore` (the pace of the
 *          platform, a place in this process's minute, a minute after our own fault). No row a channel can send: no wake (a
 *          reconnect or a healthy connection wakes it).
 * A wake at a time <= now only when this run took or closed at least one row (`progressed`); otherwise a minute later at the earliest.
 */
export type RunEnd = { kind: 'none' } | { kind: 'next'; notBefore: Date | null; progressed: boolean };

export function nextWake(next: Date | null, end: Extract<RunEnd, { kind: 'next' }>, now: Date): Date | null {
  if (next === null) return null;
  let at = Math.max(next.getTime(), end.notBefore?.getTime() ?? 0);
  if (at <= now.getTime() && !end.progressed) at = now.getTime() + AD_RESULT_RETRY_MS;
  return new Date(at);
}

const platformOfKey = (key: string | null): AdPlatform | null => {
  const p = key?.startsWith('ad_results:') ? key.slice('ad_results:'.length) : null;
  return isAdPlatform(p) ? p : null;
};

/** T1 said `retry`: roll T1 back (this error leaves the transaction), then give the attempt back. */
class RollBack extends Error {
  readonly take: Extract<TakeResult, { kind: 'retry' }>;
  constructor(take: Extract<TakeResult, { kind: 'retry' }>) {
    super('ad results: roll back the turn');
    this.take = take;
  }
}

/** One claim of a sender: its turns, one after the other. */
class Run {
  readonly #lost = new AbortController();
  /** 10 requests a claim; 1 (a probe) after 5 requests in a row without an answer since the last accepted one */
  #maxRequests = MAX_SENDS_PER_RUN;
  readonly #stop: AbortSignal;
  readonly ctx: WorkContext;
  readonly deps: AdResultSendDeps;
  readonly sender: AdResultSender;
  readonly platform: AdPlatform;
  readonly correlationId: string;

  constructor(
    ctx: WorkContext,
    deps: AdResultSendDeps,
    sender: AdResultSender,
    platform: AdPlatform,
    correlationId: string,
  ) {
    this.ctx = ctx;
    this.deps = deps;
    this.sender = sender;
    this.platform = platform;
    this.correlationId = correlationId;
    this.#stop = AbortSignal.any([ctx.signal, ctx.stopping, this.#lost.signal]);
  }

  #ops(code: AdResultOpsCode): void {
    try {
      this.deps.ops?.({ tenantId: this.ctx.item.tenantId, platform: this.platform, code });
    } catch {
      // an alert never fails the sender
    }
  }

  /** The turns of this claim, and how it ends (`RunEnd`: the next time, or none). */
  async sendWhatIsDue(): Promise<RunEnd> {
    const started = performance.now();
    let requests = 0;
    let ended = 0;
    let first = true;
    let progressed = false;
    const next = (notBefore: Date | null = null): RunEnd => ({ kind: 'next', notBefore, progressed });
    while (requests < this.#maxRequests && ended < RUN_ENDED) {
      // the process stops or the claim's time is up: the rows say when
      if (this.#stop.aborted || performance.now() - started > AD_RESULT_RUN_MS) return next();
      const take = await this.#take(first);
      first = false;
      if (take === null) return { kind: 'none' }; // the claim is not ours any more
      switch (take.kind) {
        case 'stop': // the business is not open, or the lead is held for a move
          return { kind: 'none' };
        case 'none': // no due row of a channel that can send (no sender for it, no connection, not healthy)
          return next();
        case 'wait': // the pace of the platform or of this process
          return next(take.at);
        case 'ended':
          progressed = true;
          ended++;
          continue;
        case 'not_supported':
        case 'invalid_message':
          this.#ops(take.kind);
          progressed = true;
          ended++;
          continue;
        case 'retry':
          // the row moved a minute ahead (T2r): the others may go now
          progressed = true;
          return next();
        case 'request': {
          progressed = true;
          requests++;
          const after = await this.#request(take.turn);
          if (after) return next(after);
        }
      }
    }
    return next(); // 10 requests or 100 rows closed in this claim
  }

  /** T1, fenced by the claim. A `retry` rolls it back, and the attempt is given back in a new transaction (T2r). */
  async #take(first: boolean): Promise<TakeResult | null> {
    const { ctx, deps } = this;
    try {
      return await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return null;
        if (first)
          await tx.db
            .updateTable('platform.work_item')
            .set({ dedupe_key: null })
            .where('id', '=', ctx.item.id)
            .execute();
        const now = deps.clock.now();
        if (first && (await noAnswerStreak(tx, this.platform)) >= PROBE_AFTER_NO_ANSWERS)
          this.#maxRequests = 1;
        const r = await takeAdResultTurn(tx, now, this.platform, {
          sender: this.sender,
          rate: deps.rate,
          check: deps.check,
          random: deps.random,
          pause: deps.pause,
          stopped: deps.stopped,
        });
        if (r.kind === 'retry') throw new RollBack(r);
        if (r.kind === 'none' && (await this.#waitsForConnection(tx))) this.#ops('no_connection');
        return r;
      });
    } catch (e) {
      if (!(e instanceof RollBack)) throw e;
      await ctx.inTenant((tx) =>
        sql`
          update adresult.ad_result set next_attempt_at = ${new Date(deps.clock.now().getTime() + AD_RESULT_RETRY_MS)}
           where id = ${e.take.resultId} and state = 'waiting' and turn = ${e.take.turn}`.execute(tx.db),
      );
      return e.take;
    }
  }

  /** Rows wait while the platform is switched on but no channel has a working connection (operations are told). */
  async #waitsForConnection(tx: TenantTx): Promise<boolean> {
    const r = await sql<{ waits: boolean }>`
      select exists (select 1 from adresult.setting s where s.platform = ${this.platform} and s.mode <> 'off')
         and exists (select 1 from adresult.ad_result r
                      where r.platform = ${this.platform} and r.state = 'waiting' and r.next_attempt_at <= ${this.deps.clock.now()})
         and not exists (select 1 from adresult.connection c
                          where c.platform = ${this.platform} and c.status = 'active') as waits`.execute(
      tx.db,
    );
    return r.rows[0]?.waits === true;
  }

  /** T2, the call, T3. Answers null to go on, or the time before which this sender must not come back (the run stops). */
  async #request(turn: AdResultTurn): Promise<Date | null> {
    const { ctx, deps } = this;
    if (turn.kind === 'check' && !this.sender.check) {
      // a sender without questions cannot learn the result: unknown, and operations are told
      await ctx.inTenant((tx) =>
        sql`
          update adresult.ad_result set state = 'unknown', reason = 'no_answer', finished_at = ${deps.clock.now()},
                 next_attempt_at = null
           where id = ${turn.resultId} and state = 'checking' and turn = ${turn.turn}`.execute(tx.db),
      );
      this.#ops('no_check');
      return null;
    }
    // a place in this process's minute first (T1 saw one free; another sender of this process may have taken it since)
    if (deps.rate && !deps.rate.take(this.platform, deps.clock.now(), ctx.item.tenantId)) {
      await ctx.inTenant(async (tx) => {
        if (turn.kind === 'send') await this.#giveBack(tx, turn, deps.clock.now());
        else
          await sql`update adresult.ad_result set next_attempt_at = ${turn.dueAt ?? deps.clock.now()}
                     where id = ${turn.resultId} and state = 'checking' and turn = ${turn.turn}`.execute(
            tx.db,
          );
      });
      return deps.rate.freeAt(this.platform, deps.clock.now(), ctx.item.tenantId);
    }
    // T2, for a send and for a question: right before the request, nothing open during it
    let goes: { id: string; secretRef: SecretRef } | null;
    try {
      goes = await ctx.inTenant((tx) => this.#t2(tx, turn));
    } catch {
      // T2 failed (a database error in a read, or at commit) and was rolled back. The request is made only after T2 returned, so
      // it is certain that nothing left: the attempt is given back in a NEW transaction (the old one is dead), fenced by this
      // turn, and the row goes again later. A failure here too: the lease ends and the next turn takes the row back (it has no
      // attempt time, so its attempt is given back there). A question simply comes back after its lease.
      deps.rate?.giveBack(this.platform, ctx.item.tenantId);
      const later = new Date(deps.clock.now().getTime() + AD_RESULT_RETRY_MS);
      if (turn.kind === 'send') await ctx.inTenant((tx) => this.#giveBack(tx, turn, later));
      return later;
    }
    if (!goes) {
      // not sent: the row was given back (the next turn reads it again), or the claim is lost (the next turn sees that)
      deps.rate?.giveBack(this.platform, ctx.item.tenantId);
      return null;
    }
    const connection = goes;
    let answer: Awaited<ReturnType<AdResultSender['send']>>;
    try {
      answer = await this.#call(turn, connection);
    } catch (e) {
      return this.#ourFault(turn, e);
    }
    const rec = await ctx.inTenant((tx) =>
      recordAdResultAnswer(
        tx,
        {
          now: deps.clock.now(),
          clock: deps.clock,
          registry: deps.registry(),
          correlationId: this.correlationId,
          random: deps.random,
          pause: deps.pause,
        },
        turn,
        answer,
      ),
    );
    // the one operations alert of the app's daily limit: the platform and the business it happened in (codes only)
    if (rec.paused) this.#ops('daily_limit');
    return null;
  }

  /** The request, with no transaction open. A claim that somebody else took over stops it. */
  async #call(
    turn: AdResultTurn,
    connection: { id: string; secretRef: SecretRef },
  ): Promise<Awaited<ReturnType<AdResultSender['send']>>> {
    const beat = setInterval(() => {
      this.ctx.heartbeat().then(
        (ours) => (ours ? undefined : this.#lost.abort()),
        () => undefined,
      );
    }, HEARTBEAT_MS);
    const signal = AbortSignal.any([
      this.#stop,
      AbortSignal.timeout(this.deps.requestMs ?? AD_RESULT_REQUEST_MS),
    ]);
    try {
      const o = { mode: turn.mode, signal, connection };
      if (turn.kind === 'check')
        return await (this.sender.check as NonNullable<AdResultSender['check']>)(turn.requestId as string, o);
      if (!turn.message) throw new Error('ad results: a send without a message');
      return await this.sender.send(turn.message, o);
    } finally {
      clearInterval(beat);
    }
  }

  /**
   * The sender threw: never the platform's answer. Operations get the code only.
   *   invalid_message, not_supported (refused before anything left): this row alone ends `no_click_id`, the sender goes on;
   *   any other AdResultsError (unusable, refused_in_production: refused before anything left): the attempt is given back, the run
   *   stops for a minute;
   *   any error that is not an AdResultsError: it is NOT certain that nothing left, so the attempt counts and the row follows the
   *   rules of no answer.
   */
  async #ourFault(turn: AdResultTurn, e: unknown): Promise<Date | null> {
    const { ctx, deps } = this;
    const code = isAdResultsError(e) ? e.code : 'our_error';
    const now = deps.clock.now();
    const later = new Date(now.getTime() + AD_RESULT_RETRY_MS);
    if (turn.kind === 'send' && (code === 'invalid_message' || code === 'not_supported')) {
      // the adapter refused before anything left: not_supported is an id kind it does not carry (no_click_id); a message it
      // refused gets the truthful reason, or, when its target, time or value is the problem, waits an hour (too_old at the latest)
      const reason =
        code === 'not_supported'
          ? 'no_click_id'
          : turn.facts
            ? misfitReason(turn.facts, turn.fieldNumber ?? null)
            : null;
      await ctx.inTenant(async (tx) => {
        if (reason)
          await sql`
            update adresult.ad_result
               set attempts = greatest(attempts - 1, 0),
                   state = case when attempts - 1 > 0 then 'unknown' else 'not_sent' end, reason = ${reason},
                   finished_at = ${now}, lease_until = null, next_attempt_at = null
             where id = ${turn.resultId} and state = 'sending' and turn = ${turn.turn}`.execute(tx.db);
        else await this.#giveBack(tx, turn, new Date(now.getTime() + MISFIT_WAIT_MS));
      });
      this.#ops(code === 'invalid_message' ? 'invalid_message' : 'not_supported');
      return null;
    }
    await ctx.inTenant(async (tx) => {
      if (turn.kind === 'check')
        await sql`update adresult.ad_result set next_attempt_at = ${later}
                   where id = ${turn.resultId} and state = 'checking' and turn = ${turn.turn}`.execute(tx.db);
      else if (isAdResultsError(e)) await this.#giveBack(tx, turn, later);
      else
        await recordAdResultAnswer(
          tx,
          {
            now,
            clock: deps.clock,
            registry: deps.registry(),
            correlationId: this.correlationId,
            random: deps.random,
          },
          turn,
          { kind: 'no_answer' },
        );
    });
    this.#ops(code === 'unusable' ? 'unusable' : 'our_error');
    return later;
  }

  /**
   * T2: the claim is still ours, the business open, the connection of this turn still active (its token reference goes with the
   * request), and the row still this turn's: a send is read again (`stillGoes`) and gets its attempt time; a question needs its row
   * still `checking` with its request id. Answers the connection, or null (a send that does not go is given back here).
   */
  async #t2(tx: TenantTx, turn: AdResultTurn): Promise<{ id: string; secretRef: SecretRef } | null> {
    const { ctx, deps } = this;
    if (!(await ctx.stillClaimedIn(tx))) return null;
    const now = deps.clock.now();
    const back = async () => {
      if (turn.kind === 'send') await this.#giveBack(tx, turn, now);
      return null;
    };
    if (!(await tenantOpenIn(tx)).open) return back();
    // M16-12a part 2b: an operations stop and the daily pause (both in memory) are checked again after the last look below
    const held = () =>
      deps.stopped?.includes(this.platform) === true ||
      (turn.kind === 'send' && deps.pause?.until(this.platform, now) != null);
    if (held()) return back();
    const connection = await turnAdConnection(tx, turn.connectionId);
    if (!connection) return back();
    // the connection is checked again in the LAST statement of T2 (a new snapshot): a swap, Disconnect or restore that committed
    // while T2 waited in a read stops the request; nothing is locked over the call
    const stillActive = sql`exists (select 1 from adresult.connection c
                                     where c.id = ${connection.id} and c.status = 'active'
                                       and c.secret_ref = ${connection.secretRef})`;
    if (turn.kind === 'check') {
      const r = await sql<{ ok: boolean }>`
        select (exists (select 1 from adresult.ad_result
                         where id = ${turn.resultId} and state = 'checking' and turn = ${turn.turn}
                           and request_id is not null) and ${stillActive}) as ok`.execute(tx.db);
      return r.rows[0]?.ok ? connection : null;
    }
    const look = turn.facts ? await stillGoesNow(tx, turn.facts, deps.check) : false;
    if (!turn.facts || look === false) return back();
    // M16-12a part 2b: a stop of operations that came after T1 holds here too (the tool's marker in `slow_until`, read last by the
    // look, or the process's config list), as does the daily pause; the attempt is given back
    if (isStopMarker(look.slowUntil, now) || held()) return back();
    // the hashes, from what the last look read (switches now, the person checked), in this transaction; then the final message
    const hashes = await this.#hashes(tx, turn.facts, turn.channel, look);
    if (turn.facts.clickId.kind === 'match_keys' && !hashes.phoneSha256 && !hashes.emailSha256) {
      await sql`
        update adresult.ad_result
           set attempts = greatest(attempts - 1, 0),
               state = case when attempts - 1 > 0 then 'unknown' else 'not_sent' end, reason = 'no_click_id',
               finished_at = ${now}, lease_until = null, next_attempt_at = null
         where id = ${turn.resultId} and state = 'sending' and turn = ${turn.turn}`.execute(tx.db);
      return null;
    }
    turn.message = buildAdResultMessage(turn.facts, turn.fieldNumber ?? null, hashes);
    const r = await sql`
      update adresult.ad_result set last_attempt_at = ${now}
       where id = ${turn.resultId} and state = 'sending' and turn = ${turn.turn} and ${stillActive}`.execute(
      tx.db,
    );
    // no row changed: the connection went, or the row is not this turn's any more; no request (a row still ours is given back)
    return r.numAffectedRows === 1n ? connection : back();
  }

  /**
   * The hashes of the person the last look checked (`look.contactId`; the lead is not read again): only the keys switched on NOW
   * (`look`, not T1's facts) that the sender matches by; none on the WhatsApp way or with a gbraid or wbraid; a hash-only turn only
   * the keys T1 found.
   */
  async #hashes(
    tx: TenantTx,
    facts: NonNullable<AdResultTurn['facts']>,
    channel: AdResultTurn['channel'],
    look: StillGoes,
  ): Promise<HashedKeys> {
    const key = facts.clickId;
    const keys = this.sender.matchKeys ?? {};
    const allowed = channel === 'main' && key.kind !== 'gbraid' && key.kind !== 'wbraid';
    const want = {
      phone:
        allowed && look.phone && keys.phoneSha256 !== undefined && (key.kind !== 'match_keys' || key.phone),
      email:
        allowed && look.email && keys.emailSha256 !== undefined && (key.kind !== 'match_keys' || key.email),
    };
    if (!want.phone && !want.email) return {};
    return hashedKeysOf(tx, look.contactId, this.platform, want, {
      skipped: () => this.#ops('match_key_unreadable'),
    });
  }

  /** Nothing left us for this turn: back to `waiting`, the attempt given back. */
  async #giveBack(tx: TenantTx, turn: AdResultTurn, at: Date): Promise<void> {
    await sql`
      update adresult.ad_result
         set state = 'waiting', lease_until = null, attempts = greatest(attempts - 1, 0), next_attempt_at = ${at}
       where id = ${turn.resultId} and state = 'sending' and turn = ${turn.turn}`.execute(tx.db);
  }
}

/**
 * The worker's hourly call for each runnable business: every platform with open rows and no sender item gets its sender back (an
 * item that died, or was lost), and waiting rows too old for their platform end `too_old` (also those that wait for a connection
 * that has no access). Answers how many senders it woke.
 */
export async function ensureAdResultSenders(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
  o: { noSender?: (() => void) | undefined } = {},
): Promise<number> {
  const now = clock.now();
  // a business that is not open is never woken: whoever opens it again, or this check after that, does
  if (!(await tenantOpenIn(tx)).open) return 0;
  // SKIP LOCKED: a row a sender turn or an erasure holds now is ended next hour (never a wait between two row lockers)
  for (const platform of AD_PLATFORMS)
    await sql`
      update adresult.ad_result
         set state = case when attempts > 0 then 'unknown' else 'not_sent' end, reason = 'too_old',
             finished_at = ${now}, lease_until = null, next_attempt_at = null
       where id in (select id from adresult.ad_result
                     where platform = ${platform} and state = 'waiting'
                       and occurred_at < ${new Date(now.getTime() - AD_RESULT_LIMITS[platform].eventMaxAgeMs)}
                     order by id
                     for update skip locked)`.execute(tx.db);
  const r = await sql<{ platform: AdPlatform }>`
    select p.platform from (values ('meta'), ('google')) as p (platform)
     where exists (select 1 from adresult.ad_result r
                    where r.platform = p.platform and r.state in ('waiting', 'checking', 'sending'))
       and not exists (select 1 from platform.work_item w
                        where w.kind = ${AD_RESULTS_SEND_KIND} and w.ordering_key = 'ad_results:' || p.platform
                          and w.state in ('ready', 'claimed'))
     order by 1`.execute(tx.db);
  if (r.rows.length === 0) return 0;
  if (!adResultSendersIn(registry)) {
    // no sender in this process (production until M16-13a and M16-14a): nothing is woken; the caller counts it for operations
    o.noSender?.();
    return 0;
  }
  for (const { platform } of r.rows)
    await wakeAdResultSender(tx, registry, clock, platform, now, correlationId);
  return r.rows.length;
}
