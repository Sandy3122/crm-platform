// Polling windows (PADR-046 lines 319 and 342; the launch values are confirmed in 08:410). Pure: no clock, no database.
//
//   near     0 .. +14 days     every  5 minutes
//   recent  -7 .. 0 days       every 30 minutes
//   far    +15 .. +180 days    every 60 minutes
//   nightly -30 .. +365 days   every 24 hours   (a wide complete snapshot)
//   sweep   -30 .. +365 days   every 24 hours, half a day after the nightly: the confirmation sweep for an appointment
//                              that went missing (PADR-046: no get-by-id exists, so absence is confirmed by a wide window)
//
// Unite times have no zone: a window is written in the Location's own wall-clock (`YYYY-MM-DD HH:mm`), taken from the
// platform clock's instant and the Location's IANA zone (never the server's zone).
import { createHash } from 'node:crypto';

export type WindowKind = 'near' | 'recent' | 'far' | 'nightly' | 'sweep';
export const WINDOW_KINDS: readonly WindowKind[] = ['near', 'recent', 'far', 'nightly', 'sweep'];

const MIN = 60_000;
const DAY = 86_400_000;

export interface WindowSpec {
  /** days from today (the Location's date) where the window starts; the window starts at 00:00 of that day */
  fromDays: number;
  /** days from today where the window ends; it ends at 23:59 of that day */
  toDays: number;
  everyMs: number;
  /** the first run is this long after the connection is bound (the nightly window first, the sweep half a day on) */
  firstAfterMs: number;
}

export const WINDOWS: Record<WindowKind, WindowSpec> = {
  near: { fromDays: 0, toDays: 14, everyMs: 5 * MIN, firstAfterMs: MIN },
  recent: { fromDays: -7, toDays: 0, everyMs: 30 * MIN, firstAfterMs: MIN },
  far: { fromDays: 15, toDays: 180, everyMs: 60 * MIN, firstAfterMs: MIN },
  // the nightly window is the first to run after a bind: the longest range is loaded before the near ones (PADR-079)
  nightly: { fromDays: -30, toDays: 365, everyMs: DAY, firstAfterMs: 0 },
  sweep: { fromDays: -30, toDays: 365, everyMs: DAY, firstAfterMs: DAY / 2 },
};

/** At most this share of the interval is added as jitter, fixed per (Location, window): load spreads across Locations. */
const JITTER_SHARE = 0.1;

/** A stable offset in [0, everyMs * 10%) for one Location and window. Deterministic: tests and replays agree. */
export function jitterMs(locationId: string, kind: WindowKind): number {
  const h = createHash('sha256').update(`${locationId}:${kind}`).digest();
  const n = h.readUInt32BE(0) / 0x1_0000_0000; // [0, 1)
  return Math.floor(n * WINDOWS[kind].everyMs * JITTER_SHARE);
}

/** When the next poll of this window is due after one finished at `finishedAt`. */
export function nextDueAt(kind: WindowKind, finishedAt: Date, locationId: string): Date {
  return new Date(finishedAt.getTime() + WINDOWS[kind].everyMs + jitterMs(locationId, kind));
}

/** A first run is spread over at most this long: a freshly bound Location must not wait hours for its first load. */
export const FIRST_RUN_JITTER_CAP_MS = 5 * MIN;

/**
 * When the first poll of a freshly bound window is due: the nightly window (the longest range) first, the others a
 * minute behind it (PADR-079: the longest range is loaded first), the sweep half a day on; a small jitter so several
 * Locations bound together do not all start in the same second.
 */
export function firstDueAt(kind: WindowKind, boundAt: Date, locationId: string): Date {
  const jitter = Math.min(jitterMs(locationId, kind), FIRST_RUN_JITTER_CAP_MS);
  return new Date(boundAt.getTime() + WINDOWS[kind].firstAfterMs + jitter);
}

const fmt = new Map<string, Intl.DateTimeFormat>();
function formatterFor(zone: string): Intl.DateTimeFormat {
  let f = fmt.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    fmt.set(zone, f);
  }
  return f;
}

/** The Location's wall-clock date and time of an instant: `{ date: 'YYYY-MM-DD', time: 'HH:mm' }`. */
export function localParts(instant: Date, zone: string): { date: string; time: string } {
  const parts: Record<string, string> = {};
  for (const p of formatterFor(zone).formatToParts(instant)) parts[p.type] = p.value;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The window as zone-less local strings for the Unite call: whole days in the Location's calendar. */
export function windowRange(kind: WindowKind, now: Date, zone: string): { from: string; to: string } {
  const today = localParts(now, zone).date;
  const w = WINDOWS[kind];
  return { from: `${addDays(today, w.fromDays)} 00:00`, to: `${addDays(today, w.toDays)} 23:59` };
}

const dayMs = (date: string): number => Date.parse(`${date}T00:00:00Z`);

/**
 * Split an oversized window (more than 2,000 rows or 5 MB, PADR-022) into two halves of WHOLE DAYS that together cover
 * it exactly: [from, a day's 23:59] and [the next day 00:00, to]. The vendor's list takes dates only (document 7.4), so a
 * day is the smallest piece that can be asked for. Returns null when the window is one day or less: it cannot split.
 */
export function splitWindow(
  from: string,
  to: string,
): [{ from: string; to: string }, { from: string; to: string }] | null {
  const fromDate = from.slice(0, 10);
  const toDate = to.slice(0, 10);
  const days = Math.round((dayMs(toDate) - dayMs(fromDate)) / DAY);
  if (!(days >= 1)) return null;
  const midDate = addDays(fromDate, Math.floor((days - 1) / 2));
  return [
    { from, to: `${midDate} 23:59` },
    { from: `${addDays(midDate, 1)} 00:00`, to },
  ];
}
