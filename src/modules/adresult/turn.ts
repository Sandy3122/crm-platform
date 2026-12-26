// M16-12a part 2: the sender's turn (T1 of sender.ts), in ONE short transaction that commits before anything is sent. The one lock
// order of ad results: the platform's setting row (FOR NO KEY UPDATE), then its connection rows, then its result rows.
//  1. the setting row is locked; a business that does not run now takes nothing and closes nothing;
//  2. rows `sending` whose lease ended (a worker died during the request) go through the no-answer rules; their first attempt is
//     the last one when they have none yet;
//  3. the pace: nothing before `slow_until`, `next_send_at`, or a free place in this process's minute (`ProcessRate`);
//     M16-12a part 2b: a platform stopped by operations (config CRM_AD_RESULTS_STOPPED) takes no new row (`stop`); step 2 has run
//     before, so rows whose lease ended are still closed by the no-answer rules (nothing else is closed);
//     while this process's daily pause of the platform holds (`DailyPause`, after `daily_limit`), only questions about taken
//     results are asked, nothing is sent;
//  4. a channel counts only with a sender that carries it and an active connection that is healthy (main: `results`, or Meta's
//     `test` connection in test mode; WhatsApp: `whatsapp`, never in test mode, M16-13b); rows of other channels wait and use no
//     attempt;
//  5. the oldest due row: `waiting`, or `checking` with its question due;
//  6. a waiting row is read again (`checkBeforeSending`): `end` ends it here, `retry` must ROLL BACK this transaction (the caller
//     gives the attempt back in a new one), `go` makes it `sending` with the next turn (the fence), one more attempt and a lease,
//     and moves `next_send_at`. A checking row gets the next turn and its question.
import type {
  AdResultMessage,
  AdResultSender,
  AdSendRate,
  DailyPause,
  RepeatRule,
  SenderLimits,
} from '../../platform/adresults/index.ts';
import {
  afterNoAnswer,
  isAdResultsError,
  nextSendAt,
  noAnswerWaitMs,
} from '../../platform/adresults/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { tenantOpenIn } from '../../platform/tenancy/index.ts';
import { inquiryResultNumber } from '../inquiry/index.ts';
import { type CheckDeps, checkBeforeSending, endOpenResult, type SendFacts } from './checks.ts';
import { activeAdConnection, purposeOf } from './connections.ts';
import {
  adResultValue,
  buildAdResultMessage,
  misfitReason,
  PLATFORM_ID_KIND_OF,
  STAND_IN_HASHES,
} from './message.ts';
import { endCheckingResults, lockAdResultSettingRow } from './settings.ts';
import { AD_CHANNELS, type AdChannel, type AdMode, type AdPlatform } from './types.ts';

/** A message whose target, time or value does not fit waits this long; operations are told each time (it ends too_old at the latest). */
export const MISFIT_WAIT_MS = 3_600_000;

/** Longer than one request can take (15 s) and the reads around it. */
export const AD_RESULT_LEASE_MS = 60_000;

/** One request of a turn: a send, or the question about a taken result. In memory only (the message is personal data). */
export interface AdResultTurn {
  kind: 'send' | 'check';
  resultId: string;
  /** the fence: only the turn that got this number may record the answer */
  turn: number;
  platform: AdPlatform;
  channel: AdChannel;
  mode: Exclude<AdMode, 'off'>;
  connectionId: string;
  repeat: RepeatRule;
  /** attempts before this turn: more than 0 means an earlier request may have reached the platform */
  attemptsBefore: number;
  firstAttemptAt: Date | null;
  /** send only */
  facts?: SendFacts;
  message?: AdResultMessage;
  value?: { value: number; currency: string } | null;
  /** send only: the number of the rule's value field T1 read (null: none) */
  fieldNumber?: number | null;
  /** check only: the request id, when it was taken, and when the question was due */
  requestId?: string;
  takenAt?: Date;
  dueAt?: Date;
}

export type TakeResult =
  | { kind: 'stop' }
  | { kind: 'none' }
  | { kind: 'wait'; at: Date }
  /** a row was ended or skipped here: take the next one */
  | { kind: 'ended' }
  | { kind: 'not_supported' }
  /** the message did not fit the closed type: this row ended `no_click_id`, operations are told */
  | { kind: 'invalid_message' }
  /** the answer to sharing could not be read: roll this transaction back, then give the attempt back */
  | { kind: 'retry'; resultId: string; turn: number }
  | { kind: 'request'; turn: AdResultTurn };

export interface TakeDeps {
  sender: AdResultSender;
  rate?: AdSendRate | undefined;
  /** M16-12a part 2b: this process's daily pause per platform (after `daily_limit`): nothing is sent while it holds */
  pause?: DailyPause | undefined;
  /** M16-12a part 2b: the platforms operations stopped for this process (config CRM_AD_RESULTS_STOPPED) */
  stopped?: readonly AdPlatform[] | undefined;
  check?: CheckDeps | undefined;
  random?: (() => number) | undefined;
}

/** The repeat rule of a channel: the strictest of the sender's id kinds of that channel (none: the channel is not carried). */
export function repeatOf(sender: AdResultSender, channel: AdChannel): RepeatRule | null {
  return strictest(
    Object.entries(sender.limits)
      .filter(([kind]) => (kind === 'ctwaClid' ? 'whatsapp' : 'main') === channel)
      .map(([, l]) => l?.repeat)
      .filter((r): r is RepeatRule => r !== undefined),
  );
}

/**
 * M16-12a part 2b: the repeat rule of a hash-only result, from the sender's `matchKeys` for the keys the person has; null when the
 * sender matches by none of them (the row ends `no_click_id`, nothing leaves).
 */
export function matchKeysRepeat(
  sender: AdResultSender,
  keys: { phone: boolean; email: boolean },
): RepeatRule | null {
  const m = sender.matchKeys ?? {};
  return strictest(
    [keys.phone ? m.phoneSha256 : undefined, keys.email ? m.emailSha256 : undefined]
      .filter((l): l is SenderLimits => l !== undefined)
      .map((l) => l.repeat),
  );
}

/** The strictest of some repeat rules: never, then the shortest window, then always; null for none. */
function strictest(rules: readonly RepeatRule[]): RepeatRule | null {
  if (rules.length === 0) return null;
  if (rules.some((r) => r.kind === 'never')) return { kind: 'never' };
  const within = rules.filter((r): r is Extract<RepeatRule, { kind: 'within' }> => r.kind === 'within');
  if (within.length > 0) return { kind: 'within', ms: Math.min(...within.map((r) => r.ms)) };
  return { kind: 'always' };
}

/** The channels that can send now: carried by the sender, with an active and healthy connection. */
export async function usableChannels(
  tx: TenantTx,
  platform: AdPlatform,
  mode: AdMode,
  sender: AdResultSender | undefined,
): Promise<Map<AdChannel, { connectionId: string; repeat: RepeatRule }>> {
  const out = new Map<AdChannel, { connectionId: string; repeat: RepeatRule }>();
  if (!sender || mode === 'off') return out;
  for (const channel of AD_CHANNELS) {
    // M16-13b: Meta has no test way for WhatsApp ad leads (a test would count live): in test mode their rows wait, no attempt
    if (channel === 'whatsapp' && mode === 'test') continue;
    const repeat = repeatOf(sender, channel);
    if (!repeat) continue;
    const c = await activeAdConnection(tx, platform, purposeOf(platform, channel, mode));
    if (c && c.connection.health === 'ok') out.set(channel, { connectionId: c.connection.id, repeat });
  }
  return out;
}

/**
 * After no answer: when the same event goes again, or null when it must not (the repeat rule says so now, or would say so at the
 * time of the next request: Meta never sends at or after the 47th hour from the first attempt).
 */
export function noAnswerAgainAt(o: {
  repeat: RepeatRule;
  firstAttemptAt: Date;
  now: Date;
  attempt: number;
  random?: (() => number) | undefined;
}): Date | null {
  if (afterNoAnswer(o) === 'unknown') return null;
  const at = new Date(o.now.getTime() + noAnswerWaitMs(o.attempt, o.random ?? Math.random));
  return afterNoAnswer({ ...o, now: at }) === 'again' ? at : null;
}

/**
 * Rows `sending` whose lease ended: the request may have left. Their first attempt becomes the last one when they have none (a row
 * whose request never left has neither and simply goes again, its attempt given back); then the repeat rule decides: again later
 * with the same event id, or `unknown` / `no_answer`. Answers how many rows it handled.
 */
export async function endLeaseExpired(
  tx: TenantTx,
  now: Date,
  platform: AdPlatform,
  sender: AdResultSender,
  random: () => number = Math.random,
): Promise<number> {
  const rows = await sql<{
    id: string;
    channel: AdChannel;
    attempts: number;
    first_attempt_at: Date | null;
    last_attempt_at: Date | null;
  }>`
    select id, channel, attempts, first_attempt_at, last_attempt_at from adresult.ad_result
     where platform = ${platform} and state = 'sending' and lease_until <= ${now}
     order by lease_until, id limit 50
     for update skip locked`.execute(tx.db);
  for (const r of rows.rows) {
    // T1 empties last_attempt_at of a row never counted; T2 writes it right before the request. Empty here: T2 never happened
    // (the worker died or lost its claim between T1 and T2), nothing left, the attempt is given back. A row tried before keeps
    // its old last_attempt_at, so for it the two cannot be told apart: it is handled as a request that may have left (safe side).
    // The lease (60 s) is longer than a call (at most 15 s) by 45 s, more than any clock difference between two copies.
    const first = r.first_attempt_at ?? r.last_attempt_at;
    if (r.last_attempt_at === null || first === null) {
      await sql`
        update adresult.ad_result
           set state = 'waiting', lease_until = null, attempts = greatest(attempts - 1, 0), next_attempt_at = ${now}
         where id = ${r.id} and state = 'sending'`.execute(tx.db);
      continue;
    }
    const repeat = repeatOf(sender, r.channel) ?? { kind: 'never' };
    const at = noAnswerAgainAt({ repeat, firstAttemptAt: new Date(first), now, attempt: r.attempts, random });
    if (at)
      await sql`
        update adresult.ad_result
           set state = 'waiting', lease_until = null,
               first_attempt_at = coalesce(first_attempt_at, last_attempt_at),
               next_attempt_at = ${at}
         where id = ${r.id} and state = 'sending'`.execute(tx.db);
    else
      await sql`
        update adresult.ad_result
           set state = 'unknown', reason = 'no_answer', finished_at = ${now}, lease_until = null, next_attempt_at = null,
               first_attempt_at = coalesce(first_attempt_at, last_attempt_at)
         where id = ${r.id} and state = 'sending'`.execute(tx.db);
  }
  return rows.rows.length;
}

/** T1: one row's turn. See the top of this file for the order. */
export async function takeAdResultTurn(
  tx: TenantTx,
  now: Date,
  platform: AdPlatform,
  deps: TakeDeps,
): Promise<TakeResult> {
  const setting = await lockAdResultSettingRow(tx, now, platform);
  if (!(await tenantOpenIn(tx)).open) return { kind: 'stop' };
  await endLeaseExpired(tx, now, platform, deps.sender, deps.random);
  // switched off: nothing is asked any more (also an answer "taken" that arrived after the switch)
  if (setting.mode === 'off') await endCheckingResults(tx, now, platform);
  // M16-12a part 2b: stopped by operations for this process: no new row taken, no attempt used (expired leases are closed above)
  if (deps.stopped?.includes(platform)) return { kind: 'stop' };
  const paused = deps.pause?.until(platform, now) ?? null;
  const paceAt = Math.max(setting.slowUntil?.getTime() ?? 0, setting.nextSendAt?.getTime() ?? 0);
  if (paceAt > now.getTime()) return { kind: 'wait', at: new Date(paceAt) };
  const free = deps.rate?.freeAt(platform, now, tx.tenantId);
  if (free && free.getTime() > now.getTime()) return { kind: 'wait', at: free };

  const channels = await usableChannels(tx, platform, setting.mode, deps.sender);
  // mode off: every due waiting row is read again and ends `switched_off`; no request goes
  const open = setting.mode === 'off' ? [...AD_CHANNELS] : [...channels.keys()];
  if (open.length === 0) return { kind: 'none' };
  const row = (
    await sql<{
      id: string;
      state: 'waiting' | 'checking';
      channel: AdChannel;
      turn: number;
      attempts: number;
      first_attempt_at: Date | null;
      last_attempt_at: Date | null;
      request_id: string | null;
      next_attempt_at: Date;
      value_sent: string | number | null;
      currency_sent: string | null;
    }>`
      select id, state, channel, turn, attempts, first_attempt_at, last_attempt_at, request_id, next_attempt_at,
             value_sent, currency_sent
        from adresult.ad_result
       where platform = ${platform} and channel = any(${open}::text[])
         and state in ('waiting', 'checking') and next_attempt_at <= ${now}
         and (state = 'waiting' or ${setting.mode !== 'off'})
         and (state = 'checking' or ${paused === null})
       order by next_attempt_at, id
       limit 1
       for update skip locked`.execute(tx.db)
  ).rows[0];
  if (!row) return { kind: 'none' };
  const via = channels.get(row.channel);

  if (row.state === 'checking') {
    if (!via || setting.mode === 'off') return { kind: 'none' };
    if (row.request_id === null || row.last_attempt_at === null) {
      // a question without its request id or time cannot be asked: it never learns the result
      await sql`
        update adresult.ad_result
           set state = 'unknown', reason = 'no_answer', finished_at = ${now}, lease_until = null, next_attempt_at = null
         where id = ${row.id} and state = 'checking'`.execute(tx.db);
      return { kind: 'ended' };
    }
    const turn = row.turn + 1;
    await sql`
      update adresult.ad_result set turn = ${turn}, next_attempt_at = ${new Date(now.getTime() + AD_RESULT_LEASE_MS)}
       where id = ${row.id} and state = 'checking'`.execute(tx.db);
    return {
      kind: 'request',
      turn: {
        kind: 'check',
        resultId: row.id,
        turn,
        platform,
        channel: row.channel,
        mode: setting.mode,
        connectionId: via.connectionId,
        repeat: via.repeat,
        attemptsBefore: row.attempts,
        firstAttemptAt: row.first_attempt_at,
        requestId: row.request_id,
        takenAt: new Date(row.last_attempt_at),
        dueAt: new Date(row.next_attempt_at),
      },
    };
  }

  // a row tried before whose repeat window is over (it waited longer than planned: a slow-down, a lost access) never goes again.
  // No attempt counted (never tried, or refused and pressed "Send again"): nothing can count twice, it goes
  if (
    via &&
    row.attempts > 0 &&
    row.first_attempt_at &&
    afterNoAnswer({ repeat: via.repeat, firstAttemptAt: new Date(row.first_attempt_at), now }) === 'unknown'
  ) {
    await sql`
      update adresult.ad_result
         set state = 'unknown', reason = 'no_answer', finished_at = ${now}, lease_until = null, next_attempt_at = null
       where id = ${row.id} and state = 'waiting'`.execute(tx.db);
    return { kind: 'ended' };
  }
  const check = await checkBeforeSending(tx, now, row.id, deps.check);
  switch (check.kind) {
    case 'hold':
      return { kind: 'stop' };
    case 'gone':
      return { kind: 'ended' };
    case 'end':
      await endOpenResult(tx, now, row.id, check.reason);
      return { kind: 'ended' };
    case 'retry':
      return { kind: 'retry', resultId: row.id, turn: row.turn };
    case 'go':
      break;
  }
  // M16-14b part 2 (decision 2): a repeat carries the value of the first attempt, written below at that attempt (Google only); a
  // request that left without a value (a request time, no value) stays without one. "Send again" empties both: a fresh start.
  const facts: SendFacts =
    row.value_sent !== null && row.currency_sent !== null && Number.isFinite(Number(row.value_sent))
      ? { ...check.facts, sent: { value: Number(row.value_sent), currency: row.currency_sent } }
      : platform === 'google' && row.last_attempt_at !== null && row.value_sent === null
        ? { ...check.facts, sent: null }
        : check.facts;
  if (!via || setting.mode === 'off') return { kind: 'none' };
  const key = facts.clickId;
  // M16-12a part 2b: a hash-only result needs a sender that matches by a key the person has; its repeat rule comes from there
  const repeat =
    key.kind === 'match_keys'
      ? matchKeysRepeat(deps.sender, key)
      : (deps.sender.limits[PLATFORM_ID_KIND_OF[key.kind]]?.repeat ?? null);
  if (!repeat) {
    // the sender cannot carry this kind of id (or match by these keys): this row alone ends, the sender goes on
    await endOpenResult(tx, now, row.id, 'no_click_id');
    return { kind: 'not_supported' };
  }
  const number =
    facts.rule.valueMode === 'field' && facts.rule.valueFieldId
      ? await inquiryResultNumber(tx, facts.result.inquiryId, facts.rule.valueFieldId)
      : null;
  let message: AdResultMessage;
  try {
    // a hash-only message is checked with a stand-in hash here; T2 builds it again with the real hashes after the last look
    message = buildAdResultMessage(facts, number, key.kind === 'match_keys' ? STAND_IN_HASHES : {});
  } catch (e) {
    if (!isAdResultsError(e)) throw e;
    const reason = misfitReason(facts, number);
    if (reason) await endOpenResult(tx, now, row.id, reason);
    else
      await sql`
        update adresult.ad_result set next_attempt_at = ${new Date(now.getTime() + MISFIT_WAIT_MS)}
         where id = ${row.id} and state = 'waiting'`.execute(tx.db);
    return { kind: 'invalid_message' };
  }
  const turn = row.turn + 1;
  const value = adResultValue(facts, number);
  const firstValue =
    platform === 'google' && value
      ? sql`value_sent = coalesce(value_sent, ${value.value}),
            currency_sent = case when value_sent is null then ${value.currency} else currency_sent end,`
      : sql``;
  const made = await sql`
    update adresult.ad_result
       set ${firstValue} state = 'sending', turn = ${turn}, attempts = attempts + 1,
           lease_until = ${new Date(now.getTime() + AD_RESULT_LEASE_MS)},
           -- an old attempt time of a try the platform did not count (a 429, later) must not look like this turn's request
           last_attempt_at = case when first_attempt_at is null then null else last_attempt_at end
     where id = ${row.id} and state = 'waiting' and turn = ${row.turn}`.execute(tx.db);
  if (made.numAffectedRows !== 1n) return { kind: 'ended' };
  await tx.db
    .updateTable('adresult.setting')
    .set({ next_send_at: nextSendAt(now) })
    .where('platform', '=', platform)
    .execute();
  return {
    kind: 'request',
    turn: {
      kind: 'send',
      resultId: row.id,
      turn,
      platform,
      channel: row.channel,
      mode: facts.mode,
      connectionId: via.connectionId,
      repeat,
      attemptsBefore: row.attempts,
      firstAttemptAt: row.first_attempt_at,
      facts,
      message,
      value,
      fieldNumber: number,
    },
  };
}

/**
 * Requests in a row that got no answer since the last accepted one (derived, no column): rows waiting again after a try, tried
 * after the last accepted result. From 5 on the sender only probes (1 request a claim).
 */
export async function noAnswerStreak(tx: TenantTx, platform: AdPlatform): Promise<number> {
  const r = await sql<{ n: string }>`
    select count(*) as n from adresult.ad_result r
     where r.platform = ${platform} and r.state = 'waiting' and r.attempts > 0 and r.last_attempt_at is not null
       and r.last_attempt_at > coalesce((select s.last_accepted_at from adresult.setting s where s.platform = ${platform}),
                                        '-infinity'::timestamptz)`.execute(tx.db);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * When the sender should come back: the earliest due row of a channel that can send now, a lease that ends, never before the pace
 * allows. null: nothing to do (rows of a channel without a sender or a healthy connection wait for the wake of their reconnect).
 */
export async function nextAdResultTurnAt(
  tx: TenantTx,
  platform: AdPlatform,
  now: Date,
  sender: AdResultSender | undefined,
  pausedUntil: Date | null = null,
): Promise<Date | null> {
  const setting = await tx.db
    .selectFrom('adresult.setting')
    .select(['mode', 'slow_until', 'next_send_at'])
    .where('platform', '=', platform)
    .executeTakeFirst();
  const mode = (setting?.mode ?? 'off') as AdMode;
  const channels = [...(await usableChannels(tx, platform, mode, sender)).keys()];
  const open = mode === 'off' ? [...AD_CHANNELS] : channels;
  // M16-12a part 2b: while this process's daily pause holds, a waiting row is due at its end at the earliest (questions are not paused)
  const r = await sql<{ at: Date | null }>`
    select least(
      (select case when min(next_attempt_at) is null then null
                   else greatest(min(next_attempt_at), ${pausedUntil}::timestamptz) end from adresult.ad_result
        where platform = ${platform} and channel = any(${open}::text[]) and state = 'waiting'),
      (select min(next_attempt_at) from adresult.ad_result
        where platform = ${platform} and channel = any(${open}::text[]) and state = 'checking'),
      (select min(lease_until) from adresult.ad_result where platform = ${platform} and state = 'sending')) as at`.execute(
    tx.db,
  );
  const at = r.rows[0]?.at;
  if (!at) return null;
  const pace = Math.max(
    setting?.slow_until ? new Date(setting.slow_until).getTime() : 0,
    setting?.next_send_at ? new Date(setting.next_send_at).getTime() : 0,
  );
  return new Date(Math.max(new Date(at).getTime(), pace, now.getTime()));
}
