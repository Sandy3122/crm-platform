// The pace of sending ad results (M16-12a; plan sections 5.4 and 5.5): how long to wait after no answer, how to slow
// down when the platform is busy, when a send without an answer may be repeated, and the per-business limits.
// Pure functions of the times they are given: the sender passes the platform clock's `now` (PADR-051).
//
// The per-process limit of 240 a minute per platform is `ProcessRate`: in memory, one per worker process (M16-12a part 2).

import type { AdPlatform, RepeatRule, SenderLimits } from './types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Per business and platform: at most 20 requests a minute, so one business cannot use up the shared quota. */
export const PER_BUSINESS_PER_MINUTE = 20;
/** Per business and platform: at most 10 requests in one run of the sender. */
export const MAX_SENDS_PER_RUN = 10;
/** Per worker process and platform, below Google's 300 a minute. */
export const PER_PROCESS_PER_MINUTE = 240;
/** At most this many rules per business and platform, against runaway creation. */
export const MAX_RULES_PER_PLATFORM = 200;
/** After this many `no_answer` in a row, only one probe at a time. */
export const PROBE_AFTER_NO_ANSWERS = 5;
/** A `within` repeat stops this long before the platform's window ends (Meta: 48 hours, so 47). */
export const REPEAT_MARGIN_MS = HOUR;

/** Waits after no answer: 1 min, 5 min, 30 min, 2 h, 5 h, 10 h, then every 12 h. */
export const NO_ANSWER_WAITS_MS: readonly number[] = [
  MINUTE,
  5 * MINUTE,
  30 * MINUTE,
  2 * HOUR,
  5 * HOUR,
  10 * HOUR,
];
export const NO_ANSWER_LAST_WAIT_MS = 12 * HOUR;
/** Each wait is moved up to this share earlier or later, so many rows do not come back at the same second. */
export const WAIT_SPREAD = 0.2;

/** Busy without Retry-After: 1 minute, doubling, at most 1 hour. */
export const BUSY_FIRST_MS = MINUTE;
export const BUSY_MAX_MS = HOUR;

/** The gap between two requests of one business and platform (20 a minute: 3 s). */
export const SEND_GAP_MS = Math.ceil(MINUTE / PER_BUSINESS_PER_MINUTE);

/** The earliest moment of the next request of this business and platform after one at `sentAt`. */
export function nextSendAt(sentAt: Date, perMinute: number = PER_BUSINESS_PER_MINUTE): Date {
  return new Date(sentAt.getTime() + Math.ceil(MINUTE / perMinute));
}

/**
 * The wait after the `attempt`-th try had no answer (attempt 1 is the first try). `random` gives a number in [0, 1);
 * tests pass a fixed one.
 */
export function noAnswerWaitMs(attempt: number, random: () => number = Math.random): number {
  const i = Math.max(1, Math.floor(attempt)) - 1;
  const base = NO_ANSWER_WAITS_MS[i] ?? NO_ANSWER_LAST_WAIT_MS;
  const r = Math.min(Math.max(random(), 0), 1);
  return Math.round(base * (1 - WAIT_SPREAD + 2 * WAIT_SPREAD * r));
}

/**
 * How long to slow down after `busy`. Retry-After wins when the platform gave a time in the future; otherwise 1 minute
 * after the first busy and twice the last slow-down after that, at most 1 hour.
 */
export function busySlowdown(o: { now: Date; retryAt: Date | null; lastSlowMs: number | null }): {
  readonly slowUntil: Date;
  readonly slowMs: number;
} {
  const now = o.now.getTime();
  if (o.retryAt && o.retryAt.getTime() > now) {
    const slowMs = o.retryAt.getTime() - now;
    return { slowUntil: new Date(now + slowMs), slowMs };
  }
  const slowMs =
    o.lastSlowMs === null ? BUSY_FIRST_MS : Math.min(Math.max(o.lastSlowMs, BUSY_FIRST_MS) * 2, BUSY_MAX_MS);
  return { slowUntil: new Date(now + slowMs), slowMs };
}

/**
 * After no answer: may the same event be sent again, or does the row end `unknown` (reason `no_answer`)?
 * - `always`: again (the age check before each send ends it when it is too old);
 * - `within`: again only while less than the window minus one hour passed since the first try (Meta: 47 hours);
 * - `never`: `unknown` at once, never a second request.
 */
export function afterNoAnswer(o: {
  repeat: RepeatRule;
  firstAttemptAt: Date;
  now: Date;
}): 'again' | 'unknown' {
  switch (o.repeat.kind) {
    case 'always':
      return 'again';
    case 'within':
      return o.now.getTime() - o.firstAttemptAt.getTime() < o.repeat.ms - REPEAT_MARGIN_MS
        ? 'again'
        : 'unknown';
    case 'never':
      return 'unknown';
  }
}

/** Is the event (or the click it came from) too old for the platform at `now`? */
export function isTooOld(o: {
  limits: SenderLimits;
  eventTime: Date;
  clickTime?: Date | null;
  now: Date;
}): boolean {
  const now = o.now.getTime();
  if (now - o.eventTime.getTime() > o.limits.eventMaxAgeMs) return true;
  if (o.limits.clickMaxAgeMs !== null && o.clickTime && now - o.clickTime.getTime() > o.limits.clickMaxAgeMs)
    return true;
  return false;
}

/**
 * When to ask for the result of a `taken` answer (Google, M16-14b; plan 12b-14 section 7): 30 minutes after the
 * answer, then 1, 2, 4, 8, 16 and 24 hours after it. At most 7 questions; each moved up to 10 % earlier or later, never
 * past 24 hours.
 */
export const CHECK_AFTER_MS: readonly number[] = [
  30 * MINUTE,
  HOUR,
  2 * HOUR,
  4 * HOUR,
  8 * HOUR,
  16 * HOUR,
  24 * HOUR,
];
export const CHECK_MAX_QUESTIONS = CHECK_AFTER_MS.length;
/** After the last question still answered `taken`, the row ends `unknown` with the reason `no_answer`. */
export const CHECK_END_MS = 24 * HOUR;
export const CHECK_SPREAD = 0.1;

/**
 * The moment of the next question after `asked` questions so far (0 before the first). null: no question is left,
 * the row ends `unknown` (`no_answer`). `random` gives a number in [0, 1); tests pass a fixed one.
 */
export function nextCheckAt(
  o: { takenAt: Date; asked: number },
  random: () => number = Math.random,
): Date | null {
  const i = Math.max(0, Math.floor(o.asked));
  const base = CHECK_AFTER_MS[i];
  if (base === undefined) return null;
  const r = Math.min(Math.max(random(), 0), 1);
  const ms = Math.min(Math.round(base * (1 - CHECK_SPREAD + 2 * CHECK_SPREAD * r)), CHECK_END_MS);
  return new Date(o.takenAt.getTime() + ms);
}

/**
 * The requests of this worker process to each platform in the last minute (plan 5.5: 240 a minute, below Google's 300). In memory:
 * several worker copies together can pass it; then the platform answers `busy` and the sender slows down, nothing is lost. A
 * shared counter comes only when that is measured. Times come from the caller (the platform clock).
 */
export class ProcessRate {
  readonly #perMinute: number;
  readonly #sent = new Map<AdPlatform, number[]>();

  constructor(perMinute: number = PER_PROCESS_PER_MINUTE) {
    this.#perMinute = Math.max(1, Math.floor(perMinute));
  }

  #recent(platform: AdPlatform, now: Date): number[] {
    const from = now.getTime() - MINUTE;
    const list = (this.#sent.get(platform) ?? []).filter((t) => t > from);
    this.#sent.set(platform, list);
    return list;
  }

  /** Counts one request at `now` when there is room; false: the minute is full (see `freeAt`). */
  take(platform: AdPlatform, now: Date): boolean {
    const list = this.#recent(platform, now);
    if (list.length >= this.#perMinute) return false;
    list.push(now.getTime());
    return true;
  }

  /** The first moment a request fits again (now when there is room). */
  freeAt(platform: AdPlatform, now: Date): Date {
    const list = this.#recent(platform, now);
    if (list.length < this.#perMinute) return now;
    return new Date((list[list.length - this.#perMinute] as number) + MINUTE + 1);
  }

  /** Gives back a request counted by `take` that did not leave (the last one of the platform). */
  giveBack(platform: AdPlatform): void {
    this.#sent.get(platform)?.pop();
  }
}

/**
 * What the engine asks before a request (M16-14b part 2): `ProcessRate`, or `GoogleShareRate` (google-share.ts), which also keeps a
 * fair share of Google's pace per business. `tenantId` is the business of the turn; a rate without shares ignores it.
 */
export interface AdSendRate {
  take(platform: AdPlatform, now: Date, tenantId?: string): boolean;
  freeAt(platform: AdPlatform, now: Date, tenantId?: string): Date;
  giveBack(platform: AdPlatform, tenantId?: string): void;
}

// ---- M16-12a part 2b: the daily limit of a platform (Google's quota of conversions a day) ------------------------------------

const PACIFIC = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** The wall clock in Los Angeles at `t`, read as if it were UTC (so the difference to `t` is the offset there). */
function pacificWall(t: number): { y: number; m: number; d: number; asUtc: number } {
  const p = Object.fromEntries(PACIFIC.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const y = Number(p.year);
  const m = Number(p.month);
  const d = Number(p.day);
  return { y, m, d, asUtc: Date.UTC(y, m - 1, d, Number(p.hour), Number(p.minute), Number(p.second)) };
}

/**
 * The next midnight in Los Angeles after `now` (strictly later: at midnight itself, the one a day later). From the time zone
 * database through Intl, never a fixed offset, so both clock changes of a year come out right (a day of 23 or 25 hours). The caller
 * passes the platform clock's `now`.
 */
export function nextPacificMidnight(now: Date): Date {
  const t = Math.floor(now.getTime() / 1000) * 1000;
  const today = pacificWall(t);
  // midnight of the next day there, as a wall time, then moved by the offset in force at that moment (read twice: the offset can
  // differ between the guess and the answer on the day of a change)
  const wall = Date.UTC(today.y, today.m - 1, today.d + 1, 0, 0, 0);
  let at = wall - (pacificWall(wall).asUtc - wall);
  at = wall - (pacificWall(at).asUtc - at);
  return new Date(at);
}

/**
 * The daily limit of each platform for THIS process (one per sender kind): after a `daily_limit` answer nothing more is sent to that
 * platform, for any business, until the time set here. In memory: another process learns it from its own first answer (at most one
 * wasted request each). It holds sending only; questions about results the platform already took go on.
 */
export class DailyPause {
  readonly #until = new Map<AdPlatform, number>();

  /**
   * Pauses a platform until `until`; a later time already set is kept. Answers whether this moved the pause on (true once per
   * platform and Pacific day in this process: the caller raises its one operations alert then).
   */
  set(platform: AdPlatform, until: Date): boolean {
    const before = this.#until.get(platform) ?? 0;
    if (until.getTime() <= before) return false;
    this.#until.set(platform, until.getTime());
    return true;
  }

  /** When the pause of this platform ends, or null when it is not paused at `now`. */
  until(platform: AdPlatform, now: Date): Date | null {
    const at = this.#until.get(platform);
    return at !== undefined && at > now.getTime() ? new Date(at) : null;
  }
}
