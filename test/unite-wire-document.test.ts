// The HTTP client against the vendor's OWN sample bodies (Appointment Integration API v0.0.5, 17 May 2025; docs/unite-conversations).
// No fake that shares our field names: every answer below is the document's sample, copied. A drift from the
// document (or a wrong guess about it) fails here. Synthetic data only; no network is opened.
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import {
  createUniteHttpApi,
  type UniteApi,
  UniteAuthError,
  UniteShapeError,
} from '../src/platform/unite/index.ts';

const BASE = 'https://unite.sandbox.invalid';

interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  bearer: string;
  body: Record<string, unknown> | null;
}

const ok = (data: unknown) => new Response(JSON.stringify({ Status: 'Success', Message: '', Data: data }));
const jwt = (exp: number) =>
  `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.sig`;

async function setup(
  answers: Record<string, () => Response>,
  cred: Record<string, string> = { app_id: 'APP-1', app_key: 'KEY-1', initial_token: 'AT-initial' },
): Promise<{ api: UniteApi; seen: Seen[]; clock: TestClock }> {
  const secrets = new InMemorySecretStore();
  const credentialRef = await secrets.put('unite_connection', JSON.stringify(cred));
  const clock = new TestClock('2026-06-01T08:00:00Z');
  const seen: Seen[] = [];
  const api = createUniteHttpApi({
    baseUrl: BASE,
    credentialRef,
    secrets,
    clock,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      seen.push({
        method: init?.method ?? 'GET',
        path: u.pathname,
        query: Object.fromEntries(u.searchParams),
        bearer: new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '',
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
      });
      const answer = answers[u.pathname.toLowerCase()];
      if (!answer) return new Response('{"Status":"Failed","Message":"no such endpoint"}', { status: 404 });
      return answer();
    }) as typeof fetch,
  });
  return { api, seen, clock };
}

const authorize =
  (expiresIn = 240, token = 'eyJ.access.1') =>
  () =>
    ok({ access_token: token, token_type: 'Bearer', expires_in: expiresIn, refresh_token: 'eyJ.refresh.1' });

describe('authorization (document 2)', () => {
  it('the vendor-issued first token is the bearer of the authorize call; the keys go in the query', async () => {
    const { api, seen } = await setup({ '/gateway/authorize': authorize() });
    await api.authenticate();
    expect(seen[0]).toMatchObject({
      method: 'GET',
      path: '/gateway/authorize',
      query: { app_id: 'APP-1', app_key: 'KEY-1' },
      bearer: 'AT-initial',
    });
  });

  it('without a first token nothing is invented: authorize is sent with no bearer', async () => {
    const { api, seen } = await setup({ '/gateway/authorize': authorize() }, { app_id: 'a', app_key: 'k' });
    await api.authenticate();
    expect(seen[0]?.bearer).toBe('');
  });

  it('expires_in is MINUTES: a 240-minute token is not refreshed after 30 minutes, but is after 200', async () => {
    const { api, seen, clock } = await setup({
      '/gateway/authorize': authorize(240),
      '/gateway/refreshtoken': authorize(240, 'eyJ.access.2'),
      '/gateway/getclinics': () => ok([{ clinic_id: 'DHA-H-44JKWE', name: 'Unite Clinic 1' }]),
    });
    await api.getClinics();
    clock.advance(30 * 60_000);
    await api.getClinics();
    expect(seen.filter((s) => s.path === '/gateway/refreshtoken')).toHaveLength(0);
    clock.advance(200 * 60_000);
    await api.getClinics();
    const refresh = seen.find((s) => s.path === '/gateway/refreshtoken');
    // the refresh token is the bearer; the body carries the keys and the expired access token (document 2.2)
    expect(refresh).toMatchObject({
      method: 'POST',
      bearer: 'eyJ.refresh.1',
      body: { app_id: 'APP-1', app_key: 'KEY-1', token: 'eyJ.access.1' },
    });
  });

  it("the token's own exp wins when it is shorter than expires_in", async () => {
    const exp = Math.floor(Date.parse('2026-06-01T08:00:00Z') / 1000) + 10 * 60; // ten minutes
    const { api, seen, clock } = await setup({
      '/gateway/authorize': authorize(240, jwt(exp)),
      '/gateway/refreshtoken': authorize(240, jwt(exp + 3600)),
      '/gateway/getclinics': () => ok([]),
    });
    await api.getClinics();
    clock.advance(9 * 60_000); // past 80% of ten minutes
    await api.getClinics();
    expect(seen.filter((s) => s.path === '/gateway/refreshtoken')).toHaveLength(1);
  });

  it('"Status": "Failed" with an invalid key is an auth error', async () => {
    const { api } = await setup({
      '/gateway/authorize': () =>
        new Response(JSON.stringify({ Status: 'Failed', Message: 'App ID or App Key Invalid', Data: '' }), {
          status: 401,
        }),
    });
    await expect(api.authenticate()).rejects.toBeInstanceOf(UniteAuthError);
  });
});

describe('reads (documents 3, 4, 5, 7.4)', () => {
  it('clinics and doctors: the doctor call has no clinic parameter, the filter is ours', async () => {
    const { api, seen } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/getclinics': () =>
        ok([
          { clinic_id: 'DHA-H-44JKWE', name: 'Unite Clinic 1' },
          { clinic_id: 'DHA-H-7WF788', name: 'Unite Clinic 2' },
        ]),
      '/gateway/getdoctors': () =>
        ok([
          { doctor_id: 'DHA-REW688', name: 'Dr Ravichandran V', clinics: ['DHA-H-44JKWE'] },
          { doctor_id: 'DHA-487KJGG', name: 'Dr. George', clinics: ['DHA-H-44JKWE', 'DHA-H-7WF788'] },
        ]),
    });
    expect(await api.getClinics()).toEqual([
      { ClinicId: 'DHA-H-44JKWE', Name: 'Unite Clinic 1' },
      { ClinicId: 'DHA-H-7WF788', Name: 'Unite Clinic 2' },
    ]);
    const second = await api.getDoctors('DHA-H-7WF788');
    expect(second).toEqual([{ DoctorId: 'DHA-487KJGG', ClinicId: 'DHA-H-7WF788', Name: 'Dr. George' }]);
    expect((await api.getDoctors('DHA-H-44JKWE')).map((d) => d.DoctorId)).toEqual([
      'DHA-REW688',
      'DHA-487KJGG',
    ]);
    expect(seen.find((s) => s.path === '/gateway/getdoctors')?.query).toEqual({});
  });

  it('the appointment list: the sample row is read, the window is sent as DATES, "NULL" is no date, there is no visit type', async () => {
    const { api, seen } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/getallappointments': () =>
        ok([
          {
            appointmentid: 991000000115806,
            status: 'AAC',
            statusdescription: 'Appointment Awaiting Confirmation',
            appointmentstarttime: '04-07-2024 15:30',
            appointmentendtime: '04-07-2024 15:45',
            remarks: '',
            clinicname: 'Unite Clinic 1',
            clinic_id: 'DHA-H-44JKWE',
            doctorname: 'Dr. Chandar Jairamani',
            doctor_id: 'DHA-REW688',
            patientfullname: 'Arun',
            patientmobilephone: '971-123456788',
            patientpin: 9930164,
            nationality: 'United Arab Emirates',
            createdby: 'support',
            createddatetime: '04-07-2024 15:12',
            modifiedby: null,
            modifieddatetime: 'NULL',
          },
        ]),
    });
    const rows = await api.getAllAppointments('DHA-H-44JKWE', '2024-07-04 00:00', '2024-07-04 23:59');
    expect(rows).toEqual([
      {
        AppointmentId: '991000000115806',
        ClinicId: 'DHA-H-44JKWE',
        DoctorId: 'DHA-REW688',
        PatientPIN: '9930164',
        PatientName: 'Arun',
        PatientMobile: '+971123456788', // the vendor's `971-123456788`, kept as E.164
        StartTime: '2024-07-04 15:30',
        EndTime: '2024-07-04 15:45',
        StatusCode: 'AAC',
        VisitType: '',
        RawStartTime: '04-07-2024 15:30',
        RawEndTime: '04-07-2024 15:45',
      },
    ]);
    expect(seen.find((s) => s.path === '/gateway/getallappointments')?.query).toEqual({
      clinic_id: 'DHA-H-44JKWE',
      from_date: '04-07-2024',
      to_date: '04-07-2024',
    });
  });

  it('an id that does not fit a JSON number exactly is a shape error (JSON.parse would have rounded it)', async () => {
    const { api } = await setup({
      '/gateway/authorize': authorize(),
      // 9007199254740993 is 2^53 + 1: the parsed value is already wrong
      '/gateway/getallappointments': () =>
        new Response(
          '{"Status":"Success","Data":[{"appointmentid":9007199254740993,"status":"AAC","appointmentstarttime":"04-07-2024 15:30","appointmentendtime":"04-07-2024 15:45","clinic_id":"C","doctor_id":"D","patientpin":1}]}',
        ),
    });
    await expect(api.getAllAppointments('C', '2024-07-04 00:00', '2024-07-04 23:59')).rejects.toBeInstanceOf(
      UniteShapeError,
    );
  });

  it('one row per appointment id even when the answer repeats one', async () => {
    const row = {
      appointmentid: 1,
      status: 'AAC',
      appointmentstarttime: '04-07-2024 15:30',
      appointmentendtime: '04-07-2024 15:45',
      clinic_id: 'C',
      doctor_id: 'D',
      patientpin: 5,
    };
    const { api } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/getallappointments': () => ok([row, { ...row, status: 'ACF' }]),
    });
    const rows = await api.getAllAppointments('C', '2024-07-04 00:00', '2024-07-04 23:59');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.StatusCode).toBe('ACF');
  });

  it('slots: the sample answer is an object of days to times; the date goes as dd-MM-yyyy', async () => {
    const { api, seen } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/getavailableslots': () =>
        ok({ '2024-04-18': ['07:00 AM', '07:15 AM'], '2024-04-20': ['04:45 PM', '12:30 PM'] }),
    });
    const slots = await api.getAvailableSlots('DHA-H-44JKWE', 'DHA-REW688', '2024-04-18');
    expect(slots.map((s) => s.StartTime)).toEqual([
      '2024-04-18 07:00',
      '2024-04-18 07:15',
      '2024-04-20 16:45',
      '2024-04-20 12:30',
    ]);
    expect(seen.find((s) => s.path.includes('slots'))?.query).toEqual({
      clinic_id: 'DHA-H-44JKWE',
      doctor_id: 'DHA-REW688',
      date: '18-04-2024',
    });
  });
});

describe('writes (documents 7.1 to 7.3): unexercised against the sandbox, built from the document', () => {
  const create = {
    ClinicId: 'DHA-H-123456',
    DoctorId: 'DHA-1234567',
    PatientPIN: 'P-1', // never sent: the vendor's create has no PIN
    PatientName: 'Ada Test Person',
    PatientMobile: '+971123456789',
    StartTime: '2023-12-20 10:30',
    EndTime: '2023-12-20 10:45',
    StatusCode: 'AAC', // never sent
    VisitType: 'Check-up', // never sent
  };

  it('create: exactly the document fields, no PIN, no end time, no status; the id comes back as a number', async () => {
    const { api, seen } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/createappointment': () => ok({ appointmentid: 12545545, appointmentstatus: 'AAC' }),
    });
    expect(await api.createAppointment('DHA-H-123456', create)).toBe('12545545');
    expect(seen.find((s) => s.path === '/gateway/createappointment')?.body).toEqual({
      firstname: 'Ada Test',
      lastname: 'Person',
      gender: 'U',
      mobileno: '971-123456789',
      clinicid: 'DHA-H-123456',
      doctorid: 'DHA-1234567',
      startdatetime: '20-12-2023 10:30',
      duration: '15',
    });
  });

  it('a patient without two names or without a readable mobile is never sent (both are mandatory for the vendor)', async () => {
    const { api, seen } = await setup({ '/gateway/authorize': authorize() });
    await expect(api.createAppointment('C', { ...create, PatientName: 'Ada' })).rejects.toThrow();
    await expect(api.createAppointment('C', { ...create, PatientMobile: 'not a number' })).rejects.toThrow();
    expect(seen.filter((s) => s.path === '/gateway/createappointment')).toHaveLength(0);
  });

  it('update is a FULL update built from the freshly read record; the id is sent as a number; nothing is sent without that record', async () => {
    const { api, seen } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/updateappointment': () => ok({ appointmentid: 1516511616, appointmentstatus: 'AAC' }),
    });
    const current = {
      AppointmentId: '1516511616',
      ClinicId: 'DHA-H-123425',
      DoctorId: 'DHA-123456',
      PatientPIN: '77',
      PatientName: 'Mohammed Moham',
      PatientMobile: '971-123456789',
      StartTime: '2023-10-18 10:30',
      EndTime: '2023-10-18 10:45',
      StatusCode: 'AAC',
      VisitType: '',
    };
    await expect(
      api.rescheduleAppointment('1516511616', { StartTime: '2023-10-18 11:00' }),
    ).rejects.toBeInstanceOf(UniteShapeError);
    // the stored mobile is the vendor's own `971-...` form, which is not E.164: it is refused rather than guessed at
    await expect(
      api.rescheduleAppointment('1516511616', { StartTime: '2023-10-18 11:00' }, current),
    ).rejects.toThrow();
    await api.rescheduleAppointment(
      '1516511616',
      { StartTime: '2023-10-18 11:00', EndTime: '2023-10-18 11:15' },
      { ...current, PatientMobile: '+971123456789' },
    );
    expect(seen.find((s) => s.path === '/gateway/updateappointment')?.body).toEqual({
      appointmentid: 1516511616,
      firstname: 'Mohammed',
      lastname: 'Moham',
      gender: 'U',
      mobileno: '971-123456789',
      clinicid: 'DHA-H-123425',
      doctorid: 'DHA-123456',
      startdatetime: '18-10-2023 11:00',
      duration: '15',
    });
  });

  it('status update: the document body, the id as a number', async () => {
    const { api, seen } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/updateappointmentstatus': () => ok({ appointmentid: 1516511616, appointmentstatus: 'CVI' }),
    });
    await api.updateAppointmentStatus('1516511616', 'CVI');
    expect(seen.find((s) => s.path === '/gateway/updateappointmentstatus')?.body).toEqual({
      appointmentid: 1516511616,
      appointmentstatus: 'CVI',
    });
  });

  it('an id of digits that does not fit exactly is never sent', async () => {
    const { api, seen } = await setup({ '/gateway/authorize': authorize() });
    await expect(api.updateAppointmentStatus('9007199254740993', 'CVI')).rejects.toBeInstanceOf(
      UniteShapeError,
    );
    expect(seen.filter((s) => s.path.includes('status'))).toHaveLength(0);
  });
});
