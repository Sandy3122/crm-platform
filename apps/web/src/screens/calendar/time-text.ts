// Times and dates as text for the Calendar, in the active language and the Location's regional format.
// They take wall-clock minutes and local dates (calendar-math.ts) and need no zone: the Location's clock was
// already applied when the minutes were worked out.
import { localeFor, type Place, safeZone } from '../../lib/format';
import { type LocalDate, parseClock } from './calendar-math';

const clockFormats = new Map<string, Intl.DateTimeFormat>();

/** Minutes since local midnight as a 24-hour clock time ("09:30"). 1440 reads "24:00" (the end of the day). */
export function clockText(minutes: number, place: Place): string {
  if (minutes >= 1440) return '24:00';
  const tag = localeFor(place);
  let f = clockFormats.get(tag);
  if (!f) {
    f = new Intl.DateTimeFormat(tag, {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone: 'UTC',
    });
    clockFormats.set(tag, f);
  }
  return f.format(new Date(Date.UTC(1970, 0, 1, 0, minutes)));
}

/** "HH:MM" text from an instant on the Location's clock (the part after the "T" of instantToZonedInput). */
export function clockTextOf(hhmm: string, place: Place): string {
  const minutes = parseClock(hhmm);
  return minutes === null ? hhmm : clockText(minutes, place);
}

const utcMidnight = (date: LocalDate): Date => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1));
};

/** A local date as text. `weekday` is added for the day heading ("Mon, 11 Mar 2030"). Never shifted by any zone. */
export function dateText(
  date: LocalDate,
  place: Place,
  parts: { weekday?: 'short' | 'long'; year?: boolean } = {},
): string {
  return new Intl.DateTimeFormat(localeFor(place), {
    ...(parts.weekday ? { weekday: parts.weekday } : {}),
    day: 'numeric',
    month: 'short',
    ...(parts.year ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  }).format(utcMidnight(date));
}

/** The title of what is on screen: one day, or the first to the last day of the week. The year is always shown. */
export function rangeTitle(first: LocalDate, last: LocalDate, place: Place): string {
  if (first === last) return dateText(first, place, { weekday: 'long', year: true });
  const fmt = new Intl.DateTimeFormat(localeFor(place), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return fmt.formatRange(utcMidnight(first), utcMidnight(last));
}

const rangeFormats = new Map<string, Intl.DateTimeFormat>();

/**
 * Start and end of a booking as ONE piece of text from the language's own range rule ("09:00 – 09:30"; in a
 * right-to-left language the order and the dash are the language's, not a left-to-right join). On the Location's
 * clock. Empty for an unreadable time.
 */
export function timeRangeText(startsAt: string, endsAt: string, place: Place): string {
  const a = new Date(startsAt);
  const b = new Date(endsAt);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return '';
  const timeZone = safeZone(place.timeZone);
  const key = `${localeFor(place)}|${timeZone}`;
  let f = rangeFormats.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(localeFor(place), {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone,
    });
    rangeFormats.set(key, f);
  }
  return f.formatRange(a, b);
}
