// M3-15 (the exit of M3, claude/14 §4): a simulated clinic day, end to end, through the REAL wiring: the registered work
// kinds (poll, write, watch), the real HTTP client talking to a local fake of Unite over a `fetch` stand-in, the secret
// store, the real connection and binding commands, the Scheduling sync entry, real PostgreSQL. Only Unite itself is
// simulated. No live endpoint is ever called. Synthetic data only.
//
// The day: first load (no news), front-desk edits, cancel-and-recreate (an automatic link and a possible rebooking), a
// write from the CRM whose answer is lost, an outage and the reconnect, a conflict that goes to the staff queue, an
// unknown status code, an appointment that goes missing and comes back. The assertions look at database state, events,
// change-feed origin and queue items at every step, then at the whole day.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  linkAttendee,
} from '../src/modules/inquiry/index.ts';
import { bindLocation, createConnection } from '../src/modules/integration/connections.ts';
import { registerUniteKinds } from '../src/modules/integration/index.ts';
import { type Clock, TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import {
  requestExternalWrite,
  type UniteAlerts,
  type UniteAppointment,
  UniteSimulator,
  type WatchAlerts,
} from '../src/platform/unite/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { fakeUnite } from './support/fake-unite.ts';

const START = '2026-06-02T06:00:00Z'; // 10:00 on 2 June in Dubai
const MIN = 60_000;
const clock = new (class implements Clock {
  #c = new TestClock(START);
  now(): Date {
    return this.#c.now();
  }
  advance(ms: number): void {
    this.#c.advance(ms);
  }
})();

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let registry: WorkRegistry;
let sim: UniteSimulator;
let fake: ReturnType<typeof fakeUnite>;
let connectionId = '';
const loc: Record<'C-1' | 'C-2', string> = { 'C-1': '', 'C-2': '' };
const alerts: { kind: string; info: Record<string, unknown> }[] = [];
const recording: UniteAlerts & WatchAlerts = {
  massAbsence: (i) => alerts.push({ kind: 'mass_absence', info: i }),
  windowFailed: (i) =>
    alerts.push({ kind: i.code === 'auth' ? 'connection_unhealthy' : 'window_failed', info: i }),
  absenceOfSuccess: (i) => alerts.push({ kind: 'absence_of_success', info: i }),
  absenceCleared: (i) => alerts.push({ kind: 'absence_cleared', info: i }),
  contractCheck: (i) => alerts.push({ kind: i.ok ? 'contract_ok' : 'contract_failed', info: i }),
  quietTooLong: (i) => alerts.push({ kind: 'quiet', info: i }),
};

const q = <T>(fn: (db: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]['db']) => Promise<T>) =>
  t.db.withTenant(A.tenantId, ({ db }) => fn(db));
const count = (table: string, where = sql`true`) =>
  q(async (db) =>
    Number(
      (await sql<{ n: number }>`select count(*)::int as n from ${sql.raw(table)} where ${where}`.execute(db))
        .rows[0]?.n,
    ),
  );
const events = (type: string) => count('platform.business_event', sql`type = ${type}`);
const pools = () =>
  (['a', 'b'] as const).map(
    (pool) => new WorkerPool(t.db, registry, clock, { pool, workerId: `day-${pool}`, concurrency: 1 }),
  );
/** Run every due work item of both pools until nothing is due (the clock does not move). */
async function settle(): Promise<void> {
  for (let i = 0; i < 400; i++) {
    let ran = 0;
    for (const p of pools()) ran += (await p.runOnce()).length;
    if (ran === 0) return;
  }
  throw new Error('the queue did not settle');
}
/** The clock moves in five-minute steps (the near cadence), and everything due runs after each step. */
async function pass(minutes: number): Promise<void> {
  for (let left = minutes; left > 0; left -= 5) {
    clock.advance(Math.min(5, left) * MIN);
    await settle();
  }
}

const appt = (
  id: string,
  clinic: 'C-1' | 'C-2',
  start: string,
  over: Partial<UniteAppointment> = {},
): UniteAppointment => ({
  AppointmentId: id,
  ClinicId: clinic,
  DoctorId: clinic === 'C-1' ? 'D-1' : 'D-2',
  PatientPIN: `P-${id}`,
  PatientName: `Patient ${id}`,
  PatientMobile: `+97150${String(1000000 + [...id].reduce((n, ch) => n + ch.charCodeAt(0), 0)).slice(1)}`,
  StartTime: start,
  EndTime: `${start.slice(0, 11)}${String(Number(start.slice(11, 13))).padStart(2, '0')}:30`,
  StatusCode: 'AAC',
  VisitType: 'Check-up',
  ...over,
});
const connectionHealth = () =>
  q(
    async (db) =>
      (
        await sql<{
          health: string;
        }>`select health from platform.unite_connection where id = ${connectionId}`.execute(db)
      ).rows[0]?.health,
  );
const lastSuccess = () =>
  q(
    async (db) =>
      (
        await sql<{
          t: Date | null;
        }>`select last_success_at as t from platform.unite_connection where id = ${connectionId}`.execute(db)
      ).rows[0]?.t,
  );
const linkRow = (id: string) =>
  q(
    async (db) =>
      (
        await sql<{
          booking_id: string;
          sync_state: string;
          raw_status: string;
          fingerprint: string;
          contact_id: string;
          attendee_id: string;
        }>`
        select l.booking_id, l.sync_state, l.raw_status, l.fingerprint, a.contact_id, a.id as attendee_id
          from platform.booking_external_link l join platform.booking_attendee a on a.booking_id = l.booking_id
         where l.appointment_id = ${id}`.execute(db)
      ).rows[0],
  );
const bookingRow = (id: string) =>
  q(
    async (db) =>
      (
        await sql<{
          status: string;
          starts_at: Date;
          version: number;
          rebooked: string | null;
          a_status: string;
        }>`
        select b.status, b.starts_at, b.version, b.rebooked_booking_id as rebooked, a.status as a_status
          from platform.booking b join platform.booking_external_link l on l.booking_id = b.id
          join platform.booking_attendee a on a.booking_id = b.id where l.appointment_id = ${id}`.execute(db)
      ).rows[0],
  );
const items = (kind?: string) =>
  q(
    async (db) =>
      (
        await sql<{
          kind: string;
          state: string;
          resolution: string | null;
          appointment_id: string;
          related_booking_id: string | null;
        }>`
        select kind, state, resolution, appointment_id, related_booking_id from platform.sync_attention_item
         ${kind ? sql`where kind = ${kind}` : sql``} order by created_at, id`.execute(db)
      ).rows,
  );
const ictx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]): InquiryCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
  origin: 'user',
});

beforeAll(async () => {
  t = await createTestDb();
  sim = new UniteSimulator();
  fake = fakeUnite(sim);
  const secrets = new InMemorySecretStore();
  registry = new WorkRegistry();
  registry.register(feedSequencerKind(clock, () => registry));
  registerUniteKinds(registry, {
    clock,
    bus: new EventBus(registry, clock),
    secrets,
    hosts: { sandboxUrl: 'https://unite.test.invalid' },
    fetch: fake.fetch,
    alerts: recording,
    pacerGapMs: 0,
    writesEnabled: true,
  });
  A = await makeTenant(t.db, 'Clinic Day', 'AE');
  loc['C-1'] = A.locationIds[0] as string;
  loc['C-2'] = (
    await q(
      async (db) =>
        (
          await sql<{
            id: string;
          }>`insert into platform.location (name, country_code, time_zone, phone_country)
          values ('Second clinic', 'AE', 'Asia/Dubai', 'AE') returning id`.execute(db)
        ).rows[0],
    )
  )?.id as string;
  sim.seedClinics([
    { ClinicId: 'C-1', Name: 'Clinic One' },
    { ClinicId: 'C-2', Name: 'Clinic Two' },
  ]);
  sim.seedDoctors([
    { DoctorId: 'D-1', ClinicId: 'C-1', Name: 'Dr One' },
    { DoctorId: 'D-2', ClinicId: 'C-2', Name: 'Dr Two' },
  ]);
  const ref = await secrets.put(
    A.tenantId,
    'unite_connection',
    JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
  );
  await t.db.withTenant(A.tenantId, async (tx) => {
    const c = {
      tx,
      clock,
      registry,
      actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
      origin: 'user' as const,
    };
    connectionId = (
      await createConnection(c, { name: 'Clinic day', environment: 'sandbox', credentialRef: ref })
    ).id;
    await bindLocation(c, connectionId, { locationId: loc['C-1'], externalClinicId: 'C-1' });
    await bindLocation(c, connectionId, { locationId: loc['C-2'], externalClinicId: 'C-2' });
    await ensureInquirySetup(ictx(tx));
  });
});
afterAll(async () => {
  await t?.dispose();
});

describe('a simulated clinic day (the M3 exit)', () => {
  it('1. first load: the existing day arrives as data, not as news', async () => {
    const day1 = [
      '11:00',
      '12:00',
      '13:00',
      '14:00',
      '15:00',
      '16:00',
      '17:00',
      '11:00',
      '12:00',
      '13:00',
      '14:00',
      '15:00',
    ];
    sim.seed('C-1', [
      ...day1.map((h, i) =>
        appt(`C1-${String(i + 1).padStart(2, '0')}`, 'C-1', `2026-06-0${i < 7 ? 2 : 3} ${h}`),
      ),
      appt('C1-13', 'C-1', '2026-06-01 10:00', { StatusCode: 'APH' }), // yesterday, attended
      appt('C1-14', 'C-1', '2026-06-22 10:00'), // 20 days out: the far window
    ]);
    sim.seed(
      'C-2',
      ['11:00', '12:00', '13:00'].map((h, i) => appt(`C2-0${i + 1}`, 'C-2', `2026-06-02 ${h}`)),
    );
    // one patient with two appointments (one PIN: one Contact)
    sim.seed('C-2', [appt('C2-04', 'C-2', '2026-06-04 11:00', { PatientPIN: 'P-C2-01' })]);
    await pass(15);
    expect(await count('platform.booking')).toBe(2 + 12 + 3 + 1);
    expect(await count('platform.booking_external_link')).toBe(18);
    expect(await count('contact.external_ref')).toBe(17); // two appointments of one PIN: one Contact
    expect(await events('booking.created')).toBe(0); // no confirmation or reminder is triggered by the first load
    expect(await count('platform.business_event')).toBe(0);
    const origins = await q(async (db) =>
      (
        await sql<{
          origin: string;
        }>`select distinct origin from platform.change_entry where entity_type = 'booking'`.execute(db)
      ).rows.map((r) => r.origin),
    );
    expect(origins).toEqual(['import']);
    for (const kind of ['near', 'recent', 'far', 'nightly']) {
      expect(
        await count(
          'platform.unite_window_state',
          sql`window_kind = ${kind} and first_load_completed_at is not null`,
        ),
        kind,
      ).toBe(2);
    }
    expect(await count('platform.resource_occupancy')).toBe(0);
    expect((await bookingRow('C1-13'))?.a_status).toBe('attended');
    expect(await items()).toEqual([]);
    expect(alerts.filter((a) => a.kind === 'mass_absence' || a.kind === 'window_failed')).toEqual([]);
  });

  it('2. front-desk edits: a move, a confirmation, an attendance and a walk-in are news (sync origin, events)', async () => {
    const before = await bookingRow('C1-01');
    sim.editAppointment('C1-01', { StartTime: '2026-06-02 11:30', EndTime: '2026-06-02 12:00' });
    sim.updateAppointmentStatus('C1-02', 'ACF');
    sim.updateAppointmentStatus('C1-03', 'APH');
    sim.seed('C-1', [appt('C1-W1', 'C-1', '2026-06-02 18:00')]); // a walk-in booked at the desk
    await pass(6);
    expect(await events('booking.rescheduled')).toBe(1);
    expect(await events('attendance.changed')).toBe(2);
    expect(await events('booking.created')).toBe(1);
    const walkIn = await q(
      async (db) =>
        (
          await sql<{
            origin: string;
          }>`select origin from platform.business_event where type = 'booking.created'`.execute(db)
        ).rows[0]?.origin,
    );
    expect(walkIn).toBe('sync');
    expect((await bookingRow('C1-01'))?.version).toBe((before?.version as number) + 1);
    expect((await bookingRow('C1-02'))?.a_status).toBe('confirmed');
    expect((await bookingRow('C1-03'))?.a_status).toBe('attended');
    expect(await count('platform.booking')).toBe(19);
  });

  it('3. cancel and recreate: a cancellation with one open Inquiry is linked to its new appointment; one without goes to the staff queue', async () => {
    // the person of C1-04 has an open Inquiry linked to the appointment
    const four = await linkRow('C1-04');
    await t.db.withTenant(A.tenantId, async (tx) => {
      const inq = await createInquiry(ictx(tx), {
        contactId: four?.contact_id as string,
        locationId: loc['C-1'],
      });
      await linkAttendee(ictx(tx), inq.id, {
        bookingAttendeeId: four?.attendee_id as string,
        method: 'exact',
      });
    });
    sim.updateAppointmentStatus('C1-04', 'CVI');
    sim.updateAppointmentStatus('C1-05', 'CVI');
    await pass(6); // the cancellations are detected
    expect(await events('booking.cancelled')).toBe(2);
    expect((await bookingRow('C1-04'))?.status).toBe('cancelled');
    // ten minutes later the front desk created the replacements (same PINs, same clinic)
    sim.seed('C-1', [
      appt('C1-04b', 'C-1', '2026-06-03 12:00', { PatientPIN: 'P-C1-04' }),
      appt('C1-05b', 'C-1', '2026-06-03 13:00', { PatientPIN: 'P-C1-05' }),
    ]);
    await pass(6);
    const old4 = await bookingRow('C1-04');
    const new4 = await linkRow('C1-04b');
    expect(old4?.rebooked).toBe(new4?.booking_id); // linked, marked rebooked
    expect(await events('booking.rebooked')).toBe(1);
    const inquiryFollows = await q(
      async (db) =>
        (
          await sql<{
            n: number;
          }>`select count(*)::int as n from platform.rv_inquiry_attendee where booking_attendee_id = ${new4?.attendee_id}`.execute(
            db,
          )
        ).rows[0]?.n,
    );
    expect(inquiryFollows).toBe(1);
    // the second pair: no open Inquiry, so a person decides
    expect((await bookingRow('C1-05'))?.rebooked).toBeNull();
    const queue = await items('possible_rebooking');
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ appointment_id: 'C1-05b', state: 'open' });
  });

  it('4. a write from the CRM whose answer is lost: reconciled by the re-read, written once, the next poll sees no change', async () => {
    const six = await linkRow('C1-06');
    sim.writes.length = 0;
    sim.injectWriteFault('timeout_after_apply');
    await t.db.withTenant(A.tenantId, (tx) =>
      requestExternalWrite(tx, registry, clock, {
        connectionId,
        bookingId: six?.booking_id as string,
        appointmentKey: 'C1-06',
        kind: 'reschedule',
        change: { start: '2026-06-02T15:00:00.000Z', end: '2026-06-02T15:30:00.000Z' }, // 19:00 to 19:30 in Dubai
      }),
    );
    await pass(6);
    expect(sim.writes.filter((w) => w.startsWith('reschedule:'))).toHaveLength(1);
    expect(sim.getAppointment('C1-06')?.StartTime).toBe('2026-06-02 19:00');
    const op = await q(
      async (db) =>
        (
          await sql<{
            state: string;
          }>`select state from platform.external_operation where appointment_key = 'C1-06'`.execute(db)
        ).rows[0],
    );
    expect(op?.state).toBe('applied_in_external');
    const versionAfterWrite = (await bookingRow('C1-06'))?.version;
    await pass(6); // the poll reads the same appointment again: unchanged, no news
    expect((await bookingRow('C1-06'))?.version).toBe(versionAfterWrite);
    // the CRM booking followed Unite's confirmed record (once): 19:00 in Dubai is 15:00Z; the poll then saw no change
    expect(new Date((await bookingRow('C1-06'))?.starts_at as Date).toISOString()).toBe(
      '2026-06-02T15:00:00.000Z',
    );
    expect(await events('booking.rescheduled')).toBe(2); // the front-desk move of step 2 and this confirmed write
  });

  it('5. a refused credential: the connection is unhealthy and NOTHING is asked of Unite while it is held; the reconnect resumes the polls', async () => {
    sim.invalidateRefresh();
    sim.injectFault('auth_failure');
    await pass(6);
    expect(await connectionHealth()).toBe('unhealthy');
    expect(alerts.some((a) => a.kind === 'connection_unhealthy')).toBe(true);
    // held: another half hour passes and Unite is not asked for anything (reads included: the fake sees every request)
    const asked = fake.calls.length;
    await pass(30);
    expect(fake.calls.length).toBe(asked);
    // Unite accepts the credential again; the admin resumes the connection (the resume route's effect: health and
    // failures reset; the route itself is tested in unite-connection-api.test.ts)
    sim.restoreAuth();
    await q((db) =>
      sql`update platform.unite_connection set health = 'healthy', consecutive_failures = 0 where id = ${connectionId}`.execute(
        db,
      ),
    );
    const successBefore = await lastSuccess();
    await pass(12);
    expect(fake.calls.length).toBeGreaterThan(asked);
    expect(new Date((await lastSuccess()) as Date).getTime()).toBeGreaterThan(
      new Date(successBefore as Date).getTime(),
    );
    expect(await connectionHealth()).toBe('healthy');
  });

  it('5b. a network outage (every call times out): the polls back off, ONE absence alert per Location rises after 30 minutes and clears when Unite is back', async () => {
    const raised = () => alerts.filter((a) => a.kind === 'absence_of_success').length;
    const cleared = () => alerts.filter((a) => a.kind === 'absence_cleared').length;
    const raisedBefore = raised();
    const clearedBefore = cleared();
    sim.setOutage(true);
    await pass(45);
    expect(await connectionHealth()).toBe('healthy'); // a timeout is not a refused credential
    expect(alerts.some((a) => a.kind === 'window_failed')).toBe(true);
    expect(raised() - raisedBefore).toBe(2); // one per Location, not one per poll
    await pass(20); // more silence: no second alert
    expect(raised() - raisedBefore).toBe(2);
    expect(await count('platform.unite_window_state', sql`success_alert_at is not null`)).toBe(2);
    // Unite is back: the backed-off polls resume within their cap (an hour) and the alerts clear
    sim.setOutage(false);
    await pass(75);
    expect(cleared() - clearedBefore).toBe(2);
    expect(await count('platform.unite_window_state', sql`success_alert_at is not null`)).toBe(0);
    // nothing was lost or doubled by the outage: the same bookings, no duplicates
    expect(await count('platform.booking')).toBe(await count('platform.booking_external_link'));
  });

  it('6. a conflict goes to the staff queue: the front desk edits the appointment while the CRM wants to move it', async () => {
    const seven = await linkRow('C1-07');
    sim.writes.length = 0;
    await t.db.withTenant(A.tenantId, (tx) =>
      requestExternalWrite(tx, registry, clock, {
        connectionId,
        bookingId: seven?.booking_id as string,
        appointmentKey: 'C1-07',
        kind: 'reschedule',
        change: { start: '2026-06-03T16:00:00.000Z', end: '2026-06-03T16:30:00.000Z' },
      }),
    );
    sim.editAppointment('C1-07', { DoctorId: 'D-9' }); // someone changed the doctor in Unite before the write ran
    await settle();
    expect(sim.writes).toEqual([]); // nothing was sent over the top of their edit
    const conflict = await items('operation_conflict');
    expect(conflict).toHaveLength(1);
    expect(conflict[0]).toMatchObject({ appointment_id: 'C1-07', state: 'open' });
  });

  it('7. an unknown status code keeps the last status and is queued', async () => {
    const before = (await bookingRow('C1-08'))?.a_status;
    sim.updateAppointmentStatus('C1-08', 'ZZZ');
    await pass(6);
    expect((await bookingRow('C1-08'))?.a_status).toBe(before);
    expect((await linkRow('C1-08'))?.raw_status).toBe('ZZZ');
    expect((await items('unknown_status')).map((i) => i.appointment_id)).toEqual(['C1-08']);
  });

  it('8. an appointment that goes missing is held and confirmed by a wide window, never cancelled; it comes back by itself', async () => {
    const gone = sim.getAppointment('C1-09') as UniteAppointment;
    sim.deleteAppointment('C1-09');
    await pass(6);
    expect((await linkRow('C1-09'))?.sync_state).toBe('missing_in_external');
    expect((await bookingRow('C1-09'))?.status).toBe('booked');
    expect((await items('missing')).map((i) => i.state)).toEqual(['open']);
    // the nightly window runs: still gone, so a person is asked
    clock.advance(25 * 60 * MIN); // the night passes: the nightly window, a wide one, runs again
    await settle();
    expect((await linkRow('C1-09'))?.sync_state).toBe('needs_attention');
    expect((await bookingRow('C1-09'))?.status).toBe('booked'); // still not cancelled
    // it was a glitch: Unite shows it again
    sim.seed('C-1', [gone]);
    await pass(6);
    expect((await linkRow('C1-09'))?.sync_state).toBe('in_sync');
    expect(
      (await items())
        .filter((i) => i.appointment_id === 'C1-09')
        .map((i) => [i.kind, i.state, i.resolution])
        .sort(),
    ).toEqual([
      ['missing', 'resolved', 'restored'],
      ['needs_attention', 'resolved', 'restored'],
    ]);
  });

  it('9. an appointment moved outside the narrow window is missing there and found in the wider one: the booking follows, nothing is cancelled (A9 case 4)', async () => {
    // C1-12 is on 3 June, today in the near window; the front desk moves it 19 days out, where only the far window looks
    sim.editAppointment('C1-12', { StartTime: '2026-06-22 11:00', EndTime: '2026-06-22 11:30' });
    await pass(6);
    expect((await linkRow('C1-12'))?.sync_state).toBe('missing_in_external'); // the near window no longer sees it
    expect((await bookingRow('C1-12'))?.status).toBe('booked');
    await pass(65); // the far window (hourly) reads it and finds it at its new time
    const after = await bookingRow('C1-12');
    expect(new Date(after?.starts_at as Date).toISOString()).toBe('2026-06-22T07:00:00.000Z'); // 11:00 in Dubai
    expect(after?.status).toBe('booked');
    expect((await linkRow('C1-12'))?.sync_state).toBe('in_sync');
    expect(
      (await items('missing')).filter((i) => i.appointment_id === 'C1-12').map((i) => i.resolution),
    ).toEqual(['restored']);
  });

  it('the whole day: no duplicate booking, no occupancy rows, the right events and queue, and nothing personal outside the Contact', async () => {
    // one booking per Unite appointment, and every live appointment is in the CRM
    expect(await count('platform.booking')).toBe(await count('platform.booking_external_link'));
    const links = await q(async (db) =>
      (
        await sql<{
          appointment_id: string;
        }>`select appointment_id from platform.booking_external_link`.execute(db)
      ).rows.map((r) => r.appointment_id),
    );
    expect(new Set(links).size).toBe(links.length);
    for (const id of ['C1-01', 'C1-02', 'C1-03', 'C1-06', 'C2-01', 'C1-W1', 'C1-04b'])
      expect(links).toContain(id);
    expect(await count('platform.resource_occupancy')).toBe(0);
    // events of the day: three new appointments after the first load (the walk-in and the two replacements)
    expect(await events('booking.created')).toBe(3);
    expect(await events('booking.cancelled')).toBe(2);
    const open = (await items())
      .filter((i) => i.state === 'open')
      .map((i) => i.kind)
      .sort();
    expect(open).toEqual(['operation_conflict', 'possible_rebooking', 'unknown_status']);
    // the change feed numbers every entry
    // The sequencer numbers entries only when no older transaction is open anywhere in the cluster; when one is (another
    // test file in a loaded run) it asks to run again ONE SECOND LATER ON THE PLATFORM CLOCK. So the test clock has to
    // move on, or that follow-up never becomes due.
    let unnumbered = -1;
    for (let i = 0; i < 40 && unnumbered !== 0; i++) {
      await settle();
      unnumbered = await count('platform.change_entry', sql`seq is null`);
      if (unnumbered !== 0) {
        clock.advance(2_000);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    expect(unnumbered).toBe(0);
    // no name, PIN or mobile in any queue, work item, operation, audit row, event or change entry
    const root = await t.raw('postgres');
    const text = (
      await root.query(
        `select concat_ws(' ',
           (select string_agg(x::text, ' ') from platform.work_item x),
           (select string_agg(x::text, ' ') from platform.sync_attention_item x),
           (select string_agg(x::text, ' ') from platform.external_operation x),
           (select string_agg(x::text, ' ') from platform.audit_log x),
           (select string_agg(x::text, ' ') from platform.business_event x),
           (select string_agg(x::text, ' ') from platform.change_entry x)) as t`,
      )
    ).rows[0].t as string;
    expect(text.length).toBeGreaterThan(1000);
    expect(text).not.toMatch(/Patient C[12]-|P-C[12]-|\+97150\d{6}/);
    expect(JSON.stringify(alerts)).not.toMatch(/Patient C[12]-|P-C[12]-|\+97150\d{6}|app_key|Bearer/);
    // no unexpected alert: no mass absence, no contract failure
    expect(alerts.filter((a) => ['mass_absence', 'contract_failed'].includes(a.kind))).toEqual([]);
  });
});
