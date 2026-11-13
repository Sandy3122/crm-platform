// Free booking slots (M2-04, PADR-061): a pure, synchronous function. No database, no clock reads, no I/O.
//
// Slots = Location opening hours ∩ resource working hours, on days that are not a closure, holiday or time off,
// minus breaks, minus occupied time (with the service buffers), within notice and horizon.
//
// Daylight saving: each local day's rule boundaries are turned into UTC instants by the locale component
// (`expandHours` / `zonedToUtc`): a local time inside the spring-forward gap moves forward past the gap, a local
// time that happens twice (fall back) means its first occurrence. Slots are then stepped in REAL elapsed time
// from the Location's opening instant, so the gap never holds a slot, the repeated hour gives slots twice, and a
// 00:00-24:00 day gives (23 or 25 h) / step slots. This equals the local wall-clock grid from the opening as long
// as the zone's shift is a multiple of the step (true for one-hour shifts with 15/30/60-minute steps).
import { expandHours, isHoliday, type OpenInterval } from '../../../platform/locale/index.ts';
import type {
  AvailabilityInput,
  AvailabilityResult,
  BookingRules,
  FreeSlot,
  Instant,
  LocalDayRange,
  WorkingHoursRule,
} from './types.ts';

export type * from './types.ts';

const MINUTE = 60_000;
const DAY = 86_400_000;
const DEFAULT_RULES: BookingRules = { slotGranularityMin: 15, minNoticeMin: 0, maxDaysAhead: 90 };
const DEFAULT_MAX_SLOTS = 500;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$|^24:00$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function bad(what: string): never {
  throw new Error(`availability: invalid ${what}`);
}

function minutes(t: string, what: string): number {
  if (!TIME_RE.test(t)) bad(what);
  const [h = 0, m = 0] = t.split(':').map(Number);
  return h * 60 + m;
}

function dayMs(date: string, what: string): number {
  if (!DATE_RE.test(date)) bad(what);
  const ms = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));
  if (Number.isNaN(ms) || isoDay(ms) !== date) bad(what);
  return ms;
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function instantMs(i: Instant, what: string): number {
  const ms = typeof i === 'string' ? Date.parse(i) : i instanceof Date ? i.getTime() : Number.NaN;
  if (Number.isNaN(ms)) bad(what);
  return ms;
}

function positiveInt(n: number, what: string, allowZero = false): number {
  if (!Number.isInteger(n) || n < 0 || (!allowZero && n === 0)) bad(what);
  return n;
}

function checkRule(weekday: number, from: string, to: string, what: string): void {
  if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) bad(`${what} weekday`);
  if (minutes(to, what) <= minutes(from, what)) bad(`${what} (must end after it starts)`);
}

function checkRange(r: LocalDayRange, what: string): void {
  if (dayMs(r.lastDay, what) < dayMs(r.firstDay, what)) bad(`${what} (last day before first day)`);
}

const covers = (ranges: LocalDayRange[], day: string) =>
  ranges.some((r) => r.firstDay <= day && day <= r.lastDay);
const toHours = (rules: WorkingHoursRule[]) =>
  rules.map((r) => ({ day: r.weekday, open: r.startsAt, close: r.endsAt }));
const nonEmpty = (xs: OpenInterval[]) =>
  xs.map((x) => ({ start: x.start.getTime(), end: x.end.getTime() })).filter((x) => x.end > x.start);

interface Span {
  start: number;
  end: number;
}
const overlaps = (spans: Span[], start: number, end: number) =>
  spans.some((s) => s.start < end && start < s.end);

export function computeAvailability(input: AvailabilityInput): AvailabilityResult {
  // Validate everything up front, so bad input fails the same way whatever the range.
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: input.zone });
  } catch {
    bad('zone');
  }
  const rules: BookingRules = { ...DEFAULT_RULES, ...stripUndefined(input.rules ?? {}) };
  const step = positiveInt(rules.slotGranularityMin, 'slotGranularityMin') * MINUTE;
  const notice = positiveInt(rules.minNoticeMin, 'minNoticeMin', true) * MINUTE;
  const daysAhead = positiveInt(rules.maxDaysAhead, 'maxDaysAhead', true);
  const maxSlots = positiveInt(input.maxSlots ?? DEFAULT_MAX_SLOTS, 'maxSlots');
  const duration = positiveInt(input.service.durationMin, 'durationMin') * MINUTE;
  const before = positiveInt(input.service.bufferBeforeMin, 'bufferBeforeMin', true) * MINUTE;
  const after = positiveInt(input.service.bufferAfterMin, 'bufferAfterMin', true) * MINUTE;
  const now = instantMs(input.now, 'now');
  checkRange(input.range, 'range');
  for (const c of input.locationClosures) checkRange(c, 'locationClosures');
  for (const h of input.locationOpeningHours)
    checkRule(h.weekday, h.opensAt, h.closesAt, 'locationOpeningHours');
  const locationHours = input.locationOpeningHours.map((h) => ({
    day: h.weekday,
    open: h.opensAt,
    close: h.closesAt,
  }));

  const occupiedBy = new Map<string, Span[]>();
  for (const o of input.occupied) {
    const span = { start: instantMs(o.start, 'occupied start'), end: instantMs(o.end, 'occupied end') };
    if (span.end <= span.start) bad('occupied (must end after it starts)');
    const list = occupiedBy.get(o.resourceId) ?? [];
    list.push(span);
    occupiedBy.set(o.resourceId, list);
  }
  for (const r of input.resources) {
    for (const w of r.workingHours) checkRule(w.weekday, w.startsAt, w.endsAt, 'workingHours');
    for (const b of r.breaks) checkRule(b.weekday, b.startsAt, b.endsAt, 'breaks');
    for (const t of r.timeOff) checkRange(t, 'timeOff');
  }

  const earliest = now + notice;
  const latest = now + daysAhead * DAY;
  // Only local days that can hold a slot between `earliest` and `latest` (a zone is at most ±14 h from UTC).
  const first = Math.max(dayMs(input.range.firstDay, 'range'), dayMs(isoDay(earliest - DAY), 'now'));
  const last = Math.min(dayMs(input.range.lastDay, 'range'), dayMs(isoDay(latest + DAY), 'now'));

  const slots: FreeSlot[] = [];
  const seen = new Set<string>();
  for (let d = first; d <= last; d += DAY) {
    const day = isoDay(d);
    if (covers(input.locationClosures, day) || isHoliday(day, input.holidays)) continue;
    const open = nonEmpty(expandHours(day, locationHours, input.holidays, input.zone));
    if (open.length === 0) continue;
    for (const r of input.resources) {
      if (covers(r.timeOff, day)) continue;
      const working = nonEmpty(expandHours(day, toHours(r.workingHours), [], input.zone));
      const breaks = nonEmpty(expandHours(day, toHours(r.breaks), [], input.zone));
      const busy = occupiedBy.get(r.id) ?? [];
      for (const loc of open) {
        for (const w of working) {
          const from = Math.max(loc.start, w.start);
          const to = Math.min(loc.end, w.end);
          // The grid is anchored at the Location's opening instant.
          let start = loc.start + Math.ceil((from - loc.start) / step) * step;
          for (; start + duration <= to; start += step) {
            const end = start + duration;
            if (start < earliest || start > latest) continue;
            if (overlaps(breaks, start, end) || overlaps(busy, start - before, end + after)) continue;
            const key = `${start}|${r.id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            slots.push({
              resourceId: r.id,
              start: new Date(start).toISOString(),
              end: new Date(end).toISOString(),
            });
          }
        }
      }
    }
  }

  // ISO strings in UTC with the same format sort like the instants they name.
  slots.sort((a, b) => (a.start === b.start ? cmp(a.resourceId, b.resourceId) : cmp(a.start, b.start)));
  return { slots: slots.slice(0, maxSlots), truncated: slots.length > maxSlots };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
