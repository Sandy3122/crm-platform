// Reads that a caller asks of Unite outside the poll (PADR-061, PADR-015, Q-008; M3-11): the adapter's free slots for a
// doctor, and PatientSearch inside ONE clinic. Both go through the connection's pacer (one call at a time, two a second,
// polls and writes share it) and both leave the transaction of the caller out of the network call. They are services for
// the callers that need them (the assistant, the import): no route here, because the staff availability route keeps
// answering 422 on a Unite Location (decided in M2).
//
// The consume-once money endpoint is not reachable from here or anywhere in the adapter (05e §13).
import type { Clock } from '../clock/index.ts';
import type { Database } from '../db/index.ts';
import { sql } from '../db/index.ts';
import { parseZonedTime } from './adapter.ts';
import type { UniteApi } from './api.ts';
import { PacerBusy } from './poll.ts';
import type { UnitePatient } from './types.ts';

const LEASE_MS = 35_000;
const SPIN_MS = 100;
const SPIN_FOR_MS = 3_000;

export interface QueryDeps {
  db: Database;
  clock: Clock;
  /** the gap between two calls of one connection (default 500 ms: two a second, PADR-022) */
  pacerGapMs?: number;
  /** how long a busy pacer is waited for before PacerBusy (default 3 s) */
  waitMs?: number;
}

/** Take the connection's pacer, call, release. Waits a few seconds for a busy pacer, then gives up (PacerBusy). */
export async function withPacedCall<T>(
  deps: QueryDeps,
  tenantId: string,
  connectionId: string,
  call: () => Promise<T>,
): Promise<T> {
  const gap = deps.pacerGapMs ?? 500;
  const started = Date.now();
  for (;;) {
    const at = deps.clock.now();
    const got = await deps.db.withTenant(tenantId, async (tx) => {
      const r = await sql`
        update platform.unite_connection
           set pacer_lease_until = ${new Date(at.getTime() + LEASE_MS)}, pacer_next_call_at = ${new Date(at.getTime() + gap)}
         where id = ${connectionId} and state = 'active'
           and (pacer_lease_until is null or pacer_lease_until <= ${at})
           and (pacer_next_call_at is null or pacer_next_call_at <= ${at})
        returning id`.execute(tx.db);
      return r.rows.length > 0;
    });
    if (got) break;
    if (Date.now() - started > (deps.waitMs ?? SPIN_FOR_MS)) throw new PacerBusy();
    await new Promise((resolve) => setTimeout(resolve, SPIN_MS));
  }
  try {
    return await call();
  } finally {
    const at = deps.clock.now();
    await deps.db.withTenant(tenantId, (tx) =>
      sql`update platform.unite_connection
             set pacer_lease_until = null, pacer_next_call_at = ${new Date(at.getTime() + gap)}
           where id = ${connectionId}`.execute(tx.db),
    );
  }
}

export interface ExternalSlot {
  doctorId: string;
  startsAt: Date;
  endsAt: Date;
}

/** Free slots for one doctor of one clinic from a date (the vendor answers a seven-day window), as UTC instants. */
export async function listExternalSlots(
  deps: QueryDeps,
  api: UniteApi,
  q: {
    tenantId: string;
    connectionId: string;
    clinicId: string;
    doctorId: string;
    fromDate: string;
    timeZone: string;
  },
): Promise<ExternalSlot[]> {
  const slots = await withPacedCall(deps, q.tenantId, q.connectionId, () =>
    api.getAvailableSlots(q.clinicId, q.doctorId, q.fromDate),
  );
  const out: ExternalSlot[] = [];
  for (const s of slots) {
    const startsAt = parseZonedTime(s.StartTime, q.timeZone);
    const endsAt = parseZonedTime(s.EndTime, q.timeZone);
    // a slot whose times cannot be read is left out, never guessed
    if (startsAt && endsAt && endsAt > startsAt && s.DoctorId === q.doctorId)
      out.push({ doctorId: s.DoctorId, startsAt, endsAt });
  }
  return out;
}

/** PatientSearch inside ONE clinic by PIN or search string. The vendor cannot list a clinic's patients (Q-008). */
export async function searchExternalPatients(
  deps: QueryDeps,
  api: UniteApi,
  q: { tenantId: string; connectionId: string; clinicId: string } & (
    | { pin: string }
    | { searchString: string }
  ),
): Promise<UnitePatient[]> {
  const query =
    'pin' in q
      ? { clinicId: q.clinicId, pin: q.pin }
      : { clinicId: q.clinicId, searchString: q.searchString };
  const found = await withPacedCall(deps, q.tenantId, q.connectionId, () => api.patientSearch(query));
  // belt and braces: nothing from another clinic is ever returned, whatever the client did
  return found.filter((p) => p.ClinicId === q.clinicId);
}
