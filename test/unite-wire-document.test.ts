// The HTTP client against the vendor's OWN sample bodies (Appointment Integration API v0.0.5, 17 May 2025; docs/unite-conversations).
// No fake that shares our field names: every answer below is the document's sample, copied. A drift from the
// document (or a wrong guess about it) fails here. Synthetic data only; no network is opened.
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import {
  createUniteHttpApi,
  readBothLists,
  type UniteApi,
  UniteAuthError,
  UniteRequestError,
  UniteShapeError,
} from '../src/platform/unite/index.ts';
import { SOME_TENANT } from './support/secrets.ts';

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
  answers: Record<string, (q: Record<string, string>) => Response>,
  cred: Record<string, string> = { app_id: 'APP-1', app_key: 'KEY-1', initial_token: 'AT-initial' },
  expectEnvironment?: 'sandbox' | 'production',
): Promise<{ api: UniteApi; seen: Seen[]; clock: TestClock }> {
  const secrets = new InMemorySecretStore();
  const credentialRef = await secrets.put(SOME_TENANT, 'unite_connection', JSON.stringify(cred));
  const clock = new TestClock('2026-06-01T08:00:00Z');
  const seen: Seen[] = [];
  const api = createUniteHttpApi({
    baseUrl: BASE,
    credentialRef,
    secrets,
    clock,
    ...(expectEnvironment ? { expectEnvironment } : {}),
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
      return answer(Object.fromEntries(u.searchParams));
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

  const sampleRow = {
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
  };

  it('the appointment list is TWO reads (live, then cancelled; one call each); the window goes as DATES; a null doctor is "unassigned"; no visit type', async () => {
    const { api, seen } = await setup({
      '/gateway/authorize': authorize(),
      // the sandbox's default list leaves cancelled appointments out; the flag returns ONLY the cancelled ones
      '/gateway/getallappointments': (q) =>
        q.include_cancelled_appointment === 'true'
          ? ok([{ ...sampleRow, appointmentid: 7, status: 'CVI', doctor_id: null }])
          : ok([sampleRow]),
    });
    // one call reads ONE list: the live list by default, the cancelled list on request; both make a snapshot
    const rows = await readBothLists(api, 'DHA-H-44JKWE', '2024-07-04 00:00', '2024-07-04 23:59');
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
      expect.objectContaining({ AppointmentId: '7', StatusCode: 'CVI', DoctorId: 'UNASSIGNED' }),
    ]);
    const calls = seen.filter((s) => s.path === '/gateway/getallappointments');
    expect(calls.map((c) => c.query)).toEqual([
      { clinic_id: 'DHA-H-44JKWE', from_date: '04-07-2024', to_date: '04-07-2024' },
      {
        clinic_id: 'DHA-H-44JKWE',
        from_date: '04-07-2024',
        to_date: '04-07-2024',
        include_cancelled_appointment: 'true',
      },
    ]);
  });

  it('if the cancelled read fails the whole window is unknown: no half snapshot', async () => {
    const { api } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/getallappointments': (q) =>
        q.include_cancelled_appointment === 'true'
          ? new Response('{"errors":{}}', { status: 400 })
          : ok([sampleRow]),
    });
    await expect(readBothLists(api, 'C', '2024-07-04 00:00', '2024-07-04 23:59')).rejects.toThrow();
  });

  it('one call reads one list: the live list by default, the cancelled list only on request', async () => {
    const { api, seen } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/getallappointments': () => ok([sampleRow]),
    });
    await api.getAllAppointments('C', '2024-07-04 00:00', '2024-07-04 23:59');
    await api.getAllAppointments('C', '2024-07-04 00:00', '2024-07-04 23:59', { cancelled: true });
    const queries = seen.filter((x) => x.path === '/gateway/getallappointments').map((x) => x.query);
    expect(queries[0]).not.toHaveProperty('include_cancelled_appointment');
    expect(queries[1]).toHaveProperty('include_cancelled_appointment', 'true');
    expect(queries).toHaveLength(2);
  });

  it('an empty window: Success with no Data is an empty list; a refused answer or a body with no Status is not', async () => {
    const answers: Record<string, () => Response> = {
      empty: () => new Response('{"Status":"Success","Message":"","Data":null}'),
      emptyArray: () => new Response('{"Status":"Success","Message":"","Data":[]}'),
      refused: () => new Response('{"Status":"Exception","Message":"x","Data":null}'),
      noStatus: () => new Response('{"Data":null}'),
    };
    let which = 'empty';
    const { api } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/getallappointments': () => (answers[which] as () => Response)(),
    });
    for (const w of ['empty', 'emptyArray']) {
      which = w;
      expect(await api.getAllAppointments('C', '2024-07-04 00:00', '2024-07-04 23:59'), w).toEqual([]);
    }
    which = 'refused';
    await expect(api.getAllAppointments('C', '2024-07-04 00:00', '2024-07-04 23:59')).rejects.toBeInstanceOf(
      UniteRequestError,
    );
    which = 'noStatus';
    await expect(api.getAllAppointments('C', '2024-07-04 00:00', '2024-07-04 23:59')).rejects.toBeInstanceOf(
      UniteShapeError,
    );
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
      '/gateway/available-slots': () =>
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

  const patientRow = {
    patientPin: 77,
    firstName: 'Mohammed',
    middleName: '',
    lastName: 'Moham',
    gender: 'M',
    mobileNo: '971-123456789',
    emailId: null,
    dob: '1990-03-14T00:00:00',
    photoType: null,
    photoId: null,
    nationality: 'Nowhere',
    city: '',
    state: '',
  };

  it("update is a FULL update whose patient part is the EMR's own record (read by PIN), never the CRM's; nothing is sent without it", async () => {
    const { api, seen } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/patientsearch': (q) => ok(q.pam_pin === '77' ? [patientRow] : []),
      '/gateway/updateappointment': () => ok({ appointmentid: 1516511616, appointmentstatus: 'AAC' }),
    });
    const current = {
      AppointmentId: '1516511616',
      ClinicId: 'DHA-H-123425',
      DoctorId: 'DHA-123456',
      PatientPIN: '77',
      PatientName: 'whatever the CRM calls them',
      PatientMobile: '+971999999999',
      StartTime: '2023-10-18 10:30',
      EndTime: '2023-10-18 10:45',
      StatusCode: 'AAC',
      VisitType: '',
    };
    await expect(
      api.rescheduleAppointment('1516511616', { StartTime: '2023-10-18 11:00' }),
    ).rejects.toBeInstanceOf(UniteShapeError);
    // a patient the EMR does not know under that PIN: nothing is written
    await expect(
      api.rescheduleAppointment(
        '1516511616',
        { StartTime: '2023-10-18 11:00' },
        { ...current, PatientPIN: '5' },
      ),
    ).rejects.toThrow();
    expect(seen.filter((s) => s.path === '/gateway/updateappointment')).toHaveLength(0);
    await api.rescheduleAppointment(
      '1516511616',
      { StartTime: '2023-10-18 11:00', EndTime: '2023-10-18 11:15' },
      current,
    );
    expect(seen.find((s) => s.path === '/gateway/updateappointment')?.body).toEqual({
      appointmentid: 1516511616,
      firstname: 'Mohammed',
      lastname: 'Moham',
      gender: 'M',
      mobileno: '971-123456789',
      clinicid: 'DHA-H-123425',
      doctorid: 'DHA-123456',
      startdatetime: '18-10-2023 11:00',
      duration: '15',
    });
    // the patient was read in the clinic of the appointment
    expect(seen.filter((s) => s.path.toLowerCase() === '/gateway/patientsearch').at(-1)?.query).toMatchObject(
      {
        clinic_id: 'DHA-H-123425',
        pam_pin: '77',
      },
    );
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

describe('patient search (the vendor API Explorer reference, checked on the sandbox)', () => {
  it('one clinic, by PIN; the answer is camelCase and the mobile is kept as E.164', async () => {
    const { api, seen } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/patientsearch': () =>
        ok([
          {
            patientPin: 125737011,
            firstName: 'Ada',
            middleName: '',
            lastName: 'Test',
            gender: 'F',
            mobileNo: '971-966544585',
            emailId: null,
            dob: '2005-01-01T00:00:00',
            photoType: null,
            photoId: null,
            nationality: 'Nowhere',
            city: '',
            state: '',
          },
        ]),
    });
    expect(await api.patientSearch({ clinicId: 'C-1', pin: '125737011' })).toEqual([
      {
        PIN: '125737011',
        ClinicId: 'C-1',
        Name: 'Ada Test',
        Mobile: '+971966544585',
        DateOfBirth: '2005-01-01',
        FirstName: 'Ada',
        MiddleName: '',
        LastName: 'Test',
        Gender: 'F',
      },
    ]);
    expect(seen.find((s) => s.path.toLowerCase() === '/gateway/patientsearch')?.query).toEqual({
      clinic_id: 'C-1',
      pam_pin: '125737011',
    });
  });
});

describe("the vendor's other failure word", () => {
  it('Status "Exception" is a refused request, not a shape problem', async () => {
    const { api } = await setup({
      '/gateway/authorize': authorize(),
      '/gateway/patientsearch': () =>
        new Response(JSON.stringify({ Status: 'Exception', Message: 'x', Data: '' })),
    });
    await expect(api.patientSearch({ clinicId: 'C', pin: '1' })).rejects.toBeInstanceOf(UniteRequestError);
  });
});

describe('the token names its environment (TEST is the sandbox)', () => {
  const envToken = (environment: string | null) =>
    `eyJ.${Buffer.from(JSON.stringify(environment === null ? {} : { environment })).toString('base64url')}.sig`;
  const setupEnv = (environment: string | null, expect: 'sandbox' | 'production') =>
    setup(
      { '/gateway/authorize': authorize(240, envToken(environment)) },
      { app_id: 'a', app_key: 'k' },
      expect,
    );

  it('a sandbox connection accepts TEST and refuses any other environment', async () => {
    await expect((await setupEnv('TEST', 'sandbox')).api.authenticate()).resolves.toBeTruthy();
    await expect((await setupEnv('LIVE', 'sandbox')).api.authenticate()).rejects.toBeInstanceOf(
      UniteAuthError,
    );
  });

  it('a production connection refuses a TEST token; a token that names no environment is refused either way', async () => {
    await expect((await setupEnv('TEST', 'production')).api.authenticate()).rejects.toBeInstanceOf(
      UniteAuthError,
    );
    await expect((await setupEnv('LIVE', 'production')).api.authenticate()).resolves.toBeTruthy();
    await expect((await setupEnv(null, 'sandbox')).api.authenticate()).rejects.toBeInstanceOf(UniteAuthError);
    await expect((await setupEnv(null, 'production')).api.authenticate()).rejects.toBeInstanceOf(
      UniteAuthError,
    );
  });
});
