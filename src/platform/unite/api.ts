// The one Unite interface (PADR-046, 047; PADR-079). Everything the platform does to Unite goes through `UniteApi`:
// the simulator (tests and development) and the HTTP client (M3-04) implement it, and a contract suite runs against
// both. No code outside `src/platform/unite` names a Unite endpoint, and no live endpoint is ever called from tests.
//
// The Finance endpoint is NOT part of this interface (05e §13: consume-once, owner decision Q-055). The simulator
// has its own `consumeFinanceData` for the shape only.
import type {
  AuthToken,
  ListOptions,
  PatientQuery,
  UniteAppointment,
  UniteClinic,
  UniteDoctor,
  UnitePatient,
  UniteSlot,
} from './types.ts';

export interface UniteApi {
  /** Authorise, or refresh with the refresh token. Rejects with `UniteAuthError` when the credential is refused. */
  authenticate(refreshToken?: string): Promise<AuthToken>;
  getClinics(): Promise<UniteClinic[]>;
  getDoctors(clinicId: string): Promise<UniteDoctor[]>;
  /**
   * ONE of the vendor's two lists for one window of one clinic: the live list (default) or, with `cancelled: true`,
   * the cancelled list. A complete snapshot is both (see `readBothLists`); each call is one paced call, so the caller
   * paces them. Times are zone-less local strings `YYYY-MM-DD HH:mm`; the HTTP client converts the vendor's
   * dd-MM-yyyy HH:mm, and the vendor takes whole days only.
   */
  getAllAppointments(
    clinicId: string,
    from: string,
    to: string,
    opts?: ListOptions,
  ): Promise<UniteAppointment[]>;
  /** Free slots for one doctor from a date (the vendor answers a 7-day window). */
  getAvailableSlots(clinicId: string, doctorId: string, fromDate: string): Promise<UniteSlot[]>;
  /** Patients of ONE clinic only. */
  patientSearch(query: PatientQuery): Promise<UnitePatient[]>;
  /** Returns the vendor's appointment id; the response carries no PIN (the next poll learns it). */
  createAppointment(clinicId: string, appt: Omit<UniteAppointment, 'AppointmentId'>): Promise<string>;
  /**
   * Returns nothing on purpose: after ANY write the caller re-reads the appointment (PADR-047 fresh-read protocol) and
   * decides from that; an answer that lacks the record must never turn an applied write into a failure.
   */
  rescheduleAppointment(
    appointmentId: string,
    changes: Partial<Pick<UniteAppointment, 'StartTime' | 'EndTime' | 'DoctorId'>>,
    /** the record as freshly read: the vendor's update is a full update, so the HTTP client builds the body from it */
    current?: UniteAppointment,
  ): Promise<void>;
  updateAppointmentStatus(appointmentId: string, statusCode: string): Promise<void>;
}

/** All a snapshot needs. The restore's read gets nothing else, so it cannot write to Unite (M12-02b). */
export type UniteReader = Pick<UniteApi, 'getAllAppointments'>;

/**
 * Both lists of one window, merged by appointment id (a repeated id is one appointment). `call` wraps each read
 * (the poll and the write runner pass their pacer here); a failure of either read fails the whole window, so a
 * window is never half-read. The live list is read first.
 */
export async function readBothLists(
  api: UniteReader,
  clinicId: string,
  from: string,
  to: string,
  call: <T>(read: () => Promise<T>) => Promise<T> = (read) => read(),
): Promise<UniteAppointment[]> {
  const live = await call(() => api.getAllAppointments(clinicId, from, to));
  const cancelled = await call(() => api.getAllAppointments(clinicId, from, to, { cancelled: true }));
  const byId = new Map<string, UniteAppointment>();
  for (const a of [...live, ...cancelled]) byId.set(a.AppointmentId, a);
  return [...byId.values()];
}
