// M3-04: the Unite HTTP client behind `UniteApi`. One contract suite runs against BOTH implementations (the simulator
// and the HTTP client talking to a local fake over a `fetch` stand-in), then the client's own rules: token refresh,
// the 401 rule, no credential/URL/vendor text in errors, size limits, and the absent consume-once endpoint.
// No network is ever opened. Synthetic data only.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { InMemorySecretStore, type SecretRef } from '../src/platform/secrets/index.ts';
import {
  createUniteHttpApi,
  localToWire,
  MAX_ROWS,
  simulatedUniteApi,
  slotToLocal,
  type UniteApi,
  UniteAuthError,
  UniteOversizedError,
  UnitePartialResponseError,
  UniteRequestError,
  UniteShapeError,
  UniteSimulator,
  UniteTimeoutError,
  wireToLocal,
} from '../src/platform/unite/index.ts';
import { fakeUnite } from './support/fake-unite.ts';
import { SOME_TENANT } from './support/secrets.ts';

const BASE = 'https://unite.test.invalid';
const appt = (id: string, start: string, over: Record<string, string> = {}) => ({
  AppointmentId: id,
  ClinicId: 'C-1',
  DoctorId: 'D-1',
  PatientPIN: 'P-100',
  PatientName: 'Ada Test',
  PatientMobile: '+971500000001',
  StartTime: start,
  EndTime: start.replace(/:00$/, ':30'),
  StatusCode: 'AAC',
  VisitType: 'Check-up',
  ...over,
});

function seeded(): UniteSimulator {
  const sim = new UniteSimulator();
  sim.seedClinics([{ ClinicId: 'C-1', Name: 'Test Clinic One' }]);
  sim.seedDoctors([{ DoctorId: 'D-1', ClinicId: 'C-1', Name: 'Dr Test One' }]);
  sim.seedPatients([
    { PIN: 'P-100', ClinicId: 'C-1', Name: 'Ada Test', Mobile: '+971500000001', DateOfBirth: '1990-01-02' },
    { PIN: 'P-100', ClinicId: 'C-2', Name: 'Bo Sample', Mobile: '+971500000002', DateOfBirth: null },
  ]);
  sim.seed('C-1', [appt('A-1', '2026-06-02 09:00'), appt('A-2', '2026-06-02 10:00', { StatusCode: 'ACF' })]);
  return sim;
}

async function httpApi(sim: UniteSimulator, clock = new TestClock('2026-06-01T08:00:00Z')) {
  const secrets = new InMemorySecretStore();
  const credentialRef = await secrets.put(
    SOME_TENANT,
    'unite_connection',
    JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
  );
  const fake = fakeUnite(sim);
  const api = createUniteHttpApi({ baseUrl: BASE, credentialRef, secrets, fetch: fake.fetch, clock });
  return { api, fake, secrets, credentialRef, clock };
}

const rejection = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error,
  );

type Make = () => Promise<{ api: UniteApi; sim: UniteSimulator }>;

function contract(name: string, make: Make) {
  describe(`UniteApi contract: ${name}`, () => {
    it('authenticates and answers clinics and doctors', async () => {
      const { api } = await make();
      const t = await api.authenticate();
      expect(typeof t.accessToken).toBe('string');
      expect(t.expiresIn).toBeGreaterThan(0);
      expect(await api.getClinics()).toEqual([{ ClinicId: 'C-1', Name: 'Test Clinic One' }]);
      expect(await api.getDoctors('C-1')).toEqual([
        { DoctorId: 'D-1', ClinicId: 'C-1', Name: 'Dr Test One' },
      ]);
      expect(await api.getDoctors('C-9')).toEqual([]);
    });

    it('a window returns the clinic zone-less local times, windows are honoured', async () => {
      const { api } = await make();
      const all = await api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00');
      expect(
        all.map((a) => [a.AppointmentId, a.StartTime, a.EndTime, a.StatusCode, a.PatientPIN]).sort(),
      ).toEqual([
        ['A-1', '2026-06-02 09:00', '2026-06-02 09:30', 'AAC', 'P-100'],
        ['A-2', '2026-06-02 10:00', '2026-06-02 10:30', 'ACF', 'P-100'],
      ]);
      expect(await api.getAllAppointments('C-1', '2026-06-05 00:00', '2026-06-06 00:00')).toEqual([]);
      expect(await api.getAllAppointments('C-2', '2026-06-01 00:00', '2026-06-03 00:00')).toEqual([]);
    });

    it('create, status and reschedule take effect and show on the next read', async () => {
      const { api } = await make();
      const id = await api.createAppointment('C-1', {
        ClinicId: 'C-1',
        DoctorId: 'D-1',
        PatientPIN: 'P-100',
        PatientName: 'Ada Test',
        PatientMobile: '+971500000001',
        StartTime: '2026-06-02 11:00',
        EndTime: '2026-06-02 11:30',
        StatusCode: 'AAC',
        VisitType: 'Check-up',
      });
      await api.updateAppointmentStatus(id, 'ACF');
      // the vendor's update is a full update: the record as freshly read is the base of the body
      const current = (await api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00')).find(
        (a) => a.AppointmentId === id,
      );
      await api.rescheduleAppointment(
        id,
        { StartTime: '2026-06-02 12:00', EndTime: '2026-06-02 12:30' },
        current,
      );
      const row = (await api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00')).find(
        (a) => a.AppointmentId === id,
      );
      expect(row).toMatchObject({
        StatusCode: 'ACF',
        StartTime: '2026-06-02 12:00',
        EndTime: '2026-06-02 12:30',
      });
    });

    it('slots and PatientSearch: one clinic only, the same PIN at two clinics is two patients', async () => {
      const { api } = await make();
      const slots = await api.getAvailableSlots('C-1', 'D-1', '2026-06-02');
      // the vendor answers start times only, so the client gives each slot 15 minutes (SLOT_MINUTES): the two
      // implementations agree on the start and on there being an end after it, not on its length
      expect(slots[0]).toMatchObject({ DoctorId: 'D-1', StartTime: '2026-06-02 11:00' });
      expect((slots[0]?.EndTime ?? '') > (slots[0]?.StartTime ?? '')).toBe(true);
      expect(slots.map((s) => s.StartTime)).not.toContain('2026-06-02 09:00'); // taken by A-1
      expect((await api.patientSearch({ clinicId: 'C-1', pin: 'P-100' })).map((p) => p.Name)).toEqual([
        'Ada Test',
      ]);
      expect((await api.patientSearch({ clinicId: 'C-2', pin: 'P-100' })).map((p) => p.Name)).toEqual([
        'Bo Sample',
      ]);
      expect(await api.patientSearch({ clinicId: 'C-1', searchString: '   ' })).toEqual([]);
    });

    it('a timeout, a lost token, a changed shape and a cut-off answer are typed errors, never a result', async () => {
      const { api, sim } = await make();
      sim.injectFault('timeout');
      expect(
        await rejection(api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00')),
      ).toBeInstanceOf(UniteTimeoutError);
      sim.injectFault('shape_error');
      expect(
        await rejection(api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00')),
      ).toBeInstanceOf(UniteShapeError);
      sim.injectFault('partial_response');
      const partial = await rejection(api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00'));
      expect(partial instanceof UnitePartialResponseError || partial instanceof UniteShapeError).toBe(true);
      sim.injectFault('oversized');
      expect(
        await rejection(api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00')),
      ).toBeInstanceOf(UniteOversizedError);
      // a lost access token with a valid refresh token recovers by the one refresh (tested below); a refused
      // refresh is the real auth failure
      sim.invalidateRefresh();
      sim.injectFault('auth_failure');
      expect(
        await rejection(api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00')),
      ).toBeInstanceOf(UniteAuthError);
    });
  });
}

contract('the simulator', async () => {
  const sim = seeded();
  return { api: simulatedUniteApi(sim), sim };
});
contract('the HTTP client against the local fake', async () => {
  const sim = seeded();
  return { api: (await httpApi(sim)).api, sim };
});

describe('date conversion', () => {
  it('wire to local and back; garbage is a shape error', () => {
    expect(wireToLocal('02-06-2026 09:05')).toBe('2026-06-02 09:05');
    expect(localToWire('2026-06-02 09:05')).toBe('02-06-2026 09:05');
    for (const bad of ['NOT-A-DATE', '2026-06-02 09:05', '02/06/2026 09:05', ''])
      expect(() => wireToLocal(bad)).toThrow(UniteShapeError);
    expect(() => localToWire('02-06-2026 09:05')).toThrow(UniteShapeError);
  });

  it('slot times: 12-hour clock, noon and midnight', () => {
    expect(slotToLocal('2026-06-02', '09:30 AM')).toBe('2026-06-02 09:30');
    expect(slotToLocal('2026-06-02', '12:00 PM')).toBe('2026-06-02 12:00');
    expect(slotToLocal('2026-06-02', '12:15 AM')).toBe('2026-06-02 00:15');
    expect(slotToLocal('2026-06-02', '04:45 PM')).toBe('2026-06-02 16:45');
    expect(() => slotToLocal('2026-06-02', '25:00')).toThrow(UniteShapeError);
  });

  it('the raw strings are kept beside the parsed times', async () => {
    const { api } = await httpApi(seeded());
    const [first] = await api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00');
    expect(first?.RawStartTime).toBe('02-06-2026 09:00');
    expect(first?.RawEndTime).toBe('02-06-2026 09:30');
  });

  it('an unparseable vendor date makes the whole answer a shape error (the window is unknown, never diffed)', async () => {
    const sim = seeded();
    const { api } = await httpApi(sim);
    sim.injectFault('malformed_date');
    expect(
      await rejection(api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00')),
    ).toBeInstanceOf(UniteShapeError);
  });
});

describe('the token', () => {
  it('authorises once, then reuses the token; refreshes after 80% of expires_in', async () => {
    const sim = seeded();
    const { api, fake, clock } = await httpApi(sim);
    await api.getClinics();
    await api.getClinics();
    expect(fake.count('/gateway/authorize')).toBe(1);
    expect(fake.count('/gateway/refreshtoken')).toBe(0);
    clock.advance(240 * 60 * 1000 * 0.79);
    await api.getClinics();
    expect(fake.count('/gateway/refreshtoken')).toBe(0);
    clock.advance(240 * 60 * 1000 * 0.02);
    await api.getClinics();
    expect(fake.count('/gateway/refreshtoken')).toBe(1);
    expect(fake.count('/gateway/authorize')).toBe(1);
  });

  it('a 401 triggers exactly one refresh and one retry; the call then succeeds', async () => {
    const sim = seeded();
    const { api, fake } = await httpApi(sim);
    await api.getClinics();
    fake.reject401('/gateway/getclinics', 1);
    expect((await api.getClinics()).length).toBe(1);
    expect(fake.count('/gateway/refreshtoken')).toBe(1);
    expect(fake.count('/gateway/getclinics')).toBe(3); // first ok, the 401, the retry
  });

  it('a second 401, or a refused refresh, is an auth error (the connection becomes unhealthy) with no blind retry loop', async () => {
    const sim = seeded();
    const { api, fake } = await httpApi(sim);
    await api.getClinics();
    fake.reject401('/gateway/getclinics', 2);
    expect(await rejection(api.getClinics())).toBeInstanceOf(UniteAuthError);
    expect(fake.count('/gateway/getclinics')).toBe(1 + 2);
    // the vendor refuses the refresh token itself
    const sim2 = seeded();
    const h = await httpApi(sim2);
    await h.api.getClinics();
    sim2.invalidateRefresh();
    h.fake.reject401('/gateway/getclinics', 1);
    expect(await rejection(h.api.getClinics())).toBeInstanceOf(UniteAuthError);
  });

  it('a wrong credential is an auth error, and the credential is read from the secret store at the call', async () => {
    const sim = seeded();
    const secrets = new InMemorySecretStore();
    const credentialRef = await secrets.put(
      SOME_TENANT,
      'unite_connection',
      JSON.stringify({ app_id: 'test-app', app_key: 'WRONG' }),
    );
    const api = createUniteHttpApi({
      baseUrl: BASE,
      credentialRef,
      secrets,
      fetch: fakeUnite(sim).fetch,
      clock: new TestClock('2026-06-01T08:00:00Z'),
    });
    expect(await rejection(api.getClinics())).toBeInstanceOf(UniteAuthError);
    await secrets.rotate(credentialRef, JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }));
    expect((await api.getClinics()).length).toBe(1); // a rotated credential is picked up without a restart
  });

  it('a credential that is not the expected JSON is an auth error, not a crash', async () => {
    const secrets = new InMemorySecretStore();
    const credentialRef = await secrets.put(SOME_TENANT, 'unite_connection', 'not json');
    const api = createUniteHttpApi({
      baseUrl: BASE,
      credentialRef,
      secrets,
      fetch: fakeUnite(seeded()).fetch,
      clock: new TestClock('2026-06-01T08:00:00Z'),
    });
    expect(await rejection(api.getClinics())).toBeInstanceOf(UniteAuthError);
  });
});

describe('nothing leaks', () => {
  it('no error message, name or stack carries the URL, the key, a token or the vendor text', async () => {
    const sim = seeded();
    const secrets = new InMemorySecretStore();
    const credentialRef = await secrets.put(
      SOME_TENANT,
      'unite_connection',
      JSON.stringify({ app_id: 'test-app', app_key: 'WRONG-KEY-123' }),
    );
    const api = createUniteHttpApi({
      baseUrl: BASE,
      credentialRef,
      secrets,
      fetch: fakeUnite(sim).fetch,
      clock: new TestClock('2026-06-01T08:00:00Z'),
    });
    const errors: Error[] = [];
    errors.push((await rejection(api.getClinics())) as Error); // 401 whose body names "patient Ada Test"
    const good = await httpApi(sim);
    good.fake.reject401('/gateway/getclinics', 2);
    errors.push((await rejection(good.api.getClinics())) as Error);
    const failing = await httpApi(sim);
    await failing.api.getClinics();
    sim.injectFault('timeout');
    errors.push((await rejection(failing.api.getClinics())) as Error);
    for (const e of errors) {
      const text = `${e.name} ${e.message} ${e.stack ?? ''}`;
      expect(text).not.toMatch(
        /WRONG-KEY-123|test-key|app_key|app_id|unite\.test\.invalid|Bearer|Ada Test|tok-|ref-/,
      );
    }
  });

  it('a vendor "Failed" body is a UniteRequestError with a status, never the vendor message', async () => {
    const sim = seeded();
    const secrets = new InMemorySecretStore();
    const credentialRef = await secrets.put(
      SOME_TENANT,
      'unite_connection',
      JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
    );
    const fetchFailed = (async (url: string | URL | Request) => {
      const p = new URL(String(url)).pathname;
      if (p.includes('authorize'))
        return new Response(
          JSON.stringify({
            Status: 'Success',
            Data: { access_token: 'a', refresh_token: 'r', expires_in: 3600 },
          }),
        );
      return new Response(JSON.stringify({ Status: 'Failed', Message: 'Ada Test is not allowed at C-1' }), {
        status: 200,
      });
    }) as typeof fetch;
    const api = createUniteHttpApi({
      baseUrl: BASE,
      credentialRef,
      secrets,
      fetch: fetchFailed,
      clock: new TestClock('2026-06-01T08:00:00Z'),
    });
    const err = (await rejection(api.getClinics())) as Error;
    expect(err).toBeInstanceOf(UniteRequestError);
    expect(err.message).not.toContain('Ada');
    void sim;
  });
});

describe('limits and shape', () => {
  it(`more than ${MAX_ROWS} rows is an oversized answer (the caller splits the window)`, async () => {
    const sim = seeded();
    const { api } = await httpApi(sim);
    sim.injectFault('oversized');
    const err = await rejection(api.getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00'));
    expect(err).toBeInstanceOf(UniteOversizedError);
  });

  it('an unknown extra field is ignored; a missing required field is a shape error', async () => {
    const secrets = new InMemorySecretStore();
    const credentialRef = await secrets.put(
      SOME_TENANT,
      'unite_connection',
      JSON.stringify({ app_id: 'a', app_key: 'k' }),
    );
    const row = {
      appointmentid: 'A-1',
      clinic_id: 'C-1',
      doctor_id: 'D-1',
      patientpin: 'P-1',
      appointmentstarttime: '02-06-2026 09:00',
      appointmentendtime: '02-06-2026 09:30',
      status: 'AAC',
      somethingnew: 'x',
    };
    const make = (rows: unknown[]) =>
      createUniteHttpApi({
        baseUrl: BASE,
        credentialRef,
        secrets,
        clock: new TestClock('2026-06-01T08:00:00Z'),
        fetch: (async (url: string | URL | Request) =>
          new Response(
            JSON.stringify(
              String(url).includes('authorize')
                ? { Status: 'Success', Data: { access_token: 'a', refresh_token: 'r', expires_in: 3600 } }
                : { Status: 'Success', Data: rows },
            ),
          )) as typeof fetch,
      });
    const okRows = await make([row]).getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00');
    expect(okRows[0]?.AppointmentId).toBe('A-1');
    const { patientpin: _drop, ...noPin } = row;
    expect(
      await rejection(make([noPin]).getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00')),
    ).toBeInstanceOf(UniteShapeError);
    expect(
      await rejection(make([row, 'x']).getAllAppointments('C-1', '2026-06-01 00:00', '2026-06-03 00:00')),
    ).toBeInstanceOf(UniteShapeError);
  });

  it('a request that never answers is a timeout, and the timeout is the vendor-safe 30 seconds by default', async () => {
    const secrets = new InMemorySecretStore();
    const credentialRef = await secrets.put(
      SOME_TENANT,
      'unite_connection',
      JSON.stringify({ app_id: 'a', app_key: 'k' }),
    );
    const hang = ((_u: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'TimeoutError')));
      })) as unknown as typeof fetch;
    const api = createUniteHttpApi({
      baseUrl: BASE,
      credentialRef,
      secrets,
      fetch: hang,
      clock: new TestClock('2026-06-01T08:00:00Z'),
      timeoutMs: 30,
    });
    expect(await rejection(api.getClinics())).toBeInstanceOf(UniteTimeoutError);
    expect(readFileSync('src/platform/unite/http.ts', 'utf8')).toContain('REQUEST_TIMEOUT_MS = 30_000');
  });
});

describe('what the client does not have', () => {
  it('has no method for the consume-once money endpoint, and the source never names it', () => {
    const api = createUniteHttpApi({
      baseUrl: BASE,
      credentialRef: 'x' as SecretRef,
      secrets: new InMemorySecretStore(),
      fetch: fakeUnite(seeded()).fetch,
      clock: new TestClock('2026-06-01T08:00:00Z'),
    });
    expect(Object.keys(api).sort()).toEqual(
      [
        'authenticate',
        'createAppointment',
        'getAllAppointments',
        'getAvailableSlots',
        'getClinics',
        'getDoctors',
        'patientSearch',
        'rescheduleAppointment',
        'updateAppointmentStatus',
      ].sort(),
    );
    // the endpoint's name appears nowhere in the client (05e §13); the header comment says "Finance endpoint" in words
    expect(readFileSync('src/platform/unite/http.ts', 'utf8')).not.toMatch(/getfinancedetails/i);
  });

  it('does not log: the client takes no logger and uses no console', () => {
    expect(readFileSync('src/platform/unite/http.ts', 'utf8')).not.toMatch(/console\.|logger|pino/);
  });
});
