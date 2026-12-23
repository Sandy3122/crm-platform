// M3-18: the simulator and the local fake follow the real Unite contract, written down as synthetic fixtures that have
// exactly the sandbox's field names and types (docs/status/UNITE-CONTRACT-GAPS.md) and invented values. The HTTP client
// is tested against them, and the simulator is tested for the behaviours the sandbox and the document showed:
// two appointment lists, a doctor-less appointment, the vendor's mobile form, `Exception` refusals, and a create that
// carries no PIN (so it can make a duplicate patient). No network is opened; nothing here is a real patient.
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import {
  createUniteHttpApi,
  readBothLists,
  simulatedUniteApi,
  UNASSIGNED_DOCTOR,
  UniteRequestError,
  UniteSimulator,
} from '../src/platform/unite/index.ts';
import { fakeUnite } from './support/fake-unite.ts';
import {
  appointmentRow,
  authorizeBody,
  fakeJwt,
  patientRow,
  refusedBody,
  successBody,
  vendorMobile,
  wireDateTime,
} from './support/sandbox-shapes.ts';
import { SOME_TENANT } from './support/secrets.ts';

const appt = (id: string, start: string, over: Record<string, string> = {}) => ({
  AppointmentId: id,
  ClinicId: 'C-1',
  DoctorId: 'D-1',
  PatientPIN: '5001',
  PatientName: 'Ada Test',
  PatientMobile: '+971500000001',
  StartTime: start,
  EndTime: start.replace(/:00$/, ':30'),
  StatusCode: 'AAC',
  VisitType: '',
  ...over,
});

function world() {
  const sim = new UniteSimulator();
  sim.seedClinics([{ ClinicId: 'C-1', Name: 'Test Clinic One' }]);
  sim.seedDoctors([{ DoctorId: 'D-1', ClinicId: 'C-1', Name: 'Dr Test One' }]);
  sim.seedPatients([
    { PIN: '5001', ClinicId: 'C-1', Name: 'Ada Test', Mobile: '+971500000001', DateOfBirth: null },
  ]);
  return sim;
}

async function http(sim: UniteSimulator) {
  const secrets = new InMemorySecretStore();
  const credentialRef = await secrets.put(
    SOME_TENANT,
    'unite_connection',
    JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
  );
  const fake = fakeUnite(sim);
  const api = createUniteHttpApi({
    baseUrl: 'https://unite.test.invalid',
    credentialRef,
    secrets,
    fetch: fake.fetch,
    clock: new TestClock('2026-06-01T08:00:00Z'),
  });
  return { api, fake };
}

describe('the fixtures have the sandbox shape', () => {
  it('a list row has exactly the vendor fields; a doctor-less row has null doctor fields; modifieddatetime is the text NULL', () => {
    const row = appointmentRow(appt('1', '2026-06-02 09:00'));
    expect(Object.keys(row).sort()).toEqual(
      [
        'appointmentid',
        'status',
        'statusdescription',
        'appointmentstarttime',
        'appointmentendtime',
        'remarks',
        'clinicname',
        'clinic_id',
        'doctorname',
        'doctor_id',
        'patientfullname',
        'patientmobilephone',
        'nationality',
        'patientpin',
        'createdby',
        'createddatetime',
        'modifiedby',
        'modifieddatetime',
      ].sort(),
    );
    expect(typeof row.appointmentid).toBe('number');
    expect(typeof row.patientpin).toBe('number');
    expect(row.appointmentstarttime).toBe('02-06-2026 09:00');
    expect(row.modifieddatetime).toBe('NULL');
    const none = appointmentRow(appt('2', '2026-06-02 09:00', { DoctorId: UNASSIGNED_DOCTOR }));
    expect(none.doctor_id).toBeNull();
    expect(none.doctorname).toBeNull();
  });

  it('the vendor writes a mobile as country code, a dash and the number (2 or 3 digit codes)', () => {
    expect(vendorMobile('+971123456789')).toBe('971-123456789');
    expect(vendorMobile('+911234567890')).toBe('91-1234567890');
    expect(vendorMobile('not a number')).toBe('not a number');
    expect(wireDateTime('2026-06-02 09:05')).toBe('02-06-2026 09:05');
  });

  it('a patient row is camelCase and a refused body is HTTP-200 shaped: Status Failed or Exception', () => {
    const p = patientRow({
      PIN: '5001',
      ClinicId: 'C-1',
      Name: 'Ada Test',
      Mobile: '+971500000001',
      DateOfBirth: '1990-01-02',
    });
    expect(Object.keys(p)).toEqual(
      expect.arrayContaining(['patientPin', 'firstName', 'lastName', 'mobileNo', 'dob']),
    );
    expect(p.mobileNo).toBe('971-500000001');
    expect(refusedBody('Exception').Status).toBe('Exception');
    expect(refusedBody('Failed').Status).toBe('Failed');
    expect(successBody([]).Status).toBe('Success');
  });

  it('the authorize answer says expires_in in minutes and a JWT that names its environment', () => {
    const jwt = fakeJwt('TEST');
    const b = authorizeBody(jwt, 'refresh', 240) as { Data: { expires_in: number; access_token: string } };
    expect(b.Data.expires_in).toBe(240);
    const claims = JSON.parse(
      Buffer.from(b.Data.access_token.split('.')[1] as string, 'base64url').toString(),
    );
    expect(claims.environment).toBe('TEST');
  });
});

describe('the client reads the sandbox-shaped answers', () => {
  it('an appointment with no doctor is read on the one unassigned doctor; the vendor mobile becomes E.164', async () => {
    const sim = world();
    sim.seed('C-1', [
      appt('1', '2026-06-02 09:00'),
      appt('2', '2026-06-02 10:00', {
        DoctorId: UNASSIGNED_DOCTOR,
        PatientPIN: '5002',
        PatientName: 'Bo Sample',
      }),
    ]);
    const { api } = await http(sim);
    const rows = await api.getAllAppointments('C-1', '2026-06-02 00:00', '2026-06-02 23:59');
    expect(rows.find((r) => r.AppointmentId === '2')?.DoctorId).toBe(UNASSIGNED_DOCTOR);
    expect(rows.find((r) => r.AppointmentId === '1')?.PatientMobile).toBe('+971500000001');
  });

  it('the live list leaves cancelled appointments out and the cancelled list holds only them, on both implementations', async () => {
    // one seeded simulator per implementation
    const simA = world();
    const seed = (s: UniteSimulator) =>
      s.seed('C-1', [appt('1', '2026-06-02 09:00'), appt('2', '2026-06-02 10:00', { StatusCode: 'CVI' })]);
    seed(simA);
    const simB = world();
    seed(simB);
    for (const api of [simulatedUniteApi(simA), (await http(simB)).api]) {
      const live = await api.getAllAppointments('C-1', '2026-06-02 00:00', '2026-06-02 23:59');
      const cancelled = await api.getAllAppointments('C-1', '2026-06-02 00:00', '2026-06-02 23:59', {
        cancelled: true,
      });
      expect(live.map((a) => a.AppointmentId)).toEqual(['1']);
      expect(cancelled.map((a) => a.AppointmentId)).toEqual(['2']);
      expect(
        (await readBothLists(api, 'C-1', '2026-06-02 00:00', '2026-06-02 23:59'))
          .map((a) => a.AppointmentId)
          .sort(),
      ).toEqual(['1', '2']);
    }
  });

  it('in vanish mode (a fault) a cancelled appointment is in neither list', async () => {
    const sim = world();
    sim.setMode({ cancelledBehaviour: 'vanish', updateBehaviour: 'partial' });
    sim.seed('C-1', [appt('2', '2026-06-02 10:00', { StatusCode: 'CVI' })]);
    const api = simulatedUniteApi(sim);
    expect(await readBothLists(api, 'C-1', '2026-06-02 00:00', '2026-06-02 23:59')).toEqual([]);
  });
});

describe('Exception: a refused request, not a broken one', () => {
  it('the simulator fault reaches the client as a UniteRequestError carrying no vendor text, on a read and a write', async () => {
    const sim = world();
    const { api } = await http(sim);
    sim.injectFault('request_refused');
    const readErr = await api.getClinics().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(readErr).toBeInstanceOf(UniteRequestError);
    expect(readErr?.message).not.toContain('Ada');
    sim.injectWriteFault('request_refused');
    const writeErr = await api.updateAppointmentStatus('1', 'ACF').then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(writeErr).toBeInstanceOf(UniteRequestError);
    expect(writeErr?.message).not.toContain('Ada');
  });
});

describe('a create carries no PIN: Unite finds the patient by name AND mobile, or makes a new one', () => {
  const create = (api: ReturnType<typeof simulatedUniteApi>, name: string, mobile: string) =>
    api.createAppointment('C-1', {
      ClinicId: 'C-1',
      DoctorId: 'D-1',
      PatientPIN: 'IGNORED',
      PatientName: name,
      PatientMobile: mobile,
      StartTime: '2026-06-03 09:00',
      EndTime: '2026-06-03 09:30',
      StatusCode: 'AAC',
      VisitType: '',
    });
  const pinOf = async (api: ReturnType<typeof simulatedUniteApi>, id: string) =>
    (await api.getAllAppointments('C-1', '2026-06-03 00:00', '2026-06-03 23:59')).find(
      (a) => a.AppointmentId === id,
    )?.PatientPIN;

  it('the same name and mobile land on the known patient; the PIN given by the caller is ignored', async () => {
    const api = simulatedUniteApi(world());
    expect(await pinOf(api, await create(api, 'Ada Test', '+971500000001'))).toBe('5001');
  });

  it('a different spelling of the name makes a DUPLICATE patient (the risk the reconcile by mobile exists for)', async () => {
    const api = simulatedUniteApi(world());
    const pin = await pinOf(api, await create(api, 'Ada  Tester', '+971500000001'));
    expect(pin).not.toBe('5001');
    // the same new spelling again lands on the patient the first create made
    expect(await pinOf(api, await create(api, 'ada tester', '+971500000001'))).toBe(pin);
  });

  it('a new person gets a new PIN, and a patient search by that PIN finds them in this clinic only', async () => {
    const sim = world();
    const api = simulatedUniteApi(sim);
    const pin = await pinOf(api, await create(api, 'Cy Newcomer', '+971500000009'));
    expect(pin).toMatch(/^\d+$/);
    expect(await api.patientSearch({ clinicId: 'C-1', pin: pin as string })).toHaveLength(1);
    expect(await api.patientSearch({ clinicId: 'C-2', pin: pin as string })).toHaveLength(0);
  });
});
