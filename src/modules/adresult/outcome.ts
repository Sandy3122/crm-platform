// M16-12a part 2 (plan 5.4; the table of the outline, section 2): what an answer means (T3 of sender.ts). One short transaction:
// the platform's setting row is locked first (the one lock order), then the connection's health, then the row.
//  * The row is written only while it is still `sending` (a question: `checking`) with the turn this request got. An erasure, a
//    Disconnect or a restore in between ends the row first: the answer then writes nothing to it. The pace and the connection's
//    health are written all the same: they are true of the platform.
//  * `first_attempt_at` becomes the time the request left (`last_attempt_at`, written just before it) for every answer after which
//    the platform may hold the event: accepted, taken, refused, blocked, no answer and a busy that may have been taken. Not for
//    `later`, a busy that was certainly not taken, or expired access: the platform did not count it, the attempt is given back, and
//    the row can still open again for a real result later (results.ts `putAdResult` opens only rows without a first attempt).
//  * `refused` only when no earlier request of this row may have reached the platform; otherwise the refusal does not prove the
//    platform did not count the row: `unknown` / `platform_refused`, with the code.
//  * M16-12a part 2b: `daily_limit` (the platform certainly did not count it): the attempt is given back, `first_attempt_at` is not
//    written, the row is due at the next midnight in Los Angeles. Scope `app` (our app's limit, Google's per Cloud project): this
//    process pauses sending to the platform until then (`Recorded.paused` once per platform and day: the sender's operations
//    alert). Scope `account` (this business's account only): only this business's `slow_until` moves to that midnight (greatest).
//  * Every writer of `slow_until` keeps the later time (`greatest`): an answer of the platform never shortens an operations stop (a
//    marker of 100 or 200 years, tools/ops/ad-results-stop.ts). The same holds for any later "try again" that clears the pace: it may
//    clear only a time less than 50 years ahead, never a marker.
//  * A request without an answer follows the repeat rule (`afterNoAnswer`, counted from the first attempt): Google again with the
//    same id; Meta again until 47 hours; a WhatsApp ad lead never (`unknown` / `no_answer` at once).
import {
  type AdResultAnswer,
  busySlowdown,
  CHECK_AFTER_MS,
  CHECK_END_MS,
  CHECK_SPREAD,
  type DailyPause,
  nextCheckAt,
  nextPacificMidnight,
  SEND_GAP_MS,
  safeRefusalCode,
} from '../../platform/adresults/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { setAdConnectionHealth, turnAdConnection } from './connections.ts';
import { queueAdResultConnectionNotice } from './notice.ts';
import { type AdResultSetting, lockAdResultSettingRow } from './settings.ts';
import { type AdResultTurn, noAnswerAgainAt } from './turn.ts';

export interface OutcomeCtx {
  now: Date;
  clock: Clock;
  registry: WorkRegistry;
  correlationId: string;
  random?: (() => number) | undefined;
  /** M16-12a part 2b: this process's daily pause, set by a `daily_limit` answer */
  pause?: DailyPause | undefined;
}

export interface Recorded {
  /** whether the row was written (false: fenced; another change ended the row first) */
  recorded: boolean;
  /** the notices queued with it */
  told: ('ad_results_access_expired' | 'ad_results_blocked')[];
  /** M16-12a part 2b: this answer started the process's daily pause of the platform (`daily_limit`, scope `app`; once per day) */
  paused?: true;
}

const FIRST = sql`first_attempt_at = coalesce(first_attempt_at, last_attempt_at)`;
/** given back: the platform answered and did not count this request */
const GIVE_BACK = sql`attempts = greatest(attempts - 1, 0)`;

/** How many questions about a taken result were due by `now` (the times of pace.ts, at their earliest). */
export function questionsAsked(takenAt: Date, now: Date): number {
  const passed = now.getTime() - takenAt.getTime();
  return CHECK_AFTER_MS.filter((ms) => ms * (1 - CHECK_SPREAD) <= passed).length;
}

/** The slow-down before this busy answer, worked out from the pace columns (no column of its own; `next_send_at` = sent + 3 s). */
function lastSlowMs(slowUntil: Date | null, nextSendAt: Date | null): number | null {
  if (!slowUntil || !nextSendAt) return null;
  const sentAt = nextSendAt.getTime() - SEND_GAP_MS;
  return slowUntil.getTime() > sentAt ? slowUntil.getTime() - sentAt : null;
}

/** T3: records one answer. See the top of this file. */
export async function recordAdResultAnswer(
  tx: TenantTx,
  c: OutcomeCtx,
  turn: AdResultTurn,
  answer: AdResultAnswer,
): Promise<Recorded> {
  const { now } = c;
  const random = c.random ?? Math.random;
  const setting = await lockAdResultSettingRow(tx, now, turn.platform);
  // Is this answer about what sends now? The connection of the turn is still the active one (no swap, Disconnect or restore during
  // the call) and the platform is still in the mode of the turn (no test -> live during the call). Only then does the answer touch
  // the connection's health, the platform's pace, the administrators and the other rows; otherwise it is recorded on its own row
  // only (fenced as always). The pace is one per business and platform (the platforms limit per business and app, not per
  // account), so an old connection's busy never slows the new one.
  const current = setting.mode === turn.mode && (await turnAdConnection(tx, turn.connectionId)) !== undefined;
  const told: Recorded['told'] = [];
  const health = async (h: 'ok' | 'access_expired' | 'blocked', code: string | null = null) =>
    current && (await setAdConnectionHealth(tx, now, turn.connectionId, h, code));
  const tell = async (code: 'ad_results_access_expired' | 'ad_results_blocked') => {
    if (
      await queueAdResultConnectionNotice(tx, c.registry, c.clock, {
        code,
        connectionId: turn.connectionId,
        correlationId: c.correlationId,
      })
    )
      told.push(code);
  };
  const slowDown = async (retryAt: Date | null): Promise<Date> => {
    if (!current) return new Date(Math.max(retryAt?.getTime() ?? 0, now.getTime()));
    const s = busySlowdown({ now, retryAt, lastSlowMs: lastSlowMs(setting.slowUntil, setting.nextSendAt) });
    // never shorter than what is set (an operations stop is a far-future marker)
    await sql`
      update adresult.setting set slow_until = greatest(slow_until, ${s.slowUntil}::timestamptz)
       where platform = ${turn.platform}`.execute(tx.db);
    return s.slowUntil;
  };
  // the platform side first (true whatever happened to the row)
  let blocked = false;
  let paused = false;
  switch (answer.kind) {
    case 'accepted':
      if (turn.mode === 'live' && current)
        await tx.db
          .updateTable('adresult.setting')
          .set({ last_accepted_at: now })
          .where('platform', '=', turn.platform)
          .execute();
      await health('ok');
      break;
    case 'access_expired':
      if (await health('access_expired', answer.code ?? null)) await tell('ad_results_access_expired');
      break;
    case 'blocked':
      blocked = await health('blocked');
      if (blocked) await tell('ad_results_blocked');
      break;
    case 'daily_limit': {
      if (turn.kind !== 'send') break; // a question is asked again at its time
      const midnight = nextPacificMidnight(now);
      // app: the quota of our whole app (Google: per Cloud project): every business of this process waits until midnight in LA
      if (answer.scope === 'app') paused = c.pause?.set(turn.platform, midnight) === true;
      // account: this business's own limit; only its pace waits (never shorter than what is set: an operations stop is a marker)
      else if (current)
        await sql`
          update adresult.setting set slow_until = greatest(slow_until, ${midnight}::timestamptz)
           where platform = ${turn.platform}`.execute(tx.db);
      break;
    }
    default:
      break;
  }
  const n =
    turn.kind === 'send'
      ? await recordSend(tx, c, turn, answer, slowDown, random, current)
      : await recordCheck(tx, c, turn, answer, slowDown, random, setting);
  // only a block of the connection that sends now ends the other open rows (never those meant for its successor)
  if (blocked) await endChannelBlocked(tx, now, turn);
  return paused ? { recorded: n, told, paused: true } : { recorded: n, told };
}

type SlowDown = (retryAt: Date | null) => Promise<Date>;

async function recordSend(
  tx: TenantTx,
  c: OutcomeCtx,
  turn: AdResultTurn,
  answer: AdResultAnswer,
  slowDown: SlowDown,
  random: () => number,
  current: boolean,
): Promise<boolean> {
  const { now } = c;
  const fence = sql`id = ${turn.resultId} and state = 'sending' and turn = ${turn.turn}`;
  const value = turn.value ?? null;
  const sent = sql`value_sent = ${value?.value ?? null}, currency_sent = ${value?.currency ?? null}`;
  const ended = sql`finished_at = ${now}, lease_until = null, next_attempt_at = null`;
  const run = async (set: ReturnType<typeof sql>) =>
    (await sql`update adresult.ad_result set ${set} where ${fence}`.execute(tx.db)).numAffectedRows === 1n;
  const noAnswer = async (): Promise<boolean> => {
    const first = turn.firstAttemptAt ?? (await lastAttemptOf(tx, turn)) ?? now;
    const at = noAnswerAgainAt({
      repeat: turn.repeat,
      firstAttemptAt: first,
      now,
      attempt: turn.attemptsBefore + 1,
      random,
    });
    if (at) return run(sql`state = 'waiting', lease_until = null, ${FIRST}, next_attempt_at = ${at}`);
    return run(sql`state = 'unknown', reason = 'no_answer', ${ended}, ${FIRST}`);
  };
  switch (answer.kind) {
    case 'accepted':
      return run(
        sql`state = ${turn.mode === 'test' ? 'tested' : 'accepted'}, reason = null, ${ended}, ${sent}, ${FIRST}`,
      );
    case 'taken': {
      // Google answers the question only for the account that sent (as at the swap itself)
      if (!current && (await accountSwapped(tx, turn)))
        return run(sql`state = 'unknown', reason = 'no_answer', ${ended}, ${sent}, ${FIRST}`);
      const next = nextCheckAt({ takenAt: now, asked: 0 }, random) ?? now;
      return run(
        sql`state = 'checking', request_id = ${answer.requestId}, lease_until = null, next_attempt_at = ${next},
            ${sent}, ${FIRST}`,
      );
    }
    case 'refused': {
      const state = turn.attemptsBefore > 0 ? 'unknown' : 'refused';
      return run(
        sql`state = ${state}, reason = 'platform_refused', provider_code = ${safeRefusalCode(answer.code)}, ${ended}, ${FIRST}`,
      );
    }
    case 'later':
      return run(
        sql`state = 'waiting', lease_until = null, ${GIVE_BACK},
            next_attempt_at = ${new Date(Math.max(answer.retryAt.getTime(), now.getTime()))}`,
      );
    case 'access_expired':
      // waits for the reconnect; its due time stays as it was
      return run(sql`state = 'waiting', lease_until = null, ${GIVE_BACK}`);
    case 'blocked': {
      // an old connection (swapped or another mode during the call) was blocked: the platform did not take this request, the row
      // goes back like expired access and the connection that sends now sends it
      if (!current) return run(sql`state = 'waiting', lease_until = null, ${GIVE_BACK}`);
      const state = turn.attemptsBefore > 0 ? 'unknown' : 'not_sent';
      return run(sql`state = ${state}, reason = 'platform_blocked', ${ended}, ${FIRST}`);
    }
    case 'daily_limit':
      // certainly not counted: the attempt is given back and the row waits for the platform's new day
      return run(
        sql`state = 'waiting', lease_until = null, ${GIVE_BACK},
            last_attempt_at = case when first_attempt_at is null then null else last_attempt_at end,
            next_attempt_at = ${nextPacificMidnight(now)}`,
      );
    case 'busy': {
      const until = await slowDown(answer.retryAt);
      if (answer.taken === 'maybe') return noAnswer();
      return run(sql`state = 'waiting', lease_until = null, ${GIVE_BACK}, next_attempt_at = ${until}`);
    }
    case 'no_answer':
    case 'not_known': // an answer to a question only; from a send it is treated as no answer
      return noAnswer();
  }
}

async function recordCheck(
  tx: TenantTx,
  c: OutcomeCtx,
  turn: AdResultTurn,
  answer: AdResultAnswer,
  slowDown: SlowDown,
  random: () => number,
  setting: AdResultSetting,
): Promise<boolean> {
  const { now } = c;
  const fence = sql`id = ${turn.resultId} and state = 'checking' and turn = ${turn.turn}`;
  const ended = sql`finished_at = ${now}, lease_until = null, next_attempt_at = null`;
  const run = async (set: ReturnType<typeof sql>) =>
    (await sql`update adresult.ad_result set ${set} where ${fence}`.execute(tx.db)).numAffectedRows === 1n;
  const askAgain = async (): Promise<boolean> => {
    const takenAt = turn.takenAt ?? now;
    const next = nextCheckAt({ takenAt, asked: questionsAsked(takenAt, now) }, random);
    if (next === null) return run(sql`state = 'unknown', reason = 'no_answer', ${ended}`);
    return run(sql`next_attempt_at = ${new Date(Math.max(next.getTime(), now.getTime()))}`);
  };
  // M16-14b: the 24 hours of questions are over: an answer that would ask again (busy, access gone) ends the row, so no row stays
  // `checking` for ever
  const windowOver = now.getTime() - (turn.takenAt ?? now).getTime() >= CHECK_END_MS;
  if (windowOver && (answer.kind === 'busy' || answer.kind === 'access_expired'))
    return run(sql`state = 'unknown', reason = 'no_answer', ${ended}`);
  switch (answer.kind) {
    case 'accepted':
      return run(sql`state = ${sentAsTest(turn, setting) ? 'tested' : 'accepted'}, reason = null, ${ended}`);
    case 'taken':
    case 'no_answer':
    case 'daily_limit': // the questions are not paused by the daily limit: asked again at their time
      return askAgain();
    case 'later':
      // the platform did not keep it: sent again at its time, with the same event id
      return run(
        sql`state = 'waiting', next_attempt_at = ${new Date(Math.max(answer.retryAt.getTime(), now.getTime()))}`,
      );
    case 'refused': {
      // `refused` only when the taken request was the row's only try; an earlier try without an answer may have been counted
      const state = turn.attemptsBefore > 1 ? 'unknown' : 'refused';
      return run(
        sql`state = ${state}, reason = 'platform_refused', provider_code = ${safeRefusalCode(answer.code)}, ${ended}`,
      );
    }
    case 'access_expired':
      // the question waits for the reconnect, at the time it was due
      return run(sql`next_attempt_at = ${turn.dueAt ?? now}`);
    case 'blocked':
      return run(sql`state = 'unknown', reason = 'platform_blocked', ${ended}`);
    case 'not_known':
      // M16-14b: the platform cannot say what became of it (an earlier send may count): never accepted, never refused
      return run(sql`state = 'unknown', reason = 'no_answer', ${ended}`);
    case 'busy': {
      const until = await slowDown(answer.retryAt);
      return run(sql`next_attempt_at = ${until}`);
    }
  }
}

/**
 * The mode the checked request was SENT in: the business may have switched between live and test since. A request older than
 * the mode that holds now was sent in the other one.
 */
function sentAsTest(turn: AdResultTurn, s: AdResultSetting): boolean {
  const since = turn.mode === 'test' ? s.testSince : s.liveSince;
  const inThisMode = since === null || (turn.takenAt ?? since) >= since;
  return turn.mode === 'test' ? inThisMode : !inThisMode;
}

/** A Google request that left through another account than the one that asks now (a swap during the call). */
async function accountSwapped(tx: TenantTx, turn: AdResultTurn): Promise<boolean> {
  if (turn.platform !== 'google') return false;
  const r = await sql<{ swapped: boolean }>`
    select not exists (
             select 1 from adresult.connection o
               join adresult.connection a
                 on a.platform = o.platform and a.purpose = o.purpose and a.status = 'active'
                and a.account_id = o.account_id and a.login_account_id is not distinct from o.login_account_id
              where o.id = ${turn.connectionId}) as swapped`.execute(tx.db);
  return r.rows[0]?.swapped === true;
}

/** When this turn's request left (T2 wrote it). */
async function lastAttemptOf(tx: TenantTx, turn: AdResultTurn): Promise<Date | null> {
  const r = await sql<{ at: Date | null }>`
    select last_attempt_at as at from adresult.ad_result where id = ${turn.resultId}`.execute(tx.db);
  const at = r.rows[0]?.at;
  return at ? new Date(at) : null;
}

/** A blocked platform: the other waiting rows of that platform and channel end the same way (tried before: `unknown`). */
async function endChannelBlocked(tx: TenantTx, now: Date, turn: AdResultTurn): Promise<number> {
  // SKIP LOCKED: the sender never waits for a row while it holds the setting row (the one lock order); a row another transaction
  // holds now stays open and waits, since its channel cannot send until a reconnect
  const r = await sql`
    update adresult.ad_result
       set state = case when state = 'checking' or attempts > 0 then 'unknown' else 'not_sent' end,
           reason = 'platform_blocked', finished_at = ${now}, lease_until = null, next_attempt_at = null
     where id in (select id from adresult.ad_result
                   where platform = ${turn.platform} and channel = ${turn.channel} and state in ('waiting', 'checking')
                   order by id
                   for update skip locked)`.execute(tx.db);
  return Number(r.numAffectedRows ?? 0n);
}
