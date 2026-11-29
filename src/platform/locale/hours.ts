// Recurring hours are stored as local wall-clock rules and expanded for one date with the Location's IANA time
// zone (PADR-061). Booked times are UTC instants. Daylight saving is handled by the time zone rules, not here:
// a local time that does not exist (clock jumps forward) moves forward; one that happens twice (clock goes
// back) means the first time.
import type { BusinessHoursRange, Holiday } from './packs.ts';

export interface OpenInterval {
  start: Date;
  end: Date;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** How far the zone's local clock is ahead of UTC at this instant, in ms. */
function offsetAt(utcMs: number, timeZone: string): number {
  const p: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(
    p.year ?? 0,
    (p.month ?? 1) - 1,
    p.day ?? 1,
    p.hour ?? 0,
    p.minute ?? 0,
    p.second ?? 0,
  );
  return asUtc - utcMs;
}

/** The UTC instant of a local wall-clock time in a zone. */
export function zonedToUtc(
  y: number,
  month: number,
  d: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const guess = Date.UTC(y, month - 1, d, hour, minute);
  // The offsets in force a day before and a day after the wall-clock time bracket any single transition.
  const DAY = 86_400_000;
  const before = offsetAt(guess - DAY, timeZone);
  const after = offsetAt(guess + DAY, timeZone);
  const valid = [before, after]
    .map((offset) => guess - offset)
    .filter((t, i, all) => all.indexOf(t) === i)
    .filter((t) => offsetAt(t, timeZone) === guess - t);
  // Happens twice (clock goes back): both are valid, the first one wins. Does not exist (clock jumps forward):
  // none is valid, and the time before the jump is read with the old offset, which lands after the jump.
  return new Date(valid.length > 0 ? Math.min(...valid) : guess - before);
}

/** The local calendar date and the minutes after local midnight of an instant in a zone (PADR-061). */
export function localDateTime(
  utc: Date,
  timeZone: string,
): { year: number; month: number; day: number; minutes: number } {
  const p: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(utc)) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return {
    year: p.year ?? 0,
    month: p.month ?? 1,
    day: p.day ?? 1,
    minutes: (p.hour ?? 0) * 60 + (p.minute ?? 0),
  };
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseDate(date: string): [number, number, number] {
  const m = DATE_RE.exec(date);
  if (!m) throw new Error('date must be YYYY-MM-DD');
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isHoliday(date: string, holidays: Holiday[]): boolean {
  return holidays.some((h) => h.date === date || h.date === date.slice(5));
}

/** ISO weekday (1 = Monday ... 7 = Sunday) of a calendar date. */
export function isoWeekday(date: string): number {
  const [y, m, d] = parseDate(date);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7;
}

/** The open intervals (UTC instants) of one local calendar date. Empty on a holiday or a closed weekday. */
export function expandHours(
  date: string,
  hours: BusinessHoursRange[],
  holidays: Holiday[],
  timeZone: string,
): OpenInterval[] {
  if (isHoliday(date, holidays)) return [];
  const [y, m, d] = parseDate(date);
  const weekday = isoWeekday(date);
  return hours
    .filter((h) => h.day === weekday)
    .sort((a, b) => a.open.localeCompare(b.open))
    .map((h) => {
      const [oh = 0, om = 0] = h.open.split(':').map(Number);
      const [ch = 0, cm = 0] = h.close.split(':').map(Number);
      return {
        start: zonedToUtc(y, m, d, oh, om, timeZone),
        end: zonedToUtc(y, m, d, ch, cm, timeZone),
      };
    });
}

/**
 * Whether `at` falls inside the Location's business hours: its OWN time zone (never the server's), its weekly ranges,
 * and no holiday. The local date is taken in the Location's zone, so across a daylight-saving change the answer
 * follows the wall clock (09:00 local is open both before and after the change). Ranges are half open: the closing
 * minute itself is closed.
 */
export function isOpenAt(
  at: Date,
  hours: BusinessHoursRange[],
  holidays: Holiday[],
  timeZone: string,
): boolean {
  const l = localDateTime(at, timeZone);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const date = `${pad(l.year, 4)}-${pad(l.month)}-${pad(l.day)}`;
  return expandHours(date, hours, holidays, timeZone).some(
    (i) => at.getTime() >= i.start.getTime() && at.getTime() < i.end.getTime(),
  );
}
