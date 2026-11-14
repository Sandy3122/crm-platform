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
  opts: { appId?: string; appKey?: string; expiresIn?: number } = {},
): FakeUnite {
  const appId = opts.appId ?? 'test-app';
  const appKey = opts.appKey ?? 'test-key';
  const expiresIn = opts.expiresIn ?? 240 * 60;
  let access = '';
  const calls: string[] = [];
  const reject = new Map<string, number>();

  const issue = (refresh?: string): Response => {
    try {
      const t = sim.authenticate(refresh);
      access = t.accessToken;
      return ok({ access_token: t.accessToken, refresh_token: t.refreshToken, expires_in: expiresIn });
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
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, string>) : {};

    if (path === '/gateway/authorize') {
      if (q('app_id') !== appId || q('app_key') !== appKey)
        return json({ Status: 'Failed', Message: 'bad key' }, 401);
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
          return ok(sim.getClinics().map((c) => ({ clinicid: c.ClinicId, clinicname: c.Name })));
        case '/gateway/getdoctors':
          return ok(
            sim.getDoctors(q('clinic_id')).map((d) => ({ doctorid: d.DoctorId, doctorname: d.Name })),
          );
        case '/gateway/getallappointments': {
          const rows = sim.getAllAppointments(
            q('clinic_id'),
            fromWire(q('from_date')),
            fromWire(q('to_date')),
          );
          return ok(
            rows.map((a) => ({
              appointmentid: a.AppointmentId,
              clinicid: a.ClinicId,
              doctorid: a.DoctorId,
              patientpin: a.PatientPIN,
              patientname: a.PatientName,
              patientmobile: a.PatientMobile,
              starttime: toWire(a.StartTime),
              endtime: toWire(a.EndTime),
              status: a.StatusCode,
              visittype: a.VisitType,
              createddatetime: '01-01-2026 08:00',
              modifieddatetime: 'NULL', // the vendor sometimes sends the string "NULL"
            })),
          );
        }
        case '/gateway/getavailableslots':
          return ok(
            sim.getAvailableSlots(q('clinic_id'), q('doctor_id'), q('date')).map((s) => {
              const t = (local: string) => {
                const [day, hm] = local.split(' ') as [string, string];
                const h = Number(hm.slice(0, 2));
                const h12 = h % 12 === 0 ? 12 : h % 12;
                return {
                  day,
                  time: `${String(h12).padStart(2, '0')}:${hm.slice(3)} ${h >= 12 ? 'PM' : 'AM'}`,
                };
              };
              return { date: t(s.StartTime).day, starttime: t(s.StartTime).time, endtime: t(s.EndTime).time };
            }),
          );
        case '/gateway/PatientSearch': {
          const query = q('pam_pin')
            ? { clinicId: q('clinic_id'), pin: q('pam_pin') }
            : { clinicId: q('clinic_id'), searchString: q('searchString') };
          return ok(
            sim.patientSearch(query).map((p) => ({
              pam_pin: p.PIN,
              patientname: p.Name,
              mobile: p.Mobile,
              dateofbirth: p.DateOfBirth,
            })),
          );
        }
        case '/gateway/createappointment': {
          const id = sim.createAppointment(body.clinicid as string, {
            ClinicId: body.clinicid as string,
            DoctorId: body.doctorid as string,
            PatientPIN: body.patientpin as string,
            PatientName: body.patientname as string,
            PatientMobile: body.patientmobile as string,
            StartTime: fromWire(body.starttime as string),
            EndTime: fromWire(body.endtime as string),
            StatusCode: body.status as string,
            VisitType: body.visittype as string,
          });
          return ok({ appointmentid: id, status: 'Success' }); // no PIN in the answer
        }
        case '/gateway/updateappointment': {
          sim.rescheduleAppointment(body.appointmentid as string, {
            ...(body.starttime ? { StartTime: fromWire(body.starttime) } : {}),
            ...(body.endtime ? { EndTime: fromWire(body.endtime) } : {}),
            ...(body.doctorid ? { DoctorId: body.doctorid } : {}),
          });
          return ok({ status: 'Success' }); // no record in the answer: the caller re-reads
        }
        case '/gateway/updateappointmentstatus':
          sim.updateAppointmentStatus(body.appointmentid as string, body.status as string);
          return ok({ status: 'Success' });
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
