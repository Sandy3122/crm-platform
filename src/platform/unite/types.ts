// Unite EMR adapter types (PADR-046, 047, 006).

/** A single appointment as returned by Unite's getallappointments endpoint. */
export interface UniteAppointment {
  AppointmentId: string;
  ClinicId: string;
  DoctorId: string;
  PatientPIN: string;
  PatientName: string;
  PatientMobile: string;
  StartTime: string; // zone-less, e.g. "2026-06-02 09:00"
  EndTime: string;
  StatusCode: string; // APH = attended, CVI = cancelled, ACF = confirmed, ... (PADR-027: ./status.ts)
  VisitType: string;
  /** the vendor's own date strings as received (dd-MM-yyyy HH:mm); kept beside the parsed times (PADR-046) */
  RawStartTime?: string;
  RawEndTime?: string;
}

/** Fingerprint of an appointment for snapshot diffing (PADR-046): hash of the fields that matter. */
export interface AppointmentFingerprint {
  appointmentId: string;
  hash: string;
}

/** The doctor id of an appointment the EMR holds without a doctor (the list's `doctor_id` is null for these). */
export const UNASSIGNED_DOCTOR = 'UNASSIGNED';

/**
 * Which of the vendor's two appointment lists one call reads (sandbox, 2026-11-14): the default list leaves cancelled
 * appointments out; `include_cancelled_appointment=true` returns ONLY the cancelled ones.
 */
export interface ListOptions {
  /** true: the cancelled list; omitted or false: the live list */
  cancelled?: boolean;
}

/** The vendor behaviours (Stage 11 notes, PADR-046:344, 047:372; settled by the sandbox, UNITE-CONTRACT-GAPS L4). */
export interface SimulatorMode {
  /**
   * cvi (the real behaviour): a cancelled appointment leaves the live list and appears, status CVI, in the cancelled
   * list. vanish (a FAULT, kept only to test the absence rules): it appears in neither list.
   */
  cancelledBehaviour: 'cvi' | 'vanish';
  /** partial: only changed fields are applied; full: the full record must be sent on update */
  updateBehaviour: 'partial' | 'full';
}

/** A fault the simulator can inject into a single call. */
export type FaultKind =
  | 'timeout'
  /** the vendor applied the write, then the answer was lost (the caller sees the same timeout) */
  | 'timeout_after_apply'
  | 'partial_response'
  | 'malformed_date'
  | 'unknown_status'
  | 'oversized'
  | 'mass_delete'
  | 'auth_failure'
  | 'shape_error'
  /** the vendor answers HTTP 200 with `Status: "Exception"` or `"Failed"`: a refused request, not a broken one */
  | 'request_refused';

/** Connection health state (PADR-046:327). */
export interface ConnectionHealth {
  status: 'healthy' | 'unhealthy' | 'paused';
  lastRefreshAt: Date | null;
  consecutiveFailures: number;
}

/** An external write operation record (PADR-047:350). */
export type OperationState = 'pending' | 'submitting' | 'applied' | 'outcome_unknown' | 'needs_attention';

/** Auth token returned by the Unite simulator. */
export interface AuthToken {
  accessToken: string;
  expiresIn: number; // seconds
  refreshToken: string;
}

/** The result of diffing two snapshots. */
export interface SnapshotDiff {
  added: UniteAppointment[];
  changed: Array<{ previous: UniteAppointment; current: UniteAppointment }>;
  missing: UniteAppointment[];
  unchanged: UniteAppointment[];
}

/** Rebook match result (PADR-046:322). */
export interface RebookMatch {
  strength: 'strong' | 'weak';
  cancelledId: string;
  createdId: string;
  samePIN: boolean;
  sameLocation: boolean;
  withinWindow: boolean;
}

/** A clinic of a Unite facility (getclinics). */
export interface UniteClinic {
  ClinicId: string;
  Name: string;
}

/** A doctor of one clinic (getdoctors). */
export interface UniteDoctor {
  DoctorId: string;
  ClinicId: string;
  Name: string;
}

/** A free slot from the available-slots call (zone-less local times, like appointments). */
export interface UniteSlot {
  DoctorId: string;
  StartTime: string;
  EndTime: string;
}

/** A patient from PatientSearch. The PIN is unique within its clinic, never across clinics (PADR-015). */
export interface UnitePatient {
  PIN: string;
  ClinicId: string;
  Name: string;
  Mobile: string;
  DateOfBirth: string | null;
  /** the EMR's own name parts and gender (M, F or U): what a full appointment update sends back unchanged */
  FirstName?: string;
  MiddleName?: string;
  LastName?: string;
  Gender?: string;
}

/** PatientSearch needs the clinic and one of a PIN or a search string (07_CRM_RESEARCH R-001). */
export type PatientQuery = { clinicId: string; pin: string } | { clinicId: string; searchString: string };
