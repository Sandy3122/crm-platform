// A local fake of the Unite HTTP API for tests (M3-04): a `fetch` that speaks the wire format and is backed by the
// UniteSimulator. It is written with its OWN literal field names, not the client's `WIRE` table, so a client that
// drifts from the wire shape fails here instead of agreeing with itself. No network is ever opened.
import {
  UniteAuthError,
  UniteOversizedError,
  UnitePartialResponseError,
  UniteShapeError,
  type UniteSimulator,
  UniteTimeoutError,
} from '../../src/platform/unite/index.ts';

const toWire = (local: string): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(local);
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}:${m[5]}` : local;
};
const fromWire = (wire: string): string => {
  const m = /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2})$/.exec(wire);
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}:${m[5]}` : wire;
};
/** `04-07-2024` → `2024-07-04` (the list takes dates only) */
const dateFromWire = (wire: string): string => {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(wire);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : wire;
};
const addMinutes = (local: string, minutes: number): string =>
  new Date(Date.parse(`${local.replace(' ', 'T')}:00Z`) + minutes * 60_000)
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ');
const vendorId = (id: string): string | number => (/^\d{1,15}$/.test(id) ? Number(id) : id);
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (data: unknown) => json({ Status: 'Success', Message: '', Data: data });

export interface FakeUnite {
  fetch: typeof fetch;
  /** every request, as `METHOD /path` (never the query: it carries credentials) */
  calls: string[];
  /** how many times each path was called */
  count(path: string): number;
  /** make the next N calls to a path answer HTTP 401 */
  reject401(path: string, times: number): void;
}

export function fakeUnite(
  sim: UniteSimulator,
  opts: {
    appId?: string;
    appKey?: string;
    initialToken?: string;
    expiresIn?: number;
    /** what the token's `environment` claim says (the sandbox says TEST) */
    environment?: string;
  } = {},
): FakeUnite {
  const appId = opts.appId ?? 'test-app';
  const appKey = opts.appKey ?? 'test-key';
  const expiresIn = opts.expiresIn ?? 240; // MINUTES, as in the vendor document
  let access = '';
  const calls: string[] = [];
  const reject = new Map<string, number>();

  const issue = (refresh?: string): Response => {
    try {
      const t = sim.authenticate(refresh);
      // a JWT like the vendor's: it names its environment (TEST for the sandbox) and a lifetime in its exp claim
      const claims = Buffer.from(
        JSON.stringify({ jti: t.accessToken, environment: opts.environment ?? 'TEST', exp: 4_102_444_800 }),
      ).toString('base64url');
      access = `eyJhbGciOiJIUzI1NiJ9.${claims}.sig`;
      return ok({
        access_token: access,
        refresh_token: t.refreshToken,
        expires_in: expiresIn,
        modules: 'Appointment',
      });
    } catch (e) {
      if (e instanceof UniteAuthError)
        return json({ Status: 'Failed', Message: 'patient Ada Test refused' }, 401);
      throw e;
    }
  };

  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = url.pathname;
    calls.push(`${method} ${path}`);
    const q = (k: string) => url.searchParams.get(k) ?? '';
    const headers = new Headers(init?.headers);
    const bearer = headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (path === '/gateway/authorize') {
      if (q('app_id') !== appId || q('app_key') !== appKey)
        return json({ Status: 'Failed', Message: 'bad key' }, 401);
      // the document's first token: when the fake is configured with one, authorize needs it as the bearer
      if (opts.initialToken !== undefined && bearer !== opts.initialToken)
        return json({ Status: 'Failed', Message: 'Invalid Token' }, 401);
      return issue();
    }
    if (path === '/gateway/refreshtoken') {
      if (body.app_id !== appId || body.app_key !== appKey)
        return json({ Status: 'Failed', Message: 'bad key' }, 401);
      return issue(bearer);
    }
    const left = reject.get(path) ?? 0;
    if (left > 0) {
      reject.set(path, left - 1);
      return json({ Status: 'Failed', Message: 'expired' }, 401);
    }
    if (bearer !== access || access === '') return json({ Status: 'Failed', Message: 'expired' }, 401);

    try {
      switch (path) {
        case '/gateway/getclinics':
          return ok(sim.getClinics().map((c) => ({ clinic_id: c.ClinicId, name: c.Name })));
        case '/gateway/getdoctors': {
          // no clinic parameter: every doctor lists the clinics they work at
          const byDoctor = new Map<string, { doctor_id: string; name: string; clinics: string[] }>();
          for (const c of sim.getClinics())
            for (const d of sim.getDoctors(c.ClinicId)) {
              const row = byDoctor.get(d.DoctorId) ?? { doctor_id: d.DoctorId, name: d.Name, clinics: [] };
              row.clinics.push(c.ClinicId);
              byDoctor.set(d.DoctorId, row);
            }
          return ok([...byDoctor.values()]);
        }
        case '/gateway/getallappointments': {
          const rows = sim.getAllAppointments(
            q('clinic_id'),
            `${dateFromWire(q('from_date'))} 00:00`,
            `${dateFromWire(q('to_date'))} 23:59`,
          );
          // the default list leaves cancelled appointments out; include_cancelled_appointment=true returns ONLY those
          const cancelledOnly = q('include_cancelled_appointment') === 'true';
          return ok(
            rows
              .filter((a) => (a.StatusCode === 'CVI') === cancelledOnly)
              .map((a) => ({
                appointmentid: vendorId(a.AppointmentId),
                status: a.StatusCode,
                statusdescription: 'described by the vendor',
                appointmentstarttime: toWire(a.StartTime),
                appointmentendtime: toWire(a.EndTime),
                remarks: '',
                clinicname: 'Unite Clinic',
                clinic_id: a.ClinicId,
                doctorname: 'Dr Fake',
                doctor_id: a.DoctorId,
                patientfullname: a.PatientName,
                patientmobilephone: a.PatientMobile,
                patientpin: /^\d{1,15}$/.test(a.PatientPIN) ? Number(a.PatientPIN) : a.PatientPIN,
                nationality: 'Nowhere',
                createdby: 'support',
                createddatetime: '01-01-2026 08:00',
                modifiedby: null,
                modifieddatetime: 'NULL', // the vendor sends the string "NULL"
              })),
          );
        }
        case '/gateway/available-slots': {
          // Data is { "YYYY-MM-DD": ["09:00 AM", ...] } for seven days, start times only
          const byDay: Record<string, string[]> = {};
          for (const s of sim.getAvailableSlots(q('clinic_id'), q('doctor_id'), dateFromWire(q('date')))) {
            const [day, hm] = s.StartTime.split(' ') as [string, string];
            const h = Number(hm.slice(0, 2));
            const h12 = h % 12 === 0 ? 12 : h % 12;
            const list = byDay[day] ?? [];
            byDay[day] = list;
            list.push(`${String(h12).padStart(2, '0')}:${hm.slice(3)} ${h >= 12 ? 'PM' : 'AM'}`);
          }
          return ok(byDay);
        }
        case '/gateway/PatientSearch': {
          const query = q('pam_pin')
            ? { clinicId: q('clinic_id'), pin: q('pam_pin') }
            : { clinicId: q('clinic_id'), searchString: q('searchString') };
          return ok(
            sim.patientSearch(query).map((p) => {
              const parts = p.Name.trim().split(/\s+/);
              const last = parts.length > 1 ? (parts.pop() as string) : '';
              const mobile = p.Mobile.replace(/\D/g, '');
              return {
                patientPin: /^\d{1,15}$/.test(p.PIN) ? Number(p.PIN) : p.PIN,
                firstName: parts.join(' '),
                middleName: '',
                lastName: last,
                gender: 'F',
                mobileNo: mobile ? `${mobile.slice(0, 3)}-${mobile.slice(3)}` : '',
                emailId: null,
                dob: p.DateOfBirth ? `${p.DateOfBirth}T00:00:00` : null,
                photoType: null,
                photoId: null,
                nationality: '',
                city: '',
                state: '',
              };
            }),
          );
        }
        case '/gateway/createappointment': {
          // the document's body: no PIN, no end time, no status. Unite finds the patient by mobile, or makes a new one.
          const mobile = `+${String(body.mobileno).replace(/\D/g, '')}`;
          const known = sim
            .getAllAppointments(String(body.clinicid), '2000-01-01 00:00', '2100-01-01 00:00')
            .find((a) => a.PatientMobile.replace(/\D/g, '') === mobile.replace(/\D/g, ''));
          const start = fromWire(body.startdatetime as string);
          const id = sim.createAppointment(body.clinicid as string, {
            ClinicId: body.clinicid as string,
            DoctorId: body.doctorid as string,
            PatientPIN: known?.PatientPIN ?? `NEW-${calls.length}`,
            PatientName: `${body.firstname} ${body.lastname}`,
            PatientMobile: mobile,
            StartTime: start,
            EndTime: addMinutes(start, Number(body.duration)),
            StatusCode: 'AAC',
            VisitType: '',
          });
          return ok({ appointmentid: vendorId(id), appointmentstatus: 'AAC' }); // no PIN in the answer
        }
        case '/gateway/updateappointment': {
          // a FULL update: the patient, clinic, doctor, start and duration are all sent
          const start = fromWire(body.startdatetime as string);
          sim.rescheduleAppointment(String(body.appointmentid), {
            StartTime: start,
            EndTime: addMinutes(start, Number(body.duration)),
            DoctorId: body.doctorid as string,
          });
          return ok({ appointmentid: body.appointmentid, appointmentstatus: 'AAC' });
        }
        case '/gateway/updateappointmentstatus':
          sim.updateAppointmentStatus(String(body.appointmentid), body.appointmentstatus as string);
          return ok({ appointmentid: body.appointmentid, appointmentstatus: body.appointmentstatus });
        default:
          return json({ Status: 'Failed', Message: 'no such endpoint' }, 404);
      }
    } catch (e) {
      if (e instanceof UniteTimeoutError) throw new DOMException('timed out', 'TimeoutError');
      if (e instanceof UniteAuthError) return json({ Status: 'Failed', Message: 'expired' }, 401);
      if (e instanceof UniteShapeError) return json({ unexpected: 'shape' });
      if (e instanceof UnitePartialResponseError)
        return new Response('{"Status":"Success","Data":[{"appoint', { status: 200 });
      if (e instanceof UniteOversizedError)
        return ok(Array.from({ length: 2_001 }, (_, i) => ({ appointmentid: String(i) })));
      throw e;
    }
  };

  return {
    fetch: handler as typeof fetch,
    calls,
    count: (path) => calls.filter((c) => c.endsWith(` ${path}`)).length,
    reject401: (path, times) => reject.set(path, times),
  };
}
