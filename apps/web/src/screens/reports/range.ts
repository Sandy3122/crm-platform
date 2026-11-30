// The month range of the Reports screen: pure (no DOM, no i18n, relative imports only) so it runs in plain node.
// Months are UTC calendar months written as the API wants them: the first day, `YYYY-MM-01`. A range read from the
// address is untrusted input: anything that is not a valid range (garbage, reversed, over 36 months, not the first
// of a month) is dropped and the default is used, so it never reaches the API.

/** the most months one request may cover (the API's limit) */
export const MAX_MONTHS = 36;
/** how many months the default range covers, the current month included */
export const DEFAULT_MONTHS = 6;

export interface MonthRange {
  from: string;
  to: string;
}

export type RangeProblem = 'invalid' | 'order' | 'too_long';

const FIRST_OF_MONTH = /^(\d{4})-(0[1-9]|1[0-2])-01$/;
const MONTH_INPUT = /^(\d{4})-(0[1-9]|1[0-2])$/;

const pad = (n: number): string => String(n).padStart(2, '0');

/** a month as a count of months since year 0, so ranges are plain arithmetic */
function index(month: string): number | null {
  const m = FIRST_OF_MONTH.exec(month);
  if (!m) return null;
  const year = Number(m[1]);
  if (year < 2000) return null;
  return year * 12 + Number(m[2]) - 1;
}

function fromIndex(i: number): string {
  return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}-01`;
}

/** The first day of the month that holds `now`, in UTC. */
export function monthOf(now: Date): string {
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-01`;
}

/** Last 6 months, ending with the current one. */
export function defaultRange(now: Date): MonthRange {
  const to = index(monthOf(now)) ?? 0;
  return { from: fromIndex(to - (DEFAULT_MONTHS - 1)), to: fromIndex(to) };
}

/** Months from `from` to `to`, both included (below 1 when `to` is before `from`); null when either is not a first-of-month date. */
export function monthCount(from: string, to: string): number | null {
  const a = index(from);
  const b = index(to);
  return a === null || b === null ? null : b - a + 1;
}

export function checkRange(from: string, to: string): RangeProblem | null {
  const n = monthCount(from, to);
  if (n === null) return 'invalid';
  if (n < 1) return 'order';
  if (n > MAX_MONTHS) return 'too_long';
  return null;
}

/** The range in the address (`from` and `to`), or the default when it is missing or not valid. */
export function rangeFromParams(params: { get(name: string): string | null }, now: Date): MonthRange {
  const from = params.get('from');
  const to = params.get('to');
  if (from && to && checkRange(from, to) === null) return { from, to };
  return defaultRange(now);
}

/** `2030-03-01` as the value of a month input (`2030-03`). */
export function toMonthInput(month: string): string {
  return FIRST_OF_MONTH.test(month) ? month.slice(0, 7) : '';
}

/** The value of a month input (`2030-03`) as the API's first-of-month date, or null when it is not a month. */
export function fromMonthInput(value: string): string | null {
  const m = MONTH_INPUT.exec(value.trim());
  return m ? `${m[1]}-${m[2]}-01` : null;
}

/**
 * What the address holds after a change: `from` and `to` (a valid range) and `month` (a first-of-month date), and
 * nothing else. Any other key that was in the address is dropped, so nothing can ride along in it.
 */
export function addressParams(
  prev: { get(name: string): string | null },
  change: { from?: string; to?: string; month?: string },
): Record<string, string> {
  const out: Record<string, string> = {};
  const from = change.from ?? prev.get('from');
  const to = change.to ?? prev.get('to');
  if (from && to && checkRange(from, to) === null) {
    out.from = from;
    out.to = to;
  }
  const month = change.month ?? prev.get('month');
  if (month && index(month) !== null) out.month = month;
  return out;
}

/** The month before the one that holds `now`: the last month that is over (the referral report's default). */
export function lastFinishedMonth(now: Date): string {
  return fromIndex((index(monthOf(now)) ?? 0) - 1);
}

/** A month is finished when it is before the month that holds `now`. Only a finished month can be closed. */
export function isFinishedMonth(month: string, now: Date): boolean {
  const m = index(month);
  const current = index(monthOf(now));
  return m !== null && current !== null && m < current;
}

/**
 * The month in the address (`month`), or the last finished month when it is missing, not a first-of-month date or
 * after the current month. The current month may be looked at (it is open and cannot be closed).
 */
export function referralMonthFromParams(params: { get(name: string): string | null }, now: Date): string {
  const value = params.get('month');
  const m = value ? index(value) : null;
  const current = index(monthOf(now));
  if (value && m !== null && current !== null && m <= current) return value;
  return lastFinishedMonth(now);
}

/** The month a cell holds, as `{ year, month }` for a label (month 1 to 12); null when it is not a month. */
export function monthParts(period: string): { year: number; month: number } | null {
  const m = FIRST_OF_MONTH.exec(period);
  return m ? { year: Number(m[1]), month: Number(m[2]) } : null;
}
