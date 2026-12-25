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
//     | 'our_error' | 'sender_died';  type AdResultOps = (o: { tenantId, platform, code }) => void   (operations only: codes)
//   interface AdResultSendDeps { clock; registry: () => WorkRegistry; openSender?; rate?: ProcessRate; ops?: AdResultOps;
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
//   T2            `stillGoes` right before the request, and `last_attempt_at` (nothing else)
//   call          the port, with a heartbeat; aborted at 15 s or when the claim is lost
//   T3 (outcome)  lock the setting row, record the answer where the row is still `sending` with this turn
// A database error inside the read of the answer to sharing (`retry`) rolls T1 back; the attempt is given back in a new
// transaction, only where the row is still `waiting` with the turn T1 read.
import type { AdResultSender, ProcessRate } from '../../platform/adresults/index.ts';
import {
  isAdResultsError,
  MAX_SENDS_PER_RUN,
  PROBE_AFTER_NO_ANSWERS,
} from '../../platform/adresults/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { uuidv7 } from '../../platform/ids.ts';
import { tenantOpenIn } from '../../platform/tenancy/index.ts';
import { enqueue, type WorkContext, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { AD_RESULT_LIMITS, type CheckDeps, stillGoes } from './checks.ts';
import { recordAdResultAnswer } from './outcome.ts';
import {
  type AdResultTurn,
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
  | 'sender_died';
export type AdResultOps = (o: { tenantId: string; platform: AdPlatform; code: AdResultOpsCode }) => void;

export interface AdResultSendDeps {
  clock: Clock;
  registry: () => WorkRegistry;
  /** absent where the kind is only queued (the API), and in production until M16-13a and M16-14a */
  openSender?: OpenAdSender | undefined;
  rate?: ProcessRate | undefined;
  ops?: AdResultOps | undefined;
  check?: CheckDeps | undefined;
  random?: (() => number) | undefined;
  requestMs?: number | undefined;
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

export function adResultSendKind(deps: AdResultSendDeps): WorkKind {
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
        // no row is touched; the hourly check comes back
        deps.ops?.({ tenantId: ctx.item.tenantId, platform, code: 'no_sender' });
        return ctx.inTenant(async (tx) => {
          await ctx.completeIn(tx);
          return { status: 'done' as const };
        });
      }
      const run = new Run(ctx, deps, sender, platform, correlationId);
      const again = await run.sendWhatIsDue();
      await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return; // the pool records "fenced"
        const now = deps.clock.now();
        const next = await nextAdResultTurnAt(tx, platform, now, sender);
        const at = [next, again]
          .filter((d): d is Date => d !== null)
          .sort((a, b) => a.getTime() - b.getTime())[0];
        if (at) await wakeAdResultSender(tx, deps.registry(), deps.clock, platform, at, correlationId);
        await ctx.completeIn(tx);
      });
      return { status: 'done' };
    },
  };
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

  /** The turns of this claim. Answers an extra time to come back (the pace of this process, a given-back attempt), or null. */
  async sendWhatIsDue(): Promise<Date | null> {
    const started = performance.now();
    let requests = 0;
    let ended = 0;
    let first = true;
    while (requests < this.#maxRequests && ended < RUN_ENDED) {
      if (this.#stop.aborted || performance.now() - started > AD_RESULT_RUN_MS) return null;
      const take = await this.#take(first);
      first = false;
      if (take === null) return null; // the claim is not ours any more
      switch (take.kind) {
        case 'stop':
        case 'none':
          return null;
        case 'wait':
          return take.at;
        case 'ended':
          ended++;
          continue;
        case 'not_supported':
        case 'invalid_message':
          this.#ops(take.kind);
          ended++;
          continue;
        case 'retry':
          return new Date(this.deps.clock.now().getTime() + AD_RESULT_RETRY_MS);
        case 'request':
          requests++;
          if (!(await this.#request(take.turn)))
            return new Date(this.deps.clock.now().getTime() + AD_RESULT_RETRY_MS);
      }
    }
    return null;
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

  /** T2, the call, T3. Answers false when the run should stop (our own fault). */
  async #request(turn: AdResultTurn): Promise<boolean> {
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
      return true;
    }
    // a place in this process's minute first (T1 saw one free; another sender of this process may have taken it since)
    if (deps.rate && !deps.rate.take(this.platform, deps.clock.now())) {
      await ctx.inTenant(async (tx) => {
        if (turn.kind === 'send') await this.#giveBack(tx, turn, deps.clock.now());
        else
          await sql`update adresult.ad_result set next_attempt_at = ${turn.dueAt ?? deps.clock.now()}
                     where id = ${turn.resultId} and state = 'checking' and turn = ${turn.turn}`.execute(
            tx.db,
          );
      });
      return false;
    }
    if (turn.kind === 'send') {
      let goes: boolean;
      try {
        goes = await ctx.inTenant(async (tx) => {
          if (!(await ctx.stillClaimedIn(tx))) return false;
          if (!turn.facts || !(await stillGoes(tx, turn.facts, deps.check))) {
            await this.#giveBack(tx, turn, deps.clock.now());
            return false;
          }
          const r = await sql`
            update adresult.ad_result set last_attempt_at = ${deps.clock.now()}
             where id = ${turn.resultId} and state = 'sending' and turn = ${turn.turn}`.execute(tx.db);
          return r.numAffectedRows === 1n;
        });
      } catch {
        // T2 failed (a database error in the read of the answer to sharing, or at commit) and was rolled back. The request is made
        // only after T2 returned, so it is certain that nothing left: the attempt is given back in a NEW transaction (the old one
        // is dead), fenced by this turn, and the row goes again later. A failure here too: the lease ends and the next turn takes
        // the row back (it has no attempt time, so its attempt is given back there).
        deps.rate?.giveBack(this.platform);
        const later = new Date(deps.clock.now().getTime() + AD_RESULT_RETRY_MS);
        await ctx.inTenant((tx) => this.#giveBack(tx, turn, later));
        return false;
      }
      if (!goes) {
        deps.rate?.giveBack(this.platform);
        return true;
      }
    }
    let answer: Awaited<ReturnType<AdResultSender['send']>>;
    try {
      answer = await this.#call(turn);
    } catch (e) {
      return this.#ourFault(turn, e);
    }
    await ctx.inTenant((tx) =>
      recordAdResultAnswer(
        tx,
        {
          now: deps.clock.now(),
          clock: deps.clock,
          registry: deps.registry(),
          correlationId: this.correlationId,
          random: deps.random,
        },
        turn,
        answer,
      ),
    );
    return true;
  }

  /** The request, with no transaction open. A claim that somebody else took over stops it. */
  async #call(turn: AdResultTurn): Promise<Awaited<ReturnType<AdResultSender['send']>>> {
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
      const o = { mode: turn.mode, signal };
      if (turn.kind === 'check')
        return await (this.sender.check as NonNullable<AdResultSender['check']>)(turn.requestId as string, o);
      if (!turn.message) throw new Error('ad results: a send without a message');
      return await this.sender.send(turn.message, o);
    } finally {
      clearInterval(beat);
    }
  }

  /** The sender threw (our own fault, never the platform's answer): the row goes back or ends; operations get the code only. */
  async #ourFault(turn: AdResultTurn, e: unknown): Promise<boolean> {
    const { ctx, deps } = this;
    const code = isAdResultsError(e) ? e.code : 'our_error';
    const now = deps.clock.now();
    if (turn.kind === 'send' && (code === 'invalid_message' || code === 'not_supported')) {
      // nothing left us: this row alone ends `no_click_id` (tried before: `unknown`), the sender goes on
      await ctx.inTenant((tx) =>
        sql`
          update adresult.ad_result
             set attempts = greatest(attempts - 1, 0),
                 state = case when attempts - 1 > 0 then 'unknown' else 'not_sent' end, reason = 'no_click_id',
                 finished_at = ${now}, lease_until = null, next_attempt_at = null
           where id = ${turn.resultId} and state = 'sending' and turn = ${turn.turn}`.execute(tx.db),
      );
      this.#ops(code === 'invalid_message' ? 'invalid_message' : 'not_supported');
      return true;
    }
    await ctx.inTenant(async (tx) => {
      if (turn.kind === 'send') await this.#giveBack(tx, turn, new Date(now.getTime() + AD_RESULT_RETRY_MS));
      else
        await sql`update adresult.ad_result set next_attempt_at = ${new Date(now.getTime() + AD_RESULT_RETRY_MS)}
                   where id = ${turn.resultId} and state = 'checking' and turn = ${turn.turn}`.execute(tx.db);
    });
    this.#ops(code === 'unusable' ? 'unusable' : 'our_error');
    return false;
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
): Promise<number> {
  const now = clock.now();
  if (!(await tenantOpenIn(tx)).open) return 0;
  for (const platform of AD_PLATFORMS)
    await sql`
      update adresult.ad_result
         set state = case when attempts > 0 then 'unknown' else 'not_sent' end, reason = 'too_old',
             finished_at = ${now}, lease_until = null, next_attempt_at = null
       where platform = ${platform} and state = 'waiting'
         and occurred_at < ${new Date(now.getTime() - AD_RESULT_LIMITS[platform].eventMaxAgeMs)}`.execute(
      tx.db,
    );
  const r = await sql<{ platform: AdPlatform }>`
    select p.platform from (values ('meta'), ('google')) as p (platform)
     where exists (select 1 from adresult.ad_result r
                    where r.platform = p.platform and r.state in ('waiting', 'checking', 'sending'))
       and not exists (select 1 from platform.work_item w
                        where w.kind = ${AD_RESULTS_SEND_KIND} and w.ordering_key = 'ad_results:' || p.platform
                          and w.state in ('ready', 'claimed'))
     order by 1`.execute(tx.db);
  for (const { platform } of r.rows)
    await wakeAdResultSender(tx, registry, clock, platform, now, correlationId);
  return r.rows.length;
}
