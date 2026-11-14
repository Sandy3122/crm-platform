// The one Unite interface (PADR-046, 047; PADR-079). Everything the platform does to Unite goes through `UniteApi`:
// the simulator (tests and development) and the HTTP client (M3-04) implement it, and a contract suite runs against
// both. No code outside `src/platform/unite` names a Unite endpoint, and no live endpoint is ever called from tests.
//
// The Finance endpoint is NOT part of this interface (05e §13: consume-once, owner decision Q-055). The simulator
// has its own `consumeFinanceData` for the shape only.
import type {
  AuthToken,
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
  /** One window of one clinic. Times are zone-less local strings `YYYY-MM-DD HH:mm`; the HTTP client converts the vendor's dd-MM-yyyy HH:mm. */
  getAllAppointments(clinicId: string, from: string, to: string): Promise<UniteAppointment[]>;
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
