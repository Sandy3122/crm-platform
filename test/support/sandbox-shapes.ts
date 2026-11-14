// Synthetic answers shaped EXACTLY like the Unite sandbox's (field names, types and patterns from
// docs/status/UNITE-CONTRACT-GAPS.md, checked against the sandbox on 2026-11-14), with INVENTED values.
// Nothing here is a real patient, doctor, clinic or number. The local fake builds every answer from these functions and
// the contract tests read them too, so the shape the client is tested against is written down in one place.
//
// The names are written out literally on purpose (not taken from the client's WIRE table): a client that drifts from the
// wire shape must fail against these, instead of agreeing with itself.
import type { UniteAppointment, UniteClinic, UnitePatient } from '../../src/platform/unite/index.ts';

/** `2026-07-04 09:30` → `04-07-2026 09:30` (the vendor's appointment times) */
export const wireDateTime = (local: string): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(local);
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}:${m[5]}` : local;
};

/** `04-07-2026 09:30` → `2026-07-04 09:30` */
export const localDateTime = (wire: string): string => {
  const m = /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2})$/.exec(wire);
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}:${m[5]}` : wire;
};

/** `04-07-2026` → `2026-07-04` (the list takes whole days) */
export const localDate = (wire: string): string => {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(wire);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : wire;
};

/** Country codes of one, two and three digits; the vendor writes `971-123456789` (code, dash, number). */
const CODES = ['971', '966', '974', '973', '968', '965', '91', '44', '1'];

/** `+971123456789` → `971-123456789`. A number that is not E.164 is sent as it is (the vendor holds odd values too). */
export const vendorMobile = (e164: string): string => {
  const digits = e164.replace(/\D/g, '');
  if (!e164.startsWith('+') || digits.length < 8) return e164;
  const code = CODES.find((c) => digits.startsWith(c)) ?? digits.slice(0, 2);
  return `${code}-${digits.slice(code.length)}`;
};

/** A PIN or an id the vendor types as a number when it is one. */
export const vendorNumber = (id: string): string | number => (/^\d{1,15}$/.test(id) ? Number(id) : id);

/** A list row. `doctor_id` is null for an appointment without a doctor; `modifieddatetime` is the text `NULL` when unset. */
export function appointmentRow(
  a: UniteAppointment,
  over: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    appointmentid: vendorNumber(a.AppointmentId),
    status: a.StatusCode,
    statusdescription: 'described by the vendor',
    appointmentstarttime: wireDateTime(a.StartTime),
    appointmentendtime: wireDateTime(a.EndTime),
    remarks: '',
    clinicname: 'Unite Clinic',
    clinic_id: a.ClinicId,
    doctorname: a.DoctorId === 'UNASSIGNED' ? null : 'Dr Fake',
    doctor_id: a.DoctorId === 'UNASSIGNED' ? null : a.DoctorId,
    patientfullname: a.PatientName,
    patientmobilephone: vendorMobile(a.PatientMobile),
    nationality: 'Nowhere',
    patientpin: vendorNumber(a.PatientPIN),
    createdby: 'support',
    createddatetime: '01-01-2026 08:00',
    modifiedby: null,
    modifieddatetime: 'NULL',
    ...over,
  };
}

/** A PatientSearch row (camelCase, unlike the list). */
export function patientRow(p: UnitePatient): Record<string, unknown> {
  const parts = p.Name.trim().split(/\s+/);
  const last = parts.length > 1 ? (parts.pop() as string) : '';
  return {
    patientPin: vendorNumber(p.PIN),
    firstName: p.FirstName ?? parts.join(' '),
    middleName: p.MiddleName ?? '',
    lastName: p.LastName ?? last,
    gender: p.Gender === 'M' || p.Gender === 'F' ? p.Gender : 'F',
    mobileNo: vendorMobile(p.Mobile),
    emailId: null,
    dob: p.DateOfBirth ? `${p.DateOfBirth}T00:00:00` : null,
    photoType: null,
    photoId: null,
    nationality: '',
    city: '',
    state: '',
  };
}

export const clinicRow = (c: UniteClinic): Record<string, unknown> => ({
  clinic_id: c.ClinicId,
  name: c.Name,
});

/** `{ Status: "Success", Message: "", Data }` */
export const successBody = (data: unknown): Record<string, unknown> => ({
  Status: 'Success',
  Message: '',
  Data: data,
});

/** A refused request comes as HTTP 200 with `Status` `Failed` or `Exception` (the sandbox does both). */
export const refusedBody = (status: 'Failed' | 'Exception' = 'Exception'): Record<string, unknown> => ({
  Status: status,
  Message: 'a vendor sentence that could name Ada Test',
  Data: null,
});

/** A JWT-shaped token that names its environment (`TEST` for the sandbox) and carries an `exp`. */
export function fakeJwt(environment: string, exp = 4_102_444_800): string {
  const claims = Buffer.from(
    JSON.stringify({ jti: 'x', Id: 1, mappingId: 2, moduleName: 'Appointment', environment, exp }),
  ).toString('base64url');
  return `eyJhbGciOiJIUzI1NiJ9.${claims}.sig`;
}

/** The authorize answer: `expires_in` is in MINUTES. */
export const authorizeBody = (accessToken: string, refreshToken: string, expiresIn = 240) =>
  successBody({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: expiresIn,
    refresh_token: refreshToken,
    modules: 'Appointment',
  });

/** The slots answer: `Data` is `{ "YYYY-MM-DD": ["09:00 AM", ...] }`, start times only. */
export const slotsBody = (byDay: Record<string, string[]>) => successBody(byDay);
