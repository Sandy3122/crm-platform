// Unite EMR adapter core (PADR-046, 047, 006, 027, 063).
// Pure functions for snapshot diffing, rebook matching, mass-absence guarding,
// zone-less time parsing, auth refresh and create-reconciliation.
// Never calls a live endpoint; works against the UniteSimulator in tests.

import { fingerprint } from './simulator.ts';
import type {
  AppointmentFingerprint,
  AuthToken,
  ConnectionHealth,
  RebookMatch,
  SnapshotDiff,
  UniteAppointment,
} from './types.ts';

/** Diff two complete snapshots by fingerprint. */
export function diffSnapshot(previous: UniteAppointment[], current: UniteAppointment[]): SnapshotDiff {
  const prevMap = new Map<string, { appt: UniteAppointment; hash: string }>();
  for (const a of previous) prevMap.set(a.AppointmentId, { appt: a, hash: fingerprint(a) });

  const currMap = new Map<string, { appt: UniteAppointment; hash: string }>();
  for (const a of current) currMap.set(a.AppointmentId, { appt: a, hash: fingerprint(a) });

  const added: UniteAppointment[] = [];
  const changed: Array<{ previous: UniteAppointment; current: UniteAppointment }> = [];
  const unchanged: UniteAppointment[] = [];
  const missing: UniteAppointment[] = [];

  for (const [id, curr] of currMap) {
    const prev = prevMap.get(id);
    if (!prev) {
      added.push(curr.appt);
    } else if (prev.hash !== curr.hash) {
      changed.push({ previous: prev.appt, current: curr.appt });
    } else {
      unchanged.push(curr.appt);
    }
  }

  for (const [id, prev] of prevMap) {
    if (!currMap.has(id)) missing.push(prev.appt);
  }

  return { added, changed, missing, unchanged };
}

/** Mass-absence guard (PADR-046:318): >20% missing AND >=5 → suspect snapshot. */
export function massAbsenceGuard(previousCount: number, missingCount: number): boolean {
  if (previousCount === 0) return false;
  return missingCount >= 5 && missingCount / previousCount > 0.2;
}

/** Build fingerprints for a snapshot (PADR-046:317). */
export function buildFingerprints(appointments: UniteAppointment[]): AppointmentFingerprint[] {
  return appointments.map((a) => ({ appointmentId: a.AppointmentId, hash: fingerprint(a) }));
}

const DEFAULT_REBOOK_WINDOW_MS = 30 * 60 * 1000;

/** Match a rebook: cancelled + created within window, same PIN, same location (PADR-046:322). */
export function matchRebook(
  cancelled: UniteAppointment,
  candidates: UniteAppointment[],
  windowMs: number = DEFAULT_REBOOK_WINDOW_MS,
): RebookMatch | null {
  for (const c of candidates) {
    if (c.AppointmentId === cancelled.AppointmentId) continue;
    const samePIN = c.PatientPIN === cancelled.PatientPIN;
    const sameLocation = c.ClinicId === cancelled.ClinicId;
    const cancelledTime = parseZonedTime(cancelled.StartTime, 'UTC');
    const createdTime = parseZonedTime(c.StartTime, 'UTC');
    if (!cancelledTime || !createdTime) continue;
    const withinWindow = Math.abs(createdTime.getTime() - cancelledTime.getTime()) <= windowMs;

    if (samePIN && sameLocation && withinWindow) {
      return {
        strength: 'strong',
        cancelledId: cancelled.AppointmentId,
        createdId: c.AppointmentId,
        samePIN,
        sameLocation,
        withinWindow,
      };
    }
    if (samePIN && withinWindow) {
      return {
        strength: 'weak',
        cancelledId: cancelled.AppointmentId,
        createdId: c.AppointmentId,
        samePIN,
        sameLocation,
        withinWindow,
      };
    }
  }
  return null;
}

const zoneFormats = new Map<string, Intl.DateTimeFormat>();
/** The zone's offset from UTC at an instant, in milliseconds (east is positive). */
function zoneOffsetMs(zone: string, instantMs: number): number {
  let f = zoneFormats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zoneFormats.set(zone, f);
  }
  const at = Math.floor(instantMs / 1000) * 1000;
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  const wall = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  return wall - at;
}

/**
 * Parse a zone-less time string ("2026-06-02 09:00") into the instant it means on the wall clocks of the given IANA zone.
 * A wall-clock time that does not exist (the hour the clocks skip) is null; one that happens twice (the hour the clocks
 * repeat) is the first of the two. Null for anything that is not a date and a time.
 */
export function parseZonedTime(raw: string, timezone: string): Date | null {
  if (!raw || raw === 'NOT-A-DATE') return null;
  try {
    const parts = raw.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
    if (!parts) return null;
    const [, y, m, d, h, min] = parts;
    const wall = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(h), Number(min));
    if (Number.isNaN(wall)) return null;
    if (timezone === 'UTC') return new Date(wall);
    // The offset can change within a day (the clocks move), so try the offset of a day before and of a day after; a
    // candidate is right only when its own wall clock reads the requested time (this drops the skipped hour).
    const DAY = 86_400_000;
    const candidates = new Set([
      wall - zoneOffsetMs(timezone, wall - DAY),
      wall - zoneOffsetMs(timezone, wall + DAY),
    ]);
    const valid = [...candidates].filter((t) => t + zoneOffsetMs(timezone, t) === wall).sort((a, b) => a - b);
    const first = valid[0];
    return first === undefined ? null : new Date(first);
  } catch {
    return null;
  }
}

/** Reconcile a create after a timeout: search for a matching appointment in the near window. */
export function reconcileCreate(
  allAppointments: UniteAppointment[],
  clinicId: string,
  doctorId: string,
  startTime: string,
  patientPIN: string,
  patientMobile: string,
  patientName: string,
): UniteAppointment | null {
  for (const a of allAppointments) {
    if (a.ClinicId !== clinicId) continue;
    if (a.DoctorId !== doctorId) continue;
    if (a.StartTime !== startTime) continue;
    if (a.PatientPIN === patientPIN && a.PatientMobile === patientMobile && a.PatientName === patientName) {
      return a;
    }
  }
  return null;
}

/** Split an oversized response into chunks (PADR-046:320). */
export function splitOversized(appointments: UniteAppointment[], chunkSize: number): UniteAppointment[][] {
  const chunks: UniteAppointment[][] = [];
  for (let i = 0; i < appointments.length; i += chunkSize) {
    chunks.push(appointments.slice(i, i + chunkSize));
  }
  return chunks;
}

export { isKnownStatusCode } from './status.ts';

/** Auth refresh: returns a new token or signals unhealthy connection. */
export function handleAuthRefresh(
  authenticateFn: (refreshToken?: string) => AuthToken,
  currentRefreshToken: string,
  health: ConnectionHealth,
): { token: AuthToken; health: ConnectionHealth } | { token: null; health: ConnectionHealth } {
  try {
    const token = authenticateFn(currentRefreshToken);
    return {
      token,
      health: { status: 'healthy', lastRefreshAt: new Date(), consecutiveFailures: 0 },
    };
  } catch {
    const failures = health.consecutiveFailures + 1;
    const newHealth: ConnectionHealth = {
      status: failures >= 3 ? 'paused' : 'unhealthy',
      lastRefreshAt: health.lastRefreshAt,
      consecutiveFailures: failures,
    };
    return { token: null, health: newHealth };
  }
}

/** Grace hold period before patient notification on sync-origin cancellation (ms). */
export const GRACE_HOLD_MS = 10 * 60 * 1000;

/** Check if the grace hold has elapsed since the cancellation was detected. */
export function graceHoldElapsed(detectedAt: Date, now: Date): boolean {
  return now.getTime() - detectedAt.getTime() >= GRACE_HOLD_MS;
}

/** Finance consume-once guard: track consumed keys so we never re-consume (05e §13). */
export class FinanceConsumeTracker {
  readonly #consumed = new Set<string>();

  markConsumed(clinicId: string, dateRange: string): void {
    this.#consumed.add(`${clinicId}:${dateRange}`);
  }

  isConsumed(clinicId: string, dateRange: string): boolean {
    return this.#consumed.has(`${clinicId}:${dateRange}`);
  }
}
