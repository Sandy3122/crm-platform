// M3-10: the operations watch (PADR-046): ONE absence-of-success alert per Location after 30 minutes without a complete
// snapshot, cleared when snapshots return; the daily contract check; alerts that carry ids and codes only.
// Synthetic data only.
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Clock, TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  ABSENCE_AFTER_MS,
  CONTRACT_CHECK_EVERY_MS,
  createUniteAlerts,
  enqueueWatch,
  ensureUniteWatches,
  simulatedUniteApi,
  UNITE_WATCH_KIND,
  type UniteApi,
  UniteSimulator,
  uniteWatchKind,
  WATCH_EVERY_MS,
  type WatchAlerts,
  type WatchDeps,
} from '../src/platform/unite/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const START = '2026-06-02T08:00:00Z';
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
const MIN = 60_000;

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let registry: WorkRegistry;
let sim: UniteSimulator;
let calls: string[];
let events: { kind: string; info: Record<string, unknown> }[];
const s = { connection: '', loc: '', nearWindow: '' };

const recording: WatchAlerts = {
  absenceOfSuccess: (i) => events.push({ kind: 'absence', info: i }),
  absenceCleared: (i) => events.push({ kind: 'cleared', info: i }),
  contractCheck: (i) => events.push({ kind: 'contract', info: i }),
  quietTooLong: (i) => events.push({ kind: 'quiet', info: i }),
};
const countingApi = (): UniteApi =>
  new Proxy(simulatedUniteApi(sim), {
    get(target, prop: keyof UniteApi) {
      const fn = target[prop] as (...a: unknown[]) => unknown;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return fn(...args);
      };
    },
  });
const deps: WatchDeps = { clock, apiFor: () => countingApi(), alerts: recording, pacerGapMs: 0 };
const pool = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'm3-10', concurrency: 1 });
const runDue = async () => {
  for (let i = 0; i < 10; i++) if ((await pool().runOnce()).length === 0) return;
};
const q = <T>(fn: (db: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]['db']) => Promise<T>) =>
  t.db.withTenant(A.tenantId, ({ db }) => fn(db));
const setNear = (lastCompleteMinutesAgo: number | null) =>
  q((db) =>
    sql`update platform.unite_window_state
           set last_complete_at = ${lastCompleteMinutesAgo === null ? null : new Date(clock.now().getTime() - lastCompleteMinutesAgo * MIN)},
               next_due_at = ${new Date(clock.now().getTime() - 60 * MIN)}
         where id = ${s.nearWindow}`.execute(db),
  );
const ops = () => events.filter((e) => e.kind !== 'contract').map((e) => e.kind);
const tick = async (ms = WATCH_EVERY_MS + 1_000) => {
  clock.advance(ms);
  await runDue();
};
const watch = () =>
  t.db.withTenant(A.tenantId, (tx) => enqueueWatch(tx, registry, clock, s.connection, clock.now()));
const connection = () =>
  q(
    async (db) =>
      (
        await sql<{
          health: string;
          last_contract_check_at: Date | null;
          last_contract_check_ok: boolean | null;
        }>`
        select health, last_contract_check_at, last_contract_check_ok from platform.unite_connection where id = ${s.connection}`.execute(
          db,
        )
      ).rows[0],
  );

beforeAll(async () => {
  t = await createTestDb();
  registry = new WorkRegistry();
  registry.register(uniteWatchKind(deps));
});
afterAll(async () => {
  await t?.dispose();
});

let round = 0;
beforeEach(async () => {
  clock.set(START);
  sim = new UniteSimulator();
  sim.seedClinics([{ ClinicId: 'C-1', Name: 'Clinic One' }]);
  sim.seedDoctors([{ DoctorId: 'D-1', ClinicId: 'C-1', Name: 'Dr One' }]);
  calls = [];
  events = [];
  round++;
  // a watch item left by an earlier test must not run in this one (the queue is shared; the clock is set back)
  await (await t.raw('postgres')).query('delete from platform.work_item where kind = $1', [UNITE_WATCH_KIND]);
  A = await makeTenant(t.db, `Watch A ${round}`, 'AE');
  s.loc = A.locationIds[0] as string;
  await q(async (db) => {
    const service = (
      await sql<{
        id: string;
      }>`insert into platform.booking_service (name, duration_minutes) values ('Unmapped visit type', 30) returning id`.execute(
        db,
      )
    ).rows[0]?.id;
    s.connection = (
      await sql<{
        id: string;
      }>`insert into platform.unite_connection (name, credential_ref, fallback_service_id)
        values ('Watch connection', 'sec_unite_connection_00000000000000000000000000000000', ${service}) returning id`.execute(
        db,
      )
    ).rows[0]?.id as string;
    await sql`insert into platform.location_booking_connection (location_id, provider, unite_connection_id, external_clinic_id)
              values (${s.loc}, 'unite', ${s.connection}, 'C-1')`.execute(db);
    s.nearWindow = (
      await sql<{
        id: string;
      }>`insert into platform.unite_window_state (unite_connection_id, location_id, window_kind, next_due_at)
        values (${s.connection}, ${s.loc}, 'near', ${clock.now()}) returning id`.execute(db)
    ).rows[0]?.id as string;
  });
});

describe('a watch that died', () => {
  it('comes back with the hourly arming, once, and watches again', async () => {
    const arm = () => t.db.withTenant(A.tenantId, (tx) => ensureUniteWatches(tx, registry, clock));
    await watch();
    expect(await arm()).toBe(0); // alive: nothing to do
    await (await t.raw('postgres')).query(
      `update platform.work_item set state = 'dead', failures = 10 where kind = $1`,
      [UNITE_WATCH_KIND],
    );
    await setNear(45); // Unite went silent while nobody watched
    expect(await arm()).toBe(1);
    expect(await arm()).toBe(0);
    await runDue();
    expect(ops()).toEqual(['absence']);
  });
});

describe('the work kind', () => {
  it('declares every PADR-049 field, one item per connection, and reschedules itself every five minutes', async () => {
    const k = registry.get(UNITE_WATCH_KIND);
    expect(k).toMatchObject({
      pool: 'b',
      orderingKey: 'required',
      pause: { maintenance: 'hold', suspended: 'run' }, // M11-07 (PADR-098): the watch runs while suspended
    });
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
    await setNear(1);
    await watch();
    await watch(); // one ready item per connection
    await runDue();
    const items = await q(
      async (db) =>
        (
          await sql<{
            not_before: Date;
            state: string;
          }>`select not_before, state from platform.work_item where kind = ${UNITE_WATCH_KIND} and state = 'ready'`.execute(
            db,
          )
        ).rows,
    );
    expect(items).toHaveLength(1);
    expect(new Date(items[0]?.not_before as Date).getTime()).toBe(clock.now().getTime() + WATCH_EVERY_MS);
  });
});

describe('absence of success (PADR-046: no complete snapshot in 30 minutes)', () => {
  it('31 minutes of silence raises ONE alert for the Location; more silence raises no second one', async () => {
    await setNear(31);
    await watch();
    await runDue();
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(1);
    expect(events[0]?.info).toMatchObject({
      connectionId: s.connection,
      locationId: s.loc,
      tenantId: A.tenantId,
    });
    expect(Number(events[0]?.info.minutes)).toBeGreaterThanOrEqual(31);
    for (let i = 0; i < 5; i++) await tick();
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(1);
  });

  it('29 minutes of silence is not enough; the next look, past the 30th minute, raises it', async () => {
    await setNear(29);
    await watch();
    await runDue();
    expect(ops()).toEqual([]);
    await tick(); // the next look, five minutes on: 34 minutes of silence
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(1);
    expect(ABSENCE_AFTER_MS).toBe(30 * MIN);
  });

  it('when complete snapshots return the alert clears once, and a new silence raises a new alert', async () => {
    await setNear(40);
    await watch();
    await runDue();
    expect(ops()).toEqual(['absence']);
    await setNear(0); // a snapshot just completed
    await tick();
    expect(ops()).toEqual(['absence', 'cleared']);
    await tick(35 * MIN);
    expect(ops()).toEqual(['absence', 'cleared', 'absence']);
  });

  it('a Location that has never had a snapshot is measured from when its window first became due', async () => {
    await setNear(null);
    await watch();
    await runDue();
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(1);
  });

  it('an unhealthy connection raises no absence alert (it already shows as unhealthy); an unbound Location neither', async () => {
    await setNear(45);
    await q((db) =>
      sql`update platform.unite_connection set health = 'unhealthy' where id = ${s.connection}`.execute(db),
    );
    await watch();
    await runDue();
    expect(events).toEqual([]);
    await q((db) =>
      sql`update platform.unite_connection set health = 'healthy' where id = ${s.connection}`.execute(db),
    );
    await q((db) =>
      sql`update platform.location_booking_connection set state = 'disabled' where unite_connection_id = ${s.connection}`.execute(
        db,
      ),
    );
    await tick();
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(0);
  });

  it('a disabled connection drops the watch', async () => {
    await q((db) =>
      sql`update platform.unite_connection set state = 'disabled' where id = ${s.connection}`.execute(db),
    );
    await watch();
    await runDue();
    const ready = await q(
      async (db) =>
        (
          await sql<{
            n: number;
          }>`select count(*)::int as n from platform.work_item where kind = ${UNITE_WATCH_KIND} and state = 'ready'`.execute(
            db,
          )
        ).rows[0]?.n,
    );
    expect(ready).toBe(0);
  });
});

describe('the daily contract check', () => {
  it('runs on the first watch, asks clinics, doctors and a one-day window, records the result and stays quiet for 24 hours', async () => {
    await setNear(1);
    await watch();
    await runDue();
    // the one-day window is two reads: the live list and the cancelled list
    expect(calls).toEqual(['getClinics', 'getDoctors', 'getAllAppointments', 'getAllAppointments']);
    expect(events.filter((e) => e.kind === 'contract')).toEqual([
      { kind: 'contract', info: { tenantId: A.tenantId, connectionId: s.connection, ok: true, code: null } },
    ]);
    expect((await connection())?.last_contract_check_ok).toBe(true);
    calls.length = 0;
    await setNear(1);
    await tick();
    expect(calls).toEqual([]);
    await setNear(1);
    await tick(CONTRACT_CHECK_EVERY_MS);
    // the one-day window is two reads: the live list and the cancelled list
    expect(calls).toEqual(['getClinics', 'getDoctors', 'getAllAppointments', 'getAllAppointments']);
  });

  it('a changed shape is an alert and is recorded, but the connection stays healthy (the poll validates shapes itself)', async () => {
    await setNear(1);
    sim.injectFault('shape_error');
    await watch();
    await runDue();
    expect(events.find((e) => e.kind === 'contract')?.info).toMatchObject({ ok: false, code: 'shape' });
    const c = await connection();
    expect(c?.last_contract_check_ok).toBe(false);
    expect(c?.health).toBe('healthy');
  });

  it('a refused credential makes the connection unhealthy', async () => {
    await setNear(1);
    sim.invalidateRefresh();
    sim.injectFault('auth_failure');
    await watch();
    await runDue();
    expect(events.find((e) => e.kind === 'contract')?.info).toMatchObject({ ok: false, code: 'auth' });
    expect((await connection())?.health).toBe('unhealthy');
  });

  it('no contract check is made for a connection that is held', async () => {
    await setNear(1);
    await q((db) =>
      sql`update platform.unite_connection set health = 'paused' where id = ${s.connection}`.execute(db),
    );
    await watch();
    await runDue();
    expect(calls).toEqual([]);
  });
});

describe('the alerts as logged and counted', () => {
  it('carry event codes, ids and short codes only: no name, no PIN, no URL', () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const metrics = new MetricsRegistry();
    const alerts = createUniteAlerts({ logger: createLogger({ clock, destination }), metrics });
    const ids = { tenantId: A.tenantId, connectionId: s.connection, locationId: s.loc };
    alerts.absenceOfSuccess({ ...ids, minutes: 31 });
    alerts.absenceCleared(ids);
    alerts.contractCheck({ tenantId: A.tenantId, connectionId: s.connection, ok: false, code: 'shape' });
    alerts.massAbsence({ ...ids, window: 'near', previous: 10, missing: 6 });
    alerts.windowFailed({ ...ids, window: 'near', code: 'auth', failures: 3 });
    alerts.windowFailed({ ...ids, window: 'near', code: 'timeout', failures: 1 });
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.map((p) => p.event ?? p.msg)).toEqual([
      'unite.absence_of_success',
      'unite.absence_cleared',
      'unite.contract_check_failed',
      'unite.mass_absence',
      'unite.connection_unhealthy',
      'unite.window_failed',
    ]);
    const text = lines.join('');
    expect(text).not.toMatch(/https?:|app_key|Bearer|PIN|P-\d/);
    for (const p of parsed) {
      const extra = Object.keys(p).filter(
        (k) =>
          ![
            'level',
            'time',
            'event',
            'msg',
            'tenant_id',
            'correlation_id',
            'ref_type',
            'ref_id',
            'count',
            'reason_code',
          ].includes(k),
      );
      expect(extra, JSON.stringify(p)).toEqual([]);
    }
    const snap = metrics.snapshot().find((m) => m.name === 'unite_alerts_total');
    expect(snap?.series.map((x) => x.labels).sort()).toEqual([
      'kind=absence_cleared',
      'kind=absence_of_success',
      'kind=connection_unhealthy',
      'kind=contract_failed',
      'kind=mass_absence',
      'kind=window_failed',
    ]);
  });
});

describe('the schedule decides what silence is normal (M3-19)', () => {
  const schedule = (mode: string, times: string[] = [], days: number[] = [1, 2, 3, 4, 5, 6, 7]) =>
    q((db) =>
      sql`update platform.unite_connection set sync_mode = ${mode}, sync_times = ${times}, sync_days = ${days}
           where id = ${s.connection}`.execute(db),
    );

  it('manual: days of silence raise no alert, and no daily contract check asks Unite anything', async () => {
    await schedule('manual');
    await setNear(3 * 24 * 60);
    await watch();
    await runDue();
    for (let i = 0; i < 3; i++) await tick();
    expect(events).toEqual([]);
    expect(calls).toEqual([]);
    expect((await connection())?.last_contract_check_at).toBeNull();
  });

  it('at set times (once a day): 31 minutes of silence is normal; past a day and an hour and a half it is one alert', async () => {
    await schedule('scheduled', ['08:00']);
    await setNear(31);
    await watch();
    await runDue();
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(0);
    await setNear(24 * 60 + 80); // five minutes on, at the look: still inside the planned day and an hour and a half
    await tick();
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(0);
    await setNear(24 * 60 + 91);
    await tick();
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(1);
  });

  it('weekdays only: a weekend of silence is planned (72 hours and an hour and a half)', async () => {
    await schedule('scheduled', ['08:00'], [1, 2, 3, 4, 5]);
    await setNear(71 * 60);
    await watch();
    await runDue();
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(0);
    await setNear(72 * 60 + 91);
    await tick();
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(1);
  });

  it('keeping in step all day is unchanged: 31 minutes is an alert', async () => {
    await schedule('continuous');
    await setNear(31);
    await watch();
    await runDue();
    expect(events.filter((e) => e.kind === 'absence')).toHaveLength(1);
  });
});
