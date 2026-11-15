// When a Unite connection is synced (M3-19; an amendment of PADR-046, PROPOSED). Pure: no clock, no database.
//
//   continuous  the fixed windows of PADR-046 (near every 5 minutes, recent every 30, far hourly, nightly and sweep daily)
//   scheduled   at the times of day the administrator chose, on the chosen weekdays, in EACH LOCATION'S OWN time zone;
//               every window of the Location is read at that moment (each read is paced as always)
//   manual      only when someone presses "Sync now"; nothing is called in between
//
// "Sync now" works in every mode. The default stays `continuous`, so nothing changes until an administrator chooses.
import { parseZonedTime } from './adapter.ts';
import { localParts, nextDueAt, type WindowKind } from './windows.ts';

export type SyncMode = 'continuous' | 'scheduled' | 'manual';
export const SYNC_MODES: readonly SyncMode[] = ['continuous', 'scheduled', 'manual'];

export interface SyncSchedule {
  mode: SyncMode;
  /** 'HH:MM', 24 hours, sorted and unique; used only when `mode` is `scheduled` */
  times: string[];
  /** ISO weekdays, 1 = Monday ... 7 = Sunday, sorted and unique; used only when `mode` is `scheduled` */
  days: number[];
}

export const ALL_DAYS: readonly number[] = [1, 2, 3, 4, 5, 6, 7];
export const MAX_SYNC_TIMES = 8;
/** "Sync now" can be pressed once in this long (the vendor is asked a lot of questions at once: 5 windows, 2 reads each). */
export const MANUAL_SYNC_MIN_GAP_MS = 5 * 60_000;
/** A manual connection's windows are parked this far ahead; only "Sync now" (or a change of mode) brings them forward. */
export const MANUAL_PARK_MS = 30 * 86_400_000;
/**
 * The "no complete snapshot" alert waits this long beyond the longest planned gap: the usual 30 minutes plus an hour,
 * because on the night the clocks go back a gap measured on the wall clock is an hour longer in real time.
 */
export const SCHEDULE_ALERT_GRACE_MS = 90 * 60_000;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The reason a schedule was refused: the field and a stable code (never a free sentence). */
export type ScheduleRefusal = { field: 'mode' | 'times' | 'days'; code: string };

/** Checks and normalises what an administrator sent. `times` and `days` count only in scheduled mode. */
export function normaliseSchedule(input: {
  mode: unknown;
  times?: unknown;
  days?: unknown;
}): { ok: true; schedule: SyncSchedule } | { ok: false; refusal: ScheduleRefusal } {
  const mode = input.mode;
  if (typeof mode !== 'string' || !(SYNC_MODES as readonly string[]).includes(mode))
    return { ok: false, refusal: { field: 'mode', code: 'invalid' } };
  if (mode !== 'scheduled')
    return { ok: true, schedule: { mode: mode as SyncMode, times: [], days: [...ALL_DAYS] } };
  const rawTimes = input.times;
  if (!Array.isArray(rawTimes) || rawTimes.length === 0)
    return { ok: false, refusal: { field: 'times', code: 'required' } };
  if (rawTimes.length > MAX_SYNC_TIMES) return { ok: false, refusal: { field: 'times', code: 'too_many' } };
  if (!rawTimes.every((t) => typeof t === 'string' && TIME.test(t)))
    return { ok: false, refusal: { field: 'times', code: 'invalid' } };
  const rawDays = input.days ?? [...ALL_DAYS];
  if (!Array.isArray(rawDays) || rawDays.length === 0)
    return { ok: false, refusal: { field: 'days', code: 'required' } };
  if (!rawDays.every((d) => Number.isInteger(d) && (d as number) >= 1 && (d as number) <= 7))
    return { ok: false, refusal: { field: 'days', code: 'invalid' } };
  return {
    ok: true,
    schedule: {
      mode: 'scheduled',
      times: [...new Set(rawTimes as string[])].sort(),
      days: [...new Set(rawDays as number[])].sort((a, b) => a - b),
    },
  };
}

/** ISO weekday (1 = Monday ... 7 = Sunday) of a `YYYY-MM-DD` date. */
export function isoWeekday(date: string): number {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return d === 0 ? 7 : d;
}

const addDays = (date: string, days: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/**
 * The first planned run strictly after `after`, at one of `times` (wall-clock in `zone`) on one of `days`. A local time
 * that does not exist (the hour skipped when the clocks go forward) is skipped; one that happens twice runs once.
 * Null only when the schedule has no time or no day.
 */
export function nextScheduledRun(after: Date, zone: string, times: string[], days: number[]): Date | null {
  if (times.length === 0 || days.length === 0) return null;
  const first = localParts(after, zone).date;
  const sorted = [...times].sort();
  for (let i = 0; i <= 8; i++) {
    const date = addDays(first, i);
    if (!days.includes(isoWeekday(date))) continue;
    for (const t of sorted) {
      const at = parseZonedTime(`${date} ${t}`, zone);
      if (at && at.getTime() > after.getTime()) return at;
    }
  }
  return null;
}

/** The longest planned gap between two runs over a week (wrapping Sunday to Monday). Infinity with no run. */
export function longestGapMs(times: string[], days: number[]): number {
  const minutes: number[] = [];
  for (const d of new Set(days))
    for (const t of new Set(times)) {
      const [h, m] = t.split(':').map(Number) as [number, number];
      minutes.push((d - 1) * 1440 + h * 60 + m);
    }
  if (minutes.length === 0) return Number.POSITIVE_INFINITY;
  minutes.sort((a, b) => a - b);
  let max = 0;
  for (let i = 0; i < minutes.length; i++) {
    const next = i + 1 < minutes.length ? (minutes[i + 1] as number) : (minutes[0] as number) + 7 * 1440;
    max = Math.max(max, next - (minutes[i] as number));
  }
  return max * 60_000;
}

/** When a window is next due after a poll that finished at `finishedAt`, under the connection's schedule. */
export function nextDueUnder(
  schedule: SyncSchedule,
  kind: WindowKind,
  finishedAt: Date,
  locationId: string,
  zone: string,
): Date {
  if (schedule.mode === 'manual') return new Date(finishedAt.getTime() + MANUAL_PARK_MS);
  if (schedule.mode === 'scheduled')
    return (
      nextScheduledRun(finishedAt, zone, schedule.times, schedule.days) ??
      new Date(finishedAt.getTime() + 86_400_000)
    );
  return nextDueAt(kind, finishedAt, locationId);
}

/**
 * How long without a complete snapshot is normal under this schedule: the "no complete snapshot" alert waits this long.
 * Null: no alert at all (a manual connection is quiet by design).
 */
export function silenceLimitMs(schedule: SyncSchedule, continuousLimitMs: number): number | null {
  if (schedule.mode === 'manual') return null;
  if (schedule.mode === 'continuous') return continuousLimitMs;
  const gap = longestGapMs(schedule.times, schedule.days);
  return Number.isFinite(gap) ? gap + SCHEDULE_ALERT_GRACE_MS : null;
}
