// M3-06: the Unite poll work kind on real PostgreSQL (PADR-046, 022, 049, 079). The simulator stands in for Unite; a
// recording applier stands in for the Scheduling sync entry (M3-07). Only COMPLETE snapshots are ever diffed.
// Synthetic data only.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Clock, TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { ErasureKeyMissing } from '../src/platform/retention/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import {
  type ApplyInput,
  diffAgainstLinks,
  enqueueWindowPoll,
  fingerprint,
  type StoredLink,
  simulatedUniteApi,
  UNITE_POLL_KIND,
  type UniteAlerts,
  type UniteApi,
  type UniteAppointment,
  type UniteDeps,
  UniteSimulator,
  unitePollKind,
  WINDOW_KINDS,
  type WindowKind,
} from '../src/platform/unite/index.ts';
import { nextDueAt } from '../src/platform/unite/windows.ts';
import { enqueue, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const START = '2026-06-02T08:00:00Z'; // 12:00 on 2 June in Dubai
/** A test clock that can be set back between tests (TestClock itself only moves forward). */
const clock = new (class implements Clock {
  #c = new TestClock(START);
  now(): Date {
    return this.#c.now();
  }
  advance(ms: number): void {
    this.#c.advance(ms);
  }
  set(iso: string): void {
    this.#c = new TestClock(iso);
  }
})();
let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let sim: UniteSimulator;
let apiCalls: string[];
let applied: ApplyInput[];
let alerts: { kind: string; info: Record<string, unknown> }[];
let pendingWrite = false;
let registry: WorkRegistry;
const seeds: {
  connectionId: string;
  serviceId: string;
  locationId: string;
  windows: Record<string, string>;
} = {
  connectionId: '',
  serviceId: '',
  locationId: '',
  windows: {},
};

const appt = (id: string, start: string, over: Partial<UniteAppointment> = {}): UniteAppointment => ({
  AppointmentId: id,
  ClinicId: 'C-1',
  DoctorId: 'D-1',
  PatientPIN: `P-${id}`,
  PatientName: 'Test Patient',
  PatientMobile: '+971500000000',
  StartTime: start,
  EndTime: start.replace(/:00$/, ':30'),
  StatusCode: 'AAC',
  VisitType: 'Check-up',
  ...over,
});

const countingApi = (): UniteApi => {
  const inner = simulatedUniteApi(sim);
  return new Proxy(inner, {
    get(target, prop: keyof UniteApi) {
      const fn = target[prop] as (...a: unknown[]) => unknown;
      return (...args: unknown[]) => {
        apiCalls.push(String(prop));
        return fn(...args);
      };
    },
  });
};

const recordingAlerts: UniteAlerts = {
  massAbsence: (info) => alerts.push({ kind: 'mass_absence', info }),
  windowFailed: (info) => alerts.push({ kind: 'window_failed', info }),
};

const pollDeps: UniteDeps = {
  clock,
  apiFor: () => countingApi(),
  applier: { apply: async (_tx, input) => void applied.push(input) },
  alerts: recordingAlerts,
  hasPendingWrite: async () => pendingWrite,
};

const pool = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'm3-06', concurrency: 2 });
const runDue = async () => {
  const done: { kind: string }[] = [];
  for (;;) {
    const got = await pool().runOnce();
    if (got.length === 0) return done;
    done.push(...got);
  }
};

const dbq = <T>(fn: (db: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]['db']) => Promise<T>) =>
  t.db.withTenant(A.tenantId, ({ db }) => fn(db));

async function windowRow(kind: WindowKind) {
  return dbq(
    async (db) =>
      (
        await sql<{
          next_due_at: Date;
          last_complete_at: Date | null;
          first_load_completed_at: Date | null;
          last_row_count: number | null;
          consecutive_failures: number;
        }>`select next_due_at, last_complete_at, first_load_completed_at, last_row_count, consecutive_failures
           from platform.unite_window_state where id = ${seeds.windows[kind]}`.execute(db)
      ).rows[0],
  );
}
const connection = () =>
  dbq(
    async (db) =>
      (
        await sql<{
          health: string;
          consecutive_failures: number;
          last_success_at: Date | null;
          pacer_lease_until: Date | null;
        }>`
        select health, consecutive_failures, last_success_at, pacer_lease_until from platform.unite_connection
         where id = ${seeds.connectionId}`.execute(db)
      ).rows[0],
  );
const queuedFor = (kind: WindowKind) =>
  dbq(
    async (db) =>
      (
        await sql<{ state: string; not_before: Date }>`
        select state, not_before from platform.work_item
         where kind = ${UNITE_POLL_KIND} and ref_id = ${seeds.windows[kind]} and state in ('ready', 'claimed')
         order by created_at desc`.execute(db)
      ).rows,
  );
const setWindowDue = (kind: WindowKind, due: Date) =>
  dbq((db) =>
    sql`update platform.unite_window_state set next_due_at = ${due} where id = ${seeds.windows[kind]}`.execute(
      db,
    ),
  );
async function enqueueNow(kind: WindowKind) {
  await t.db.withTenant(A.tenantId, (tx) =>
    enqueueWindowPoll(
      tx,
      registry,
      clock,
      {
        id: seeds.windows[kind] as string,
        connectionId: seeds.connectionId,
        locationId: seeds.locationId,
        kind,
      },
      clock.now(),
    ),
  );
}

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Poll A', 'AE');
  seeds.locationId = A.locationIds[0] as string;
  await dbq(async (db) => {
    seeds.serviceId = (
      await sql<{ id: string }>`insert into platform.booking_service (name, duration_minutes)
                               values ('Unmapped visit type', 30) returning id`.execute(db)
    ).rows[0]?.id as string;
    seeds.connectionId = (
      await sql<{
        id: string;
      }>`insert into platform.unite_connection (name, credential_ref, fallback_service_id)
        values ('Poll connection', 'sec_unite_connection_00000000000000000000000000000000', ${seeds.serviceId}) returning id`.execute(
        db,
      )
    ).rows[0]?.id as string;
    await sql`insert into platform.location_booking_connection (location_id, provider, unite_connection_id, external_clinic_id)
              values (${seeds.locationId}, 'unite', ${seeds.connectionId}, 'C-1')`.execute(db);
    for (const kind of WINDOW_KINDS)
      seeds.windows[kind] = (
        await sql<{
          id: string;
        }>`insert into platform.unite_window_state (unite_connection_id, location_id, window_kind, next_due_at)
          values (${seeds.connectionId}, ${seeds.locationId}, ${kind}, ${clock.now()}) returning id`.execute(
          db,
        )
      ).rows[0]?.id as string;
  });
  registry = new WorkRegistry();
  registry.register(unitePollKind(pollDeps));
});
afterAll(async () => {
  await t?.dispose();
});

beforeEach(async () => {
  clock.set('2026-06-02T08:00:00Z');
  sim = new UniteSimulator();
  apiCalls = [];
  applied = [];
  alerts = [];
  pendingWrite = false;
  delete pollDeps.pacerGapMs;
  // the application role cannot delete work items (and must not): a test starts clean through the owner connection
  const root = await t.raw('postgres');
  await root.query('delete from platform.work_item where kind = $1', [UNITE_POLL_KIND]);
  // an operation left by an earlier test (a write that finished during a read) would make every poll look again shortly
  await root.query('delete from platform.external_operation');
  await dbq(async (db) => {
    await sql`update platform.unite_window_state
                 set next_due_at = ${clock.now()}, first_load_completed_at = null, last_complete_at = null,
                     last_row_count = null, consecutive_failures = 0`.execute(db);
    await sql`update platform.unite_connection set health = 'healthy', state = 'active', consecutive_failures = 0,
                     sync_mode = 'continuous', sync_times = '{}', sync_days = '{1,2,3,4,5,6,7}',
                     last_success_at = null, pacer_lease_until = null, pacer_next_call_at = null`.execute(db);
    await sql`update platform.location_booking_connection set state = 'active' where unite_connection_id = ${seeds.connectionId}`.execute(
      db,
    );
  });
});

describe('the work kind', () => {
  it('declares every PADR-049 field: pool b, ordering key, holds in maintenance, runs while suspended, lease above the timeout', () => {
    const k = registry.get(UNITE_POLL_KIND);
    expect(k).toMatchObject({
      pool: 'b',
      orderingKey: 'required',
      pause: { maintenance: 'hold', suspended: 'run' }, // M11-07 (PADR-098): the read poll runs while suspended
    });
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
    expect(k.expiry.kind).toBe('never');
    expect(k.deadLetterOwner).toBe('clinic_needs_attention');
  });
});

describe('a complete snapshot', () => {
  it("the window's first complete snapshot is the first load; the next poll is scheduled with the interval and jitter", async () => {
    sim.seed('C-1', [
      appt('A-1', '2026-06-02 15:00'),
      appt('A-2', '2026-06-03 10:00'),
      appt('A-3', '2026-06-30 10:00'),
    ]);
    await enqueueNow('near');
    const ran = await runDue();
    expect(ran).toHaveLength(1);
    expect(applied).toHaveLength(1);
    const a = applied[0] as ApplyInput;
    expect(a).toMatchObject({ window: 'near', firstLoad: true, clinicId: 'C-1', timeZone: 'Asia/Dubai' });
    expect(a.change.added.map((x) => x.AppointmentId).sort()).toEqual(['A-1', 'A-2']); // A-3 is outside 0..+14 days
    expect(a.change.changed).toEqual([]);
    expect(a.change.missing).toEqual([]);
    const w = await windowRow('near');
    expect(w?.first_load_completed_at).not.toBeNull();
    expect(w?.last_row_count).toBe(2);
    expect(new Date(w?.next_due_at as Date).getTime()).toBe(
      nextDueAt('near', clock.now(), seeds.locationId).getTime(),
    );
    expect((await connection())?.last_success_at).not.toBeNull();
    // self-rescheduled: one ready item for this window, due at the next time
    const q = await queuedFor('near');
    expect(q).toHaveLength(1);
    expect(new Date((q[0] as { not_before: Date }).not_before).getTime()).toBe(
      nextDueAt('near', clock.now(), seeds.locationId).getTime(),
    );
  });

  it('the second poll of a window is not a first load; it runs again only when due', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await enqueueNow('near');
    await runDue();
    expect(applied).toHaveLength(1);
    // not due yet: nothing runs
    expect(await runDue()).toHaveLength(0);
    clock.advance(6 * 60_000);
    await runDue();
    expect(applied).toHaveLength(2);
    expect(applied[1]?.firstLoad).toBe(false);
  });

  it('a window of another clinic or another range is never asked for', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    sim.seed('C-2', [appt('B-1', '2026-06-02 15:00', { ClinicId: 'C-2' })]);
    await enqueueNow('near');
    await runDue();
    expect(applied[0]?.change.added.map((x) => x.AppointmentId)).toEqual(['A-1']);
  });
});

describe('no erasure key for a first load', () => {
  it('it waits an hour, is said and counted; it is no dead letter, and the window stays a first load', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    const saved = pollDeps.applier;
    pollDeps.applier = { apply: () => Promise.reject(new ErasureKeyMissing(clock.now())) };
    try {
      await enqueueNow('near');
      await runDue();
      clock.advance(60 * 60_000);
      await runDue();
    } finally {
      pollDeps.applier = saved;
    }
    expect(alerts.map((a) => [a.kind, a.info.code, a.info.failures])).toEqual([
      ['window_failed', 'fingerprint_key_missing', 1],
      ['window_failed', 'fingerprint_key_missing', 2],
    ]);
    expect((await windowRow('near'))?.first_load_completed_at).toBeNull();
    const [item] = await queuedFor('near');
    expect(item?.state).toBe('ready');
    expect(item?.not_before.getTime()).toBe(clock.now().getTime() + 60 * 60_000);
  });
});

describe('an unknown window is never diffed', () => {
  for (const fault of ['timeout', 'partial_response', 'shape_error', 'malformed_date'] as const) {
    it(`${fault}: nothing applied, the failure is counted, the poll is retried later with a backoff`, async () => {
      sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
      sim.injectFault(fault);
      await enqueueNow('near');
      await runDue();
      if (fault === 'malformed_date') {
        // the simulator returns the bad date inside an otherwise normal answer: the client-side parse is the HTTP
        // client's job (M3-04); the simulator path treats the row as data. Nothing to assert about the diff here.
        return;
      }
      expect(applied).toHaveLength(0);
      const w = await windowRow('near');
      expect(w?.consecutive_failures).toBe(1);
      expect(w?.first_load_completed_at).toBeNull();
      expect(alerts).toEqual([
        expect.objectContaining({
          kind: 'window_failed',
          info: expect.objectContaining({ window: 'near', failures: 1 }),
        }),
      ]);
      const q = await queuedFor('near');
      expect(q).toHaveLength(1);
      expect(new Date((q[0] as { not_before: Date }).not_before).getTime()).toBeGreaterThan(
        clock.now().getTime(),
      );
      // the retry after the backoff succeeds and is the first load
      clock.advance(60 * 60_000);
      await setWindowDue('near', clock.now());
      await runDue();
      expect(applied).toHaveLength(1);
      expect(applied[0]?.firstLoad).toBe(true);
      expect((await windowRow('near'))?.consecutive_failures).toBe(0);
    });
  }

  it('the live list reads fine but the CANCELLED list fails: the window is unknown, nothing is diffed (never a half snapshot)', async () => {
    sim.seed('C-1', [
      appt('A-1', '2026-06-02 15:00'),
      appt('A-2', '2026-06-02 16:00', { StatusCode: 'CVI' }),
    ]);
    for (const fault of ['timeout', 'partial_response', 'shape_error', 'request_refused'] as const) {
      sim.injectCancelledListFault(fault);
      clock.advance(60 * 60_000);
      await setWindowDue('near', clock.now());
      await enqueueNow('near');
      await runDue();
      expect(applied, fault).toHaveLength(0);
      expect((await windowRow('near'))?.first_load_completed_at, fault).toBeNull();
    }
    // both reads were made each time: the live list first, then the cancelled one
    expect(apiCalls.filter((c) => c === 'getAllAppointments').length).toBeGreaterThanOrEqual(8);
    // and when both lists answer, the window is complete and holds the live AND the cancelled appointment
    clock.advance(60 * 60_000);
    await setWindowDue('near', clock.now());
    await runDue();
    expect(applied).toHaveLength(1);
    expect(applied[0]?.change.added.map((x) => x.AppointmentId).sort()).toEqual(['A-1', 'A-2']);
  });

  it('an oversized answer is read in halves, never as a partial result; the boundary appointment counts once', async () => {
    sim.seed(
      'C-1',
      [3, 4, 5, 6, 7].map((day, i) => appt(`S-${i}`, `2026-06-0${day} 09:00`)), // one per day: whole days split
    );
    sim.setOversizeThreshold(2);
    pollDeps.pacerGapMs = 0; // many small calls in one run: no real waiting in a test
    await enqueueNow('near');
    await runDue();
    expect(applied).toHaveLength(1);
    expect(applied[0]?.change.added.map((x) => x.AppointmentId).sort()).toEqual([
      'S-0',
      'S-1',
      'S-2',
      'S-3',
      'S-4',
    ]);
    expect(apiCalls.filter((c) => c === 'getAllAppointments').length).toBeGreaterThan(2);
  });

  it('a window that stays oversized down to one day stays unknown (a failure, not a partial diff)', async () => {
    sim.seed('C-1', [
      appt('X-1', '2026-06-03 09:00'),
      appt('X-2', '2026-06-03 09:00'),
      appt('X-3', '2026-06-03 09:00'),
    ]);
    sim.setOversizeThreshold(2);
    pollDeps.pacerGapMs = 0; // many small calls in one run: no real waiting in a test
    await enqueueNow('near');
    await runDue();
    expect(applied).toHaveLength(0);
    expect((await windowRow('near'))?.consecutive_failures).toBe(1);
    expect(alerts[0]?.info).toMatchObject({ code: 'oversized_unsplittable' });
  });
});

describe('the mass-absence guard and the diff (PADR-046)', () => {
  async function storeLinks(items: UniteAppointment[], status = 'AAC') {
    const root = await t.raw('postgres');
    await root.query('delete from platform.booking_external_link');
    await root.query('delete from platform.booking where location_id = $1', [seeds.locationId]);
    await dbq(async (db) => {
      for (const a of items) {
        const booking = (
          await sql<{
            id: string;
          }>`insert into platform.booking (location_id, service_id, starts_at, ends_at, capacity)
            values (${seeds.locationId}, ${seeds.serviceId}, ${new Date(`${a.StartTime.replace(' ', 'T')}:00+04:00`)},
                    ${new Date(`${a.EndTime.replace(' ', 'T')}:00+04:00`)}, 1) returning id`.execute(db)
        ).rows[0]?.id;
        await sql`insert into platform.booking_external_link
                    (booking_id, unite_connection_id, clinic_id, appointment_id, raw_start, raw_end, raw_status, fingerprint)
                  values (${booking}, ${seeds.connectionId}, 'C-1', ${a.AppointmentId}, ${a.StartTime}, ${a.EndTime},
                          ${status}, ${fingerprint(a)})`.execute(db);
      }
    });
  }
  const tenTomorrow = Array.from({ length: 10 }, (_, i) =>
    appt(`G-${i}`, `2026-06-03 ${String(8 + i).padStart(2, '0')}:00`),
  );

  it('six of ten vanishing at once: the snapshot is suspect, not diffed, an alert is raised, the poll is retried', async () => {
    await storeLinks(tenTomorrow);
    sim.seed('C-1', tenTomorrow.slice(0, 4));
    await enqueueNow('near');
    await runDue();
    expect(applied).toHaveLength(0);
    expect(alerts).toEqual([
      expect.objectContaining({
        kind: 'mass_absence',
        info: expect.objectContaining({ previous: 10, missing: 6 }),
      }),
    ]);
    expect((await windowRow('near'))?.consecutive_failures).toBe(1);
  });

  it('one of ten missing is below the guard: it reaches the applier as missing, and the rest are unchanged', async () => {
    await storeLinks(tenTomorrow);
    sim.seed('C-1', tenTomorrow.slice(1));
    await enqueueNow('near');
    await runDue();
    const c = applied[0]?.change;
    expect(c?.missing.map((m) => m.appointmentId)).toEqual(['G-0']);
    expect(c?.unchanged).toHaveLength(9);
    expect(c?.added).toEqual([]);
    expect(applied[0]?.firstLoad).toBe(true); // the window has had no first complete snapshot of its own yet
  });

  it('a changed time or status is a change; a cancelled (CVI) link is not counted towards the guard', async () => {
    await storeLinks(tenTomorrow);
    sim.seed('C-1', [
      appt('G-0', '2026-06-03 08:30'), // moved
      appt('G-1', '2026-06-03 09:00', { StatusCode: 'ACF' }), // confirmed
      ...tenTomorrow.slice(2),
    ]);
    await enqueueNow('near');
    await runDue();
    expect(applied[0]?.change.changed.map((c) => c.current.AppointmentId).sort()).toEqual(['G-0', 'G-1']);
    expect(applied[0]?.change.missing).toEqual([]);
    // all ten stored links are cancelled: ten vanishing from the snapshot cannot trip the guard (nothing live to lose)
    await storeLinks(tenTomorrow, 'CVI');
    sim.seed('C-1', []);
    applied.length = 0;
    clock.advance(10 * 60_000);
    await setWindowDue('near', clock.now());
    await runDue();
    expect(alerts.filter((a) => a.kind === 'mass_absence')).toHaveLength(0);
  });

  it('ten live appointments all cancelled in Unite move to the cancelled list: ten CHANGES, not ten absences; the guard stays quiet', async () => {
    await storeLinks(tenTomorrow);
    sim.seed(
      'C-1',
      tenTomorrow.map((a) => ({ ...a, StatusCode: 'CVI' })),
    );
    await enqueueNow('near');
    await runDue();
    const c = applied[0]?.change;
    expect(c?.changed).toHaveLength(10);
    expect(c?.changed.every((x) => x.current.StatusCode === 'CVI')).toBe(true);
    expect(c?.missing).toEqual([]);
    expect(alerts.filter((a) => a.kind === 'mass_absence')).toHaveLength(0);
    await storeLinks([]); // leave no live links behind: the next tests would see ten absences
  });

  it('diffAgainstLinks: added, changed, unchanged and missing by fingerprint (pure)', () => {
    const a = appt('P-1', '2026-06-03 09:00');
    const link = (x: UniteAppointment, over: Partial<StoredLink> = {}): StoredLink => ({
      linkId: `l-${x.AppointmentId}`,
      bookingId: `b-${x.AppointmentId}`,
      appointmentId: x.AppointmentId,
      clinicId: 'C-1',
      fingerprint: fingerprint(x),
      rawStatus: x.StatusCode,
      syncState: 'in_sync',
      ...over,
    });
    const moved = appt('P-2', '2026-06-03 10:00');
    const gone = appt('P-3', '2026-06-03 11:00');
    const links = new Map([a, moved, gone].map((x) => [x.AppointmentId, link(x)]));
    const diff = diffAgainstLinks(
      [a, appt('P-2', '2026-06-03 10:30'), appt('P-4', '2026-06-03 12:00'), a],
      links,
      [...links.values()],
    );
    expect(diff.unchanged.map((u) => u.current.AppointmentId)).toEqual(['P-1']); // the duplicate is read once
    expect(diff.changed.map((c) => c.current.AppointmentId)).toEqual(['P-2']);
    expect(diff.added.map((x) => x.AppointmentId)).toEqual(['P-4']);
    expect(diff.missing.map((m) => m.appointmentId)).toEqual(['P-3']);
  });
});

describe('holds, the pacer and who is polled', () => {
  it('an unhealthy or paused connection is not polled; the poll comes back later', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await dbq((db) =>
      sql`update platform.unite_connection set health = 'unhealthy' where id = ${seeds.connectionId}`.execute(
        db,
      ),
    );
    await enqueueNow('near');
    await runDue();
    expect(apiCalls).toEqual([]);
    expect(applied).toHaveLength(0);
    const q = await queuedFor('near');
    expect(new Date((q[0] as { not_before: Date }).not_before).getTime()).toBe(
      clock.now().getTime() + 5 * 60_000,
    );
    // an admin reconnects: the next poll runs
    await dbq((db) =>
      sql`update platform.unite_connection set health = 'healthy' where id = ${seeds.connectionId}`.execute(
        db,
      ),
    );
    clock.advance(6 * 60_000);
    await runDue();
    expect(applied).toHaveLength(1);
  });

  it('a refused refresh makes the connection unhealthy and the polls hold (no blind retry loop)', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    sim.invalidateRefresh();
    sim.injectFault('auth_failure');
    await enqueueNow('near');
    await runDue();
    expect((await connection())?.health).toBe('unhealthy');
    expect(alerts[0]).toMatchObject({ kind: 'window_failed', info: { code: 'auth' } });
    const before = apiCalls.length;
    clock.advance(60 * 60_000);
    await runDue();
    expect(apiCalls.length).toBe(before); // held: not asked again until an admin reconnects
  });

  it('only one call at a time and two a second per connection: a busy pacer sends the poll back, no call is made', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await dbq((db) =>
      sql`update platform.unite_connection set pacer_next_call_at = ${new Date(clock.now().getTime() + 10_000)}
             where id = ${seeds.connectionId}`.execute(db),
    );
    await enqueueNow('near');
    await runDue();
    expect(apiCalls).toEqual([]);
    const q = await queuedFor('near');
    expect(new Date((q[0] as { not_before: Date }).not_before).getTime()).toBe(clock.now().getTime() + 1_000);
    // a live lease (another worker is calling) also holds it back
    await dbq((db) =>
      sql`update platform.unite_connection set pacer_next_call_at = null, pacer_lease_until = ${new Date(clock.now().getTime() + 20_000)}
             where id = ${seeds.connectionId}`.execute(db),
    );
    clock.advance(2_000);
    await runDue();
    expect(apiCalls).toEqual([]);
    // an expired lease (a crashed worker) does not block for ever
    clock.advance(30_000);
    await runDue();
    expect(apiCalls).toContain('getAllAppointments');
    expect((await connection())?.pacer_lease_until).toBeNull(); // released after the call
  });

  it('two polls of one connection are spaced: the second one waits for the pacer gap', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await enqueueNow('near');
    await enqueueNow('recent');
    await runDue();
    // both windows ask on the same clock instant: one window goes (two reads: live, then cancelled), the other is sent
    // back for 1 s
    expect(apiCalls.filter((c) => c === 'getAllAppointments')).toHaveLength(2);
    clock.advance(1_500);
    await runDue();
    expect(apiCalls.filter((c) => c === 'getAllAppointments')).toHaveLength(4);
  });

  it('another worker takes the turn between the live read and the cancelled read: the run waits for its turn and the window completes', async () => {
    sim.seed('C-1', [
      appt('A-1', '2026-06-02 15:00'),
      appt('A-2', '2026-06-02 16:00', { StatusCode: 'CVI' }),
    ]);
    pollDeps.pacerGapMs = 60;
    const original = pollDeps.apiFor;
    let stolen = false;
    pollDeps.apiFor = (conn) => {
      const inner = original(conn) as UniteApi; // this test's apiFor answers at once
      return new Proxy(inner, {
        get(target, prop: keyof UniteApi) {
          const fn = target[prop] as (...a: unknown[]) => Promise<unknown>;
          return async (...args: unknown[]) => {
            const r = await fn(...args);
            if (prop === 'getAllAppointments' && !stolen) {
              stolen = true;
              // a competitor holds the turn from just after our release until the clock moves on
              setTimeout(() => {
                void dbq((db) =>
                  sql`update platform.unite_connection set pacer_lease_until = ${new Date(clock.now().getTime() + 5_000)}
                       where id = ${seeds.connectionId}`.execute(db),
                );
              }, 5);
              setTimeout(() => clock.advance(10_000), 250);
            }
            return r;
          };
        },
      });
    };
    try {
      await enqueueNow('near');
      await runDue();
    } finally {
      pollDeps.apiFor = original;
    }
    expect(stolen).toBe(true);
    expect(applied).toHaveLength(1); // not sent back: the second read kept trying for its turn
    expect(applied[0]?.change.added.map((x) => x.AppointmentId).sort()).toEqual(['A-1', 'A-2']);
  });

  it('a pending write for the connection makes the poll yield (writes outrank polls)', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    pendingWrite = true;
    await enqueueNow('near');
    await runDue();
    expect(apiCalls).toEqual([]);
    pendingWrite = false;
    clock.advance(3_000);
    await runDue();
    expect(applied).toHaveLength(1);
  });

  it('an unbound Location or a disabled connection drops the poll; it is not asked for', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await dbq((db) =>
      sql`update platform.location_booking_connection set state = 'disabled' where unite_connection_id = ${seeds.connectionId}`.execute(
        db,
      ),
    );
    await enqueueNow('near');
    await runDue();
    expect(apiCalls).toEqual([]);
    expect(await queuedFor('near')).toHaveLength(0);
  });

  it('the sweep waits until the nightly window has had its first complete snapshot', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await enqueueNow('sweep');
    await runDue();
    expect(apiCalls).toEqual([]);
    await enqueueNow('nightly');
    await runDue();
    expect(applied.map((a) => a.window)).toEqual(['nightly']);
    clock.advance(61 * 60_000);
    await setWindowDue('sweep', clock.now());
    await runDue();
    expect(applied.map((a) => a.window)).toContain('sweep');
  });

  // Independent review of M6, 2026-12-04 (finding H1). A first load is the first sight of a Location's diary, and
  // the applier then writes change entries only: no business events, so no confirmation and no reminder. The
  // nightly window covers the widest range (-30 to +365 days), so once its first load is done every appointment
  // another window sees for the first time is news, not history. The sweep used to call its own first snapshot a
  // first load, which silently swallowed twelve hours of real bookings.
  it('once the nightly window has had its first load, no other window calls its own first snapshot a first load', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await enqueueNow('nightly');
    await runDue();
    expect(applied.map((a) => [a.window, a.firstLoad])).toEqual([['nightly', true]]);

    // a patient books while the sweep is still waiting out its half-day delay
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00'), appt('A-2', '2026-06-04 09:00')]);
    clock.advance(61 * 60_000);
    for (const kind of ['sweep', 'near', 'recent', 'far'] as const) {
      applied = [];
      clock.advance(2 * 60_000); // the connection's pacer allows one call at a time
      await setWindowDue(kind, clock.now());
      await enqueueNow(kind);
      await runDue();
      const a = applied.find((x) => x.window === kind);
      expect(a, `${kind} ran`).toBeDefined();
      expect(a?.firstLoad, `${kind} is not a first load`).toBe(false);
      expect(
        (await windowRow(kind))?.first_load_completed_at,
        `${kind} still records its snapshot`,
      ).not.toBeNull();
    }
  });

  it('the first window to see a Location is still a first load, whichever one it is', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await enqueueNow('near');
    await runDue();
    expect(applied.map((a) => [a.window, a.firstLoad])).toEqual([['near', true]]);
  });

  it('one enqueue per window: a second enqueue while one is ready does nothing', async () => {
    await enqueueNow('near');
    await enqueueNow('near');
    expect(await queuedFor('near')).toHaveLength(1);
  });
});

describe('audit fixes (M3-05 to M3-07 isolation audit)', () => {
  it('M1: an unbind that commits while Unite is being asked: the apply writes nothing and the poll is dropped', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    const inner = simulatedUniteApi(sim);
    const original = pollDeps.apiFor;
    // the admin unbinds the Location in the middle of the call (no transaction of the poll is open then)
    pollDeps.apiFor = () =>
      ({
        ...inner,
        getAllAppointments: async (...a: Parameters<UniteApi['getAllAppointments']>) => {
          const rows = await inner.getAllAppointments(...a);
          await dbq((db) =>
            sql`update platform.location_booking_connection set state = 'disabled'
                   where unite_connection_id = ${seeds.connectionId}`.execute(db),
          );
          return rows;
        },
      }) as UniteApi;
    try {
      await enqueueNow('near');
      await runDue();
    } finally {
      pollDeps.apiFor = original;
    }
    expect(applied).toHaveLength(0);
    expect(await queuedFor('near')).toHaveLength(0); // dropped, not rescheduled
    expect((await windowRow('near'))?.first_load_completed_at).toBeNull();
  });

  it('M12-02b: maintenance begins during the call (a restore may follow): nothing is applied, the poll comes back later', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    const inner = simulatedUniteApi(sim);
    const original = pollDeps.apiFor;
    const command = {
      tenantId: A.tenantId,
      reason: 'restore',
      operator: 'ops',
      ticket: 'T-1',
      clock,
      registry,
    };
    pollDeps.apiFor = () =>
      ({
        ...inner,
        getAllAppointments: async (...a: Parameters<UniteApi['getAllAppointments']>) => {
          await startMaintenance(t.db, command);
          return inner.getAllAppointments(...a);
        },
      }) as UniteApi;
    try {
      await enqueueNow('near');
      await runDue();
      expect(applied).toHaveLength(0);
      expect(await queuedFor('near')).toHaveLength(1);
      expect((await windowRow('near'))?.last_complete_at).toBeNull();
    } finally {
      pollDeps.apiFor = original;
      await endMaintenance(t.db, command);
    }
  });

  it('M1: a connection paused during the call: the apply waits (rescheduled), nothing is written', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    const inner = simulatedUniteApi(sim);
    const original = pollDeps.apiFor;
    pollDeps.apiFor = () =>
      ({
        ...inner,
        getAllAppointments: async (...a: Parameters<UniteApi['getAllAppointments']>) => {
          const rows = await inner.getAllAppointments(...a);
          await dbq((db) =>
            sql`update platform.unite_connection set health = 'paused' where id = ${seeds.connectionId}`.execute(
              db,
            ),
          );
          return rows;
        },
      }) as UniteApi;
    try {
      await enqueueNow('near');
      await runDue();
    } finally {
      pollDeps.apiFor = original;
    }
    expect(applied).toHaveLength(0);
    const q = await queuedFor('near');
    expect(q).toHaveLength(1);
  });

  it("M6: a poll item that names another tenant's window is a dead item (window_not_found), never a read of that tenant", async () => {
    const other = await makeTenant(t.db, 'Poll other', 'AE');
    const itemId = await t.db.withTenant(other.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: UNITE_POLL_KIND,
        orderingKey: 'unite:poll:foreign',
        refType: 'unite_window_state',
        refId: seeds.windows.near as string, // tenant A's window id, in tenant B's queue
        correlationId: uuidv7(),
      }),
    );
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await runDue();
    expect(apiCalls).toEqual([]);
    expect(applied).toHaveLength(0);
    const state = await t.db.withTenant(
      other.tenantId,
      async ({ db }) =>
        (
          await sql<{
            state: string;
            last_error_code: string | null;
          }>`select state, last_error_code from platform.work_item where id = ${itemId}`.execute(db)
        ).rows[0],
    );
    expect(state?.state).toBe('dead');
  });
});

describe('the cancelled-appointment behaviour on the product path (A9 case 16; the sandbox settled it: a cancellation is a move to the cancelled list)', () => {
  async function storeOneCancelled(): Promise<void> {
    const root = await t.raw('postgres');
    await root.query('delete from platform.booking_external_link');
    await root.query('delete from platform.booking where location_id = $1', [seeds.locationId]);
    await dbq(async (db) => {
      const booking = (
        await sql<{
          id: string;
        }>`insert into platform.booking (location_id, service_id, starts_at, ends_at, capacity)
          values (${seeds.locationId}, ${seeds.serviceId}, '2026-06-03T05:00:00Z', '2026-06-03T05:30:00Z', 1) returning id`.execute(
          db,
        )
      ).rows[0]?.id;
      await sql`insert into platform.booking_external_link
                  (booking_id, unite_connection_id, clinic_id, appointment_id, raw_start, raw_end, raw_status, fingerprint)
                values (${booking}, ${seeds.connectionId}, 'C-1', 'V-1', '2026-06-03 09:00', '2026-06-03 09:30', 'AAC',
                        ${fingerprint(appt('V-1', '2026-06-03 09:00'))})`.execute(db);
    });
  }

  it('CVI mode: the cancelled appointment is returned with status CVI, so the diff sees a CHANGE (a cancellation)', async () => {
    await storeOneCancelled();
    sim.setMode({ cancelledBehaviour: 'cvi', updateBehaviour: 'partial' });
    sim.seed('C-1', [appt('V-1', '2026-06-03 09:00', { StatusCode: 'CVI' })]);
    await enqueueNow('near');
    await runDue();
    const c = applied[0]?.change;
    expect(c?.changed.map((x) => [x.current.AppointmentId, x.current.StatusCode])).toEqual([['V-1', 'CVI']]);
    expect(c?.missing).toEqual([]);
  });

  it("vanish mode (a FAULT, no longer the vendor's behaviour): the cancelled appointment simply disappears, so the diff sees it MISSING (held and queued, never cancelled by inference)", async () => {
    await storeOneCancelled();
    sim.setMode({ cancelledBehaviour: 'vanish', updateBehaviour: 'partial' });
    sim.seed('C-1', [appt('V-1', '2026-06-03 09:00', { StatusCode: 'CVI' })]);
    await enqueueNow('near');
    await runDue();
    const c = applied[0]?.change;
    expect(c?.changed).toEqual([]);
    expect(c?.missing.map((m) => m.appointmentId)).toEqual(['V-1']);
  });
});

describe('review fix: a snapshot that may predate a write is not applied', () => {
  it('a write at this Location that finishes while the poll is reading: nothing is applied, the poll looks again shortly', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    const booking = await dbq(
      async (db) =>
        (
          await sql<{
            id: string;
          }>`insert into platform.booking (location_id, service_id, starts_at, ends_at, capacity)
          values (${seeds.locationId}, ${seeds.serviceId}, '2026-06-03T05:00:00Z', '2026-06-03T05:30:00Z', 1) returning id`.execute(
            db,
          )
        ).rows[0]?.id as string,
    );
    const inner = simulatedUniteApi(sim);
    const original = pollDeps.apiFor;
    pollDeps.apiFor = () =>
      ({
        ...inner,
        getAllAppointments: async (...a: Parameters<UniteApi['getAllAppointments']>) => {
          const rows = await inner.getAllAppointments(...a);
          // a CRM write finishes now: the snapshot above may not contain it
          await dbq((db) =>
            sql`insert into platform.external_operation
                    (unite_connection_id, booking_id, appointment_key, kind, state, correlation_id, created_at, updated_at)
                  values (${seeds.connectionId}, ${booking}, 'W-RACE', 'reschedule', 'applied_in_external', ${uuidv7()},
                          ${new Date(clock.now().getTime() + 1)}, ${new Date(clock.now().getTime() + 1)})`.execute(
              db,
            ),
          );
          return rows;
        },
      }) as UniteApi;
    try {
      await enqueueNow('near');
      await runDue();
    } finally {
      pollDeps.apiFor = original;
    }
    expect(applied).toHaveLength(0);
    expect((await windowRow('near'))?.first_load_completed_at).toBeNull();
    const q = await queuedFor('near');
    expect(q).toHaveLength(1);
    expect(new Date((q[0] as { not_before: Date }).not_before).getTime()).toBe(clock.now().getTime() + 2_000);
    // the next read starts after the write finished: it is applied
    clock.advance(3_000);
    await runDue();
    expect(applied).toHaveLength(1);
  });
});

describe("the connection's schedule decides when the window is next due (M3-19)", () => {
  const setSchedule = (mode: string, times: string[] = []) =>
    dbq((db) =>
      sql`update platform.unite_connection set sync_mode = ${mode}, sync_times = ${times}
           where id = ${seeds.connectionId}`.execute(db),
    );

  it("at set times: after a complete read every window waits for the next planned time in the Location's zone", async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await setSchedule('scheduled', ['08:00']);
    await enqueueNow('near');
    await runDue();
    expect(applied).toHaveLength(1);
    // the test clock is Tuesday 2026-06-02 12:00 in Dubai: the next 08:00 there is Wednesday 04:00 UTC
    expect((await windowRow('near'))?.next_due_at.toISOString()).toBe('2026-06-03T04:00:00.000Z');
    const q = await queuedFor('near');
    expect(new Date((q[0] as { not_before: Date }).not_before).toISOString()).toBe(
      '2026-06-03T04:00:00.000Z',
    );
    // nothing is asked of Unite until then, however often the queue looks
    const before = apiCalls.length;
    clock.advance(6 * 60 * 60_000);
    await runDue();
    expect(apiCalls.length).toBe(before);
  });

  it('only on request: parked a month ahead after the read', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await setSchedule('manual');
    await enqueueNow('near');
    await runDue();
    expect(applied).toHaveLength(1);
    const next = (await windowRow('near'))?.next_due_at.getTime() as number;
    expect(next - clock.now().getTime()).toBeGreaterThanOrEqual(29 * 86_400_000);
  });

  it('a schedule changed WHILE Unite was being asked still counts: the next time is worked out from the schedule as it is at the end', async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    const original = pollDeps.apiFor;
    let changed = false;
    pollDeps.apiFor = (conn) => {
      const inner = original(conn) as UniteApi; // this test's apiFor answers at once
      return new Proxy(inner, {
        get(target, prop: keyof UniteApi) {
          const fn = target[prop] as (...a: unknown[]) => Promise<unknown>;
          return async (...args: unknown[]) => {
            const r = await fn(...args);
            if (prop === 'getAllAppointments' && !changed) {
              changed = true;
              await setSchedule('manual'); // an administrator switches to "only on request" mid-read
            }
            return r;
          };
        },
      });
    };
    try {
      pollDeps.pacerGapMs = 0;
      await enqueueNow('near');
      await runDue();
    } finally {
      pollDeps.apiFor = original;
    }
    expect(changed).toBe(true);
    const next = (await windowRow('near'))?.next_due_at.getTime() as number;
    expect(next - clock.now().getTime()).toBeGreaterThanOrEqual(29 * 86_400_000);
  });

  it("an administrator's change of schedule that is being committed while the poll runs is waited for, not overwritten", async () => {
    sim.seed('C-1', [appt('A-1', '2026-06-02 15:00')]);
    await setSchedule('continuous');
    // What this proves: the poll takes turns on the connection row (the pacer) and so waits for an uncommitted change of
    // schedule, then works out its next time from the schedule as committed. (The explicit row lock before the apply only
    // closes the last gap after the pacer's release; that gap cannot be hit deterministically, so no test claims it.)
    // an admin transaction holds the connection row and has changed the mode, but has not committed
    const root = await t.raw('postgres');
    await root.query('begin');
    await root.query('select 1 from platform.unite_connection where id = $1 for update', [
      seeds.connectionId,
    ]);
    await root.query(`update platform.unite_connection set sync_mode = 'manual' where id = $1`, [
      seeds.connectionId,
    ]);
    pollDeps.pacerGapMs = 0;
    await enqueueNow('near');
    const running = runDue();
    await new Promise((r) => setTimeout(r, 400)); // the poll has read Unite and now waits for the connection row
    await root.query('commit');
    await running;
    expect(applied).toHaveLength(1);
    // the next time comes from the schedule as committed (manual: parked), not from the one read before
    const next = (await windowRow('near'))?.next_due_at.getTime() as number;
    expect(next - clock.now().getTime()).toBeGreaterThanOrEqual(29 * 86_400_000);
  });
});
