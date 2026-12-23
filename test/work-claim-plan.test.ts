// M12-24: the claim query stays cheap to start after a backlog, and a claim round that fails is told. Real PostgreSQL. No test
// here measures time.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock, TestClock } from '../src/platform/clock/index.ts';
import { Database, type DispatcherTx, sql } from '../src/platform/db/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { startWorkers } from '../src/platform/runtime/index.ts';
import { CLAIM, type ClaimOptions } from '../src/platform/work/claim-query.ts';
import { enqueue, type WorkKind, WorkRegistry, workMetrics } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { HEALTHY_KIND, workerProcessRuntime } from './support/worker-process.ts';

let t: TestDb;
let tenant: string;
beforeAll(async () => {
  t = await createTestDb();
  tenant = (await makeTenant(t.db, 'Clinic P')).tenantId;
  await makeTenant(t.db, 'Clinic Q');
  await makeTenant(t.db, 'Clinic R');
});
afterAll(async () => t?.dispose());

const kind: WorkKind = {
  name: 'test.claim_plan',
  pool: 'a',
  priority: 0,
  orderingKey: 'none',
  expiry: { kind: 'after', ms: 3_600_000 },
  pause: { maintenance: 'hold', suspended: 'hold' },
  retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 60_000 },
  leaseMs: 30_000,
  timeoutMs: 10_000,
  deadLetterOwner: 'platform_operations',
  handler: async (ctx) => {
    await ctx.inTenant((tx) => ctx.completeIn(tx));
    return { status: 'done' };
  },
};

describe('the claim query after a backlog', () => {
  const jitOf = async (db: DispatcherTx['db']) =>
    (await sql<{ jit: string }>`show jit`.execute(db)).rows[0]?.jit;

  it('jit is off in every session of the dispatcher, and the other pools keep the setting of the server', async () => {
    const admin = await t.raw('postgres');
    const server = (await admin.query('show jit')).rows[0].jit;
    expect(await t.db.withDispatcher(({ db }) => jitOf(db))).toBe('off');
    expect(await t.db.withTenant(tenant, ({ db }) => jitOf(db))).toBe(server);
  });

  it('the plan of the real statement has no JIT part, and has one with the setting of the app pool', async (ctx) => {
    const admin = await t.raw('postgres');
    // the statistics stay as they are when the backlog is gone: that is the state being tested
    await admin.query(`alter table platform.work_item set (autovacuum_enabled = off);
                       alter table platform.tenant set (autovacuum_enabled = off)`);
    await admin.query(
      `insert into platform.work_item (tenant_id, kind, pool, priority, runs_in_maintenance, runs_when_suspended, not_before, correlation_id)
       select $1, $2, 'a', 2, false, false, now(), $1 from generate_series(1, 10000)`,
      [tenant, kind.name],
    );
    await admin.query('analyze platform.work_item, platform.tenant');
    await admin.query('delete from platform.work_item');

    const options: ClaimOptions = {
      pool: 'a',
      workerId: 'plan',
      batch: 4,
      perTenantPerRound: 2,
      inflightCapPerTenant: 2,
      leaseMsByKind: new Map([[kind.name, kind.leaseMs]]),
      defaultLeaseMs: 60_000,
      now: systemClock.now(),
    };
    const planWith = (jit?: string) =>
      t.db.withDispatcher(async ({ db }) => {
        if (jit) await sql`select set_config('jit', ${jit}, true)`.execute(db);
        const plan = await sql<{ 'QUERY PLAN': string }>`explain ${CLAIM(options)}`.execute(db);
        return plan.rows.map((r) => r['QUERY PLAN']).join('\n');
      });

    const real = await planWith();
    expect(real).toContain('work_item');
    expect(real).not.toMatch(/^JIT:/m);
    // The control: the same statement as the same role, with the jit of an app session. Without it the check above proves nothing.
    const app = await t.db.withTenant(tenant, async ({ db }) => ({
      jit: await jitOf(db),
      available: (await sql<{ ok: boolean }>`select pg_jit_available() as ok`.execute(db)).rows[0]?.ok,
    }));
    ctx.skip(
      !app.available,
      'this PostgreSQL has no JIT or has it off: only the setting of the session was checked',
    );
    expect(await planWith(app.jit)).toMatch(/^JIT:/m);
  });
});

describe('a claim round that fails', () => {
  it('a claim that passes the statement timeout is told with pool and code, and the loop then claims again', async () => {
    const runtime = workerProcessRuntime();
    const lines: string[] = [];
    const destination = { write: (l: string) => lines.push(l) > 0 } as never;
    const log = createLogger({ destination }).with({ tenantId: 'platform', correlationId: 'polls' });
    const id = await t.db.withTenant(tenant, (tx) =>
      enqueue(tx, runtime.registry, systemClock, { kind: HEALTHY_KIND, correlationId: tenant }),
    );
    const stateOf = () =>
      t.db.withTenant(tenant, async (tx) => {
        const row = await tx.db
          .selectFrom('platform.work_item')
          .select('state')
          .where('id', '=', id as string)
          .executeTakeFirst();
        return row?.state;
      });

    // every claim waits for this lock until PostgreSQL cancels it
    const blocker = await t.raw('postgres');
    await blocker.query('begin; lock table platform.work_item in access exclusive mode');
    // the short limit holds for claims made while the lock is held; the item itself runs with the normal one
    const short = new Database({ ...t.config, statementTimeoutMs: 200 });
    const db = new Database(t.config);
    const normal = db.withDispatcher.bind(db);
    let locked = true;
    db.withDispatcher = (...a) => (locked ? short.withDispatcher(...a) : normal(...a));
    const workers = startWorkers(db, runtime, systemClock, { workerId: 'timeouts', pollMs: 20, log });
    const failuresOfA = () =>
      workers.metrics
        .snapshot()
        .find((m) => m.name === 'work_poll_failed_total')
        ?.series.find((s) => s.labels.includes('pool=a'))?.value ?? 0;
    try {
      await expect.poll(failuresOfA, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
      await blocker.query('rollback');
      locked = false;
      await expect.poll(stateOf, { timeout: 20_000 }).toBe('done');
    } finally {
      await blocker.query('rollback');
      await workers.stop();
      await Promise.all([db.close(), short.close()]);
    }
    // the code of a cancelled statement; one line for all of the pool's failures, with no SQL in it
    const told = lines.filter((l) => l.includes('work.poll_failed')).map((l) => JSON.parse(l));
    expect(told.filter((l) => l.pool === 'a')).toMatchObject([{ error_code: '57014', count: 1 }]);
    expect(lines.join('')).not.toMatch(/select|work_item|canceling/i);
  }, 60_000);

  it('every failure is counted, the log gets one line a minute for each pool and code', () => {
    const clock = new TestClock('2026-03-01T08:00:00Z');
    const metrics = new MetricsRegistry();
    const lines: string[] = [];
    const destination = { write: (l: string) => lines.push(l) > 0 } as never;
    const log = createLogger({ clock, destination }).with({ tenantId: 'platform', correlationId: 'polls' });
    const wm = workMetrics(metrics, new WorkRegistry(), clock, log);
    for (let i = 0; i < 90; i++) {
      wm.onPollFailed('a', 'econnrefused');
      clock.advance(1_000);
    }
    wm.onPollFailed('b', 'econnrefused');
    expect(lines.map((l) => JSON.parse(l)).map((l) => [l.pool, l.count])).toEqual([
      ['a', 1],
      ['a', 60],
      ['b', 1],
    ]);
    const counted = metrics.snapshot().find((m) => m.name === 'work_poll_failed_total');
    expect(counted?.series.find((s) => s.labels.includes('pool=a'))?.value).toBe(90);
  });
});
