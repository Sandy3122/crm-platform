// What a meter on the Usage and plan screen means (M11-05). Pure functions, no words and no DOM, so the mapping from
// numbers to a state is checked in plain node (usage-rules.test.ts). The thresholds are the server's own (80% and 95%
// warnings, then 100%; src/platform/limits WARN_AT): the screen reads the numbers and decides the state itself, so it
// never depends on a warning flag that has not been written yet.
import type { components } from '@/api/schema.gen';

type S = components['schemas'];
export type UsageLimit = S['UsageLimit'];

/**
 * ok: below 80%. at80 and at95: the two early warnings. over: at or past the limit, the 7 days of grace are running.
 * grace_ended: over, and the grace is used up, so work that is not a booking message is paused until the month turns.
 */
export type MeterState = 'ok' | 'at80' | 'at95' | 'over' | 'grace_ended';

const WARN = 0.8;
const HIGH = 0.95;

export interface MeterInput {
  used: number;
  /** the effective limit (the plan's value, or the override) */
  limit: number;
  /** ISO instant the grace ends, null or missing when it has not started */
  graceEndsAt?: string | null;
  /** the clock, in milliseconds */
  now: number;
  /** a cap that is exactly full is a warning, not an overrun: only more than the limit is over */
  kind?: UsageLimit['kind'];
}

/** A limit of 0 is "none included": any use is over it, no use is fine. */
export function meterState({ used, limit, graceEndsAt, now, kind }: MeterInput): MeterState {
  const reached = kind === 'cap' ? used > limit : limit > 0 ? used >= limit : used > 0;
  if (reached) {
    const end = graceEndsAt ? Date.parse(graceEndsAt) : Number.NaN;
    return Number.isFinite(end) && end <= now ? 'grace_ended' : 'over';
  }
  if (limit <= 0) return 'ok';
  const share = used / limit;
  if (share >= HIGH) return 'at95';
  if (share >= WARN) return 'at80';
  return 'ok';
}

/** A whole percent, rounded down so 99.9% never reads as 100%. Null when there is no limit to compare with. */
export function percentUsed(used: number, limit: number): number | null {
  if (!(limit > 0)) return null;
  return Math.floor((used * 100) / limit);
}

/**
 * The native <meter> bounds for a limit. The bar never runs past the end (`value`), the percentage in words does.
 * `low` and `high` sit half a unit below the thresholds, because counts are whole numbers: a count exactly on 80% is
 * already in the warning band, the same way `meterState` treats it. Only a limit that is reached is in the last band
 * (red). A cap that is exactly full stays in the warning band and one that is over gets a full bar in the last band.
 */
export function meterBounds(
  used: number,
  limit: number,
  cap = false,
): { min: 0; max: number; low: number; high: number; value: number } {
  const edge = Math.max(limit, 1);
  const max = cap ? Math.max(edge, used) : edge;
  return {
    min: 0,
    max,
    low: Math.ceil(edge * WARN) - 0.5,
    high: cap ? edge : edge - 0.5,
    value: Math.min(Math.max(used, 0), max),
  };
}

/** The first day of the month after `period` (a YYYY-MM-DD date): when an allowance starts again. */
export function nextPeriod(period: string): string {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(period);
  if (!m) return period;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const next = month === 12 ? { y: year + 1, m: 1 } : { y: year, m: month + 1 };
  return `${String(next.y).padStart(4, '0')}-${String(next.m).padStart(2, '0')}-01`;
}

/** An allowance is counted per month; a cap is a count of things that exist. Rates are not shown on this screen. */
export function splitLimits(limits: readonly UsageLimit[]): { allowances: UsageLimit[]; caps: UsageLimit[] } {
  return {
    allowances: limits.filter((l) => l.kind === 'allowance'),
    caps: limits.filter((l) => l.kind === 'cap'),
  };
}

/** What the meter is measured against for one limit: its count and the effective limit. Null when nothing is counted. */
export function usedOf(limit: UsageLimit): number | null {
  if (limit.kind === 'allowance') return limit.used ?? 0;
  if (limit.kind === 'cap') return limit.current ?? null;
  return null;
}

export const isTrouble = (state: MeterState): boolean => state === 'over' || state === 'grace_ended';

/** How many of the limits are over (so the page can say so once, at the top). */
export function countOver(limits: readonly UsageLimit[], now: number): number {
  let n = 0;
  for (const l of limits) {
    const used = usedOf(l);
    if (used === null) continue;
    if (isTrouble(meterState({ used, limit: l.effective, graceEndsAt: l.grace_ends_at, now, kind: l.kind })))
      n += 1;
  }
  return n;
}
