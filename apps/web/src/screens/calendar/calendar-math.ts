// The pure part of the Calendar (M2-10): local days in a Location's time zone, where a booking sits on the time
// axis, which lane it takes when bookings overlap, which hours the axis shows, and a stable colour index per
// service. No DOM, no i18n, relative imports only, the zone and the clock always passed in, so it runs in plain
// node (calendar-math.test.ts).
//
// Rules that matter for a clinic:
// - A "day" is a day on the LOCATION's clock. Its bounds are the instants of local midnight, never start + 24 h,
//   so the day a clock changes is 23 or 25 hours long and nothing slips into the wrong day.
// - A booking is placed by the wall-clock time a person reads on the Location's clock (10:00 stays on the 10:00
//   row on the day the clocks change), not by elapsed hours.
// - A booking never vanishes: the axis grows to cover every booking; only a booking that crosses midnight is cut
//   at the day edge, and says so (clippedStart / clippedEnd).
import { instantToZonedInput, zonedInputToInstant } from '../../lib/format';

/** A calendar date on a Location's clock, `YYYY-MM-DD`. */
export type LocalDate = string;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MIN = 1440;

function utcOf(date: LocalDate): number {
  const m = DATE.exec(date);
  if (!m) throw new RangeError(`not a local date: ${date}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

const fromUtc = (ms: number): LocalDate => new Date(ms).toISOString().slice(0, 10);

export function isLocalDate(value: string): boolean {
  const m = DATE.exec(value);
  return !!m && fromUtc(utcOf(value)) === value;
}

/** `date` moved by `n` calendar days (calendar arithmetic only: no zone, no 24-hour assumption). */
export const addDays = (date: LocalDate, n: number): LocalDate => fromUtc(utcOf(date) + n * 86_400_000);

/** ISO weekday of a local date: 1 Monday to 7 Sunday (the numbering the opening hours use). */
export function isoWeekday(date: LocalDate): number {
  const d = new Date(utcOf(date)).getUTCDay(); // of the UTC midnight of the same calendar date: never the browser's zone
  return d === 0 ? 7 : d;
}

/**
 * The Monday of the week that holds `date`. Monday is fixed for every Location; a per-Location setting may replace
 * it later (the Location carries no first-day-of-week value yet).
 */
export const weekStart = (date: LocalDate): LocalDate => addDays(date, 1 - isoWeekday(date));

/** The seven days of the week that holds `date`, Monday first. */
export function weekDays(date: LocalDate): LocalDate[] {
  const first = weekStart(date);
  return Array.from({ length: 7 }, (_, i) => addDays(first, i));
}

/** The date on the Location's clock at an instant. */
export const localDateOf = (iso: string, zone: string): LocalDate =>
  instantToZonedInput(iso, zone).slice(0, 10);

/**
 * The instant a local day begins. Usually local midnight; in a zone where midnight does not exist on that day
 * (the clocks skip it) the first time that does. `null` only for an unreadable date.
 */
export function startOfLocalDay(date: LocalDate, zone: string): string | null {
  if (!isLocalDate(date)) return null;
  for (let hour = 0; hour < 4; hour++) {
    const at = zonedInputToInstant(`${date}T${String(hour).padStart(2, '0')}:00`, zone);
    if (at) return at;
  }
  return null;
}

/**
 * The instants that bound the days `first` to `last` (inclusive) on the Location's clock: `from` is the start of
 * the first day, `to` the start of the day after the last. These are the API's `from` and `to` (offset date-times).
 */
export function rangeInstants(
  first: LocalDate,
  last: LocalDate,
  zone: string,
): { from: string; to: string } | null {
  const from = startOfLocalDay(first, zone);
  const to = startOfLocalDay(addDays(last, 1), zone);
  return from && to ? { from, to } : null;
}

/** "HH:MM" as minutes since midnight; "24:00" is 1440. `null` when unreadable. */
export function parseClock(value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const total = Number(m[1]) * 60 + Number(m[2]);
  return total <= DAY_MIN && Number(m[2]) < 60 ? total : null;
}

/* ---- opening hours and closures ---- */

export interface OpeningRow {
  weekday: number;
  from: string;
  to: string;
}
export interface ClosureRow {
  first_day: string;
  last_day: string;
  category: string;
}
export interface MinuteRange {
  from: number;
  to: number;
}

/** The opening ranges of one local date, in minutes, sorted and merged where they touch or overlap. */
export function openRanges(date: LocalDate, hours: readonly OpeningRow[]): MinuteRange[] {
  const weekday = isoWeekday(date);
  const ranges: MinuteRange[] = [];
  for (const row of hours) {
    if (row.weekday !== weekday) continue;
    const from = parseClock(row.from);
    const to = parseClock(row.to);
    if (from !== null && to !== null && to > from) ranges.push({ from, to });
  }
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: MinuteRange[] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else merged.push({ ...r });
  }
  return merged;
}

/** The closure that covers a local date (first_day and last_day are inclusive local dates), if any. */
export function closureOn(date: LocalDate, closures: readonly ClosureRow[]): ClosureRow | undefined {
  return closures.find((c) => c.first_day <= date && date <= c.last_day);
}

/* ---- where a booking sits ---- */

export interface Timed {
  id: string;
  starts_at: string;
  ends_at: string;
}

export interface Placed<T extends Timed> {
  item: T;
  /** minutes since the day's local midnight, 0 to 1440 */
  startMin: number;
  endMin: number;
  /** the booking began before this day / ends after it (it is cut at midnight here) */
  clippedStart: boolean;
  clippedEnd: boolean;
  /** 0-based lane among the bookings it overlaps, and how many lanes that group needs */
  lane: number;
  lanes: number;
}

/**
 * Lanes for overlapping intervals so they sit side by side. Bookings that only touch (one ends when the next
 * starts) do not overlap. A group of bookings that overlap one another (directly or through a chain) shares one
 * lane count, so every block of the group is the same width. Order of the input does not matter.
 */
export function assignLanes<T extends { id: string; startMin: number; endMin: number }>(
  items: readonly T[],
): Map<string, { lane: number; lanes: number }> {
  const sorted = [...items].sort(
    (a, b) => a.startMin - b.startMin || a.endMin - b.endMin || (a.id < b.id ? -1 : 1),
  );
  const out = new Map<string, { lane: number; lanes: number }>();
  let group: string[] = [];
  let laneEnds: number[] = [];
  let groupEnd = Number.NEGATIVE_INFINITY;
  const close = () => {
    for (const id of group) {
      const slot = out.get(id);
      if (slot) slot.lanes = laneEnds.length;
    }
    group = [];
    laneEnds = [];
  };
  for (const it of sorted) {
    if (it.startMin >= groupEnd) {
      close();
      groupEnd = Number.NEGATIVE_INFINITY;
    }
    let lane = laneEnds.findIndex((end) => end <= it.startMin);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(it.endMin);
    } else {
      laneEnds[lane] = it.endMin;
    }
    groupEnd = Math.max(groupEnd, it.endMin);
    out.set(it.id, { lane, lanes: 1 });
    group.push(it.id);
  }
  close();
  return out;
}

/**
 * The bookings that touch one local date, placed on that day's axis (minutes since local midnight) with their
 * lanes. A booking from another day is left out; one that crosses midnight is cut and marked. Result order:
 * start, then end, then id.
 */
export function placeOnDay<T extends Timed>(items: readonly T[], date: LocalDate, zone: string): Placed<T>[] {
  const next = addDays(date, 1);
  const rows: Omit<Placed<T>, 'lane' | 'lanes'>[] = [];
  for (const item of items) {
    const s = instantToZonedInput(item.starts_at, zone);
    const e = instantToZonedInput(item.ends_at, zone);
    if (!s || !e) continue; // an unreadable time cannot be placed
    const startDate = s.slice(0, 10);
    const endDate = e.slice(0, 10);
    if (startDate > date || endDate < date) continue;
    const sMin = parseClock(s.slice(11)) ?? 0;
    const eMin = parseClock(e.slice(11)) ?? 0;
    // an end at exactly the next midnight is the end of this day, not a cut
    const endsAtMidnight = endDate === next && eMin === 0;
    const clippedStart = startDate < date;
    const clippedEnd = endDate > date && !endsAtMidnight;
    const startMin = clippedStart ? 0 : sMin;
    let endMin = endDate > date ? DAY_MIN : eMin;
    if (clippedStart && endMin === 0) continue; // it ended at this day's midnight: it belongs to the day before
    // a zero-length booking still has to be seen and pressed: give it one minute of room
    if (endMin <= startMin) endMin = Math.min(DAY_MIN, startMin + 1);
    rows.push({ item, startMin, endMin, clippedStart, clippedEnd });
  }
  const lanes = assignLanes(rows.map((r) => ({ id: r.item.id, startMin: r.startMin, endMin: r.endMin })));
  return rows
    .map((r) => ({ ...r, ...(lanes.get(r.item.id) ?? { lane: 0, lanes: 1 }) }))
    .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin || (a.item.id < b.item.id ? -1 : 1));
}

/* ---- the time axis ---- */

/** The range shown when a Location has no opening hours at all: a working day, so the grid is never empty-looking. */
export const FALLBACK_AXIS: MinuteRange = { from: 8 * 60, to: 18 * 60 };

/**
 * The hours the grid shows: the opening hours of the visible days, widened to whole hours, and widened further to
 * cover every placed booking (a booking outside the hours, from a changed schedule or an outside system, must
 * still be seen). With no hours and no bookings, the fallback range.
 */
export function axisRange(
  openByDay: readonly (readonly MinuteRange[])[],
  placed: readonly { startMin: number; endMin: number }[],
  fallback: MinuteRange = FALLBACK_AXIS,
): MinuteRange {
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const day of openByDay)
    for (const r of day) {
      lo = Math.min(lo, r.from);
      hi = Math.max(hi, r.to);
    }
  if (lo === Number.POSITIVE_INFINITY) {
    lo = fallback.from;
    hi = fallback.to;
  }
  for (const p of placed) {
    lo = Math.min(lo, p.startMin);
    hi = Math.max(hi, p.endMin);
  }
  const from = Math.max(0, Math.floor(lo / 60) * 60);
  const to = Math.min(DAY_MIN, Math.ceil(hi / 60) * 60);
  return to > from ? { from, to } : { ...fallback };
}

/** A minute range as percentages of the axis (for `insetBlockStart` and `blockSize`), clipped to the axis. */
export function toPercent(
  startMin: number,
  endMin: number,
  axis: MinuteRange,
): { start: number; size: number } {
  const span = axis.to - axis.from;
  const s = Math.min(Math.max(startMin, axis.from), axis.to);
  const e = Math.min(Math.max(endMin, axis.from), axis.to);
  return { start: ((s - axis.from) / span) * 100, size: ((e - s) / span) * 100 };
}

/** The parts of the axis that are NOT open, as minute ranges inside the axis (for the shaded "not open" bands). */
export function closedBands(open: readonly MinuteRange[], axis: MinuteRange): MinuteRange[] {
  const bands: MinuteRange[] = [];
  let cursor = axis.from;
  for (const r of open) {
    const from = Math.max(r.from, axis.from);
    const to = Math.min(r.to, axis.to);
    if (to <= from) continue;
    if (from > cursor) bands.push({ from: cursor, to: from });
    cursor = Math.max(cursor, to);
  }
  if (cursor < axis.to) bands.push({ from: cursor, to: axis.to });
  return bands;
}

/* ---- colour by service ---- */

export const SERVICE_COLOURS = 8;

/**
 * A palette index (0 to 7) for every service: the position of its id in the sorted list of the tenant's service ids,
 * modulo 8. Stable while the list of services does not change, and up to eight services never share a colour. The
 * service name is always written in the block, so the colour never carries the meaning alone.
 */
export function serviceColours(serviceIds: readonly string[]): Map<string, number> {
  const sorted = [...new Set(serviceIds)].sort();
  return new Map(sorted.map((id, i) => [id, i % SERVICE_COLOURS]));
}

/** True when two IANA names are the same clock ("Asia/Calcutta" and "Asia/Kolkata" are). An unknown name is never the same. */
export function sameZone(a: string, b: string): boolean {
  try {
    const name = (z: string) => new Intl.DateTimeFormat('en', { timeZone: z }).resolvedOptions().timeZone;
    return name(a) === name(b);
  } catch {
    return false;
  }
}
