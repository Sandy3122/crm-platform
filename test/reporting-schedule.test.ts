// S17-37 (A6 gap d): the nightly rebuild is scheduled by the platform, and stale or stalled recomputes raise alerts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  DIRTY_STALE_MS,
  NIGHTLY_HOUR_UTC,
  nextNightly,
  RECOMPUTE_STALL_MS,
  ROLLUP_NIGHTLY_KIND,
  ROLLUP_REBUILD_KIND,
  ROLLUP_RECOMPUTE_KIND,
  reportingHealth,
  reportingStaleness,
} from '../src/platform/reporting/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { enqueue, WorkerPool } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => t?.dispose());

const itemsOf = (tenantId: string, kind: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['id', 'state', 'not_before', 'ref_type'])
      .where('kind', '=', kind)
      .orderBy('id')
      .execute(),
  );

describe('nextNightly', () => {
  it('is the next 02:00 UTC, strictly after now', () => {
    expect(nextNightly(new Date('2026-08-01T00:30:00Z')).toISOString()).toBe('2026-08-01T02:00:00.000Z');
    expect(nextNightly(new Date('2026-08-01T01:59:59.999Z')).toISOString()).toBe('2026-08-01T02:00:00.000Z');
    expect(nextNightly(new Date('2026-08-01T02:00:00Z')).toISOString()).toBe('2026-08-02T02:00:00.000Z');
    expect(nextNightly(new Date('2026-08-01T23:00:00Z')).toISOString()).toBe('2026-08-02T02:00:00.000Z');
    expect(NIGHTLY_HOUR_UTC).toBe(2);
  });
});

describe('nightly rebuild schedule', () => {
  const clock = new TestClock('2026-08-01T10:00:00Z');
  const { registry, reporting } = buildRuntime(clock);
  let tenant: string;
  const pool = () =>
    new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'nightly', concurrency: 2 });
  const drain = async () => {
    for (let i = 0; i < 20; i++) if ((await pool().runOnce()).length === 0) return;
  };

  beforeAll(async () => {
    tenant = (await makeTenant(t.db, 'Nightly Clinic', 'AE')).tenantId;
  });

  it('ensure creates exactly one item, also when called at the same time from many workers', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        t.db.withTenant(tenant, (tx) => reporting.ensureNightlyRebuild(tx, uuidv7())),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const items = await itemsOf(tenant, ROLLUP_NIGHTLY_KIND);
    expect(items).toHaveLength(1);
    expect(new Date(items[0]?.not_before as Date).toISOString()).toBe('2026-08-02T02:00:00.000Z');
    // and later calls change nothing
    expect(await t.db.withTenant(tenant, (tx) => reporting.ensureNightlyRebuild(tx, uuidv7()))).toBe(false);
  });

  it('nothing runs before 02:00; at 02:00 the recent rebuild runs and the item re-arms for the next night', async () => {
    await drain();
    expect(await itemsOf(tenant, ROLLUP_REBUILD_KIND)).toHaveLength(0);
    clock.set('2026-08-02T02:00:01Z');
    await drain();
    const rebuilds = await itemsOf(tenant, ROLLUP_REBUILD_KIND);
    expect(rebuilds.map((r) => [r.state, r.ref_type])).toEqual([['done', 'rebuild_recent']]);
    const nightly = await itemsOf(tenant, ROLLUP_NIGHTLY_KIND);
    expect(nightly).toHaveLength(1); // the same item, re-armed, not a second one
    expect(nightly[0]?.state).toBe('ready');
    expect(new Date(nightly[0]?.not_before as Date).toISOString()).toBe('2026-08-03T02:00:00.000Z');
    // the next night again
    clock.set('2026-08-03T02:00:01Z');
    await drain();
    expect(await itemsOf(tenant, ROLLUP_REBUILD_KIND)).toHaveLength(2);
  });

  it('a night missed because the workers were down is made up when they return (one rebuild, then the normal time)', async () => {
    clock.set('2026-08-07T15:00:00Z');
    await drain();
    expect((await itemsOf(tenant, ROLLUP_REBUILD_KIND)).length).toBe(3);
    const nightly = await itemsOf(tenant, ROLLUP_NIGHTLY_KIND);
    expect(new Date(nightly[0]?.not_before as Date).toISOString()).toBe('2026-08-08T02:00:00.000Z');
  });
});

describe('stale and stalled recomputes raise alerts', () => {
  const clock = new TestClock('2026-09-01T09:00:00Z');
  const { registry } = buildRuntime(clock);
  let quiet: string;
  let busy: string;

  const lines: string[] = [];
  const log = createLogger({
    clock,
    destination: {
      write: (l: string) => {
        lines.push(l);
        return true;
      },
    } as never,
  }).with({
    tenantId: 'platform',
    correlationId: 'health-test',
  });
  const metrics = new MetricsRegistry();
  const check = reportingHealth(metrics, clock, log);
  const alerts = (code: string) => lines.filter((l) => l.includes(code));

  const pendingRecompute = (tenant: string) =>
    t.db.withTenant(tenant, (tx) =>
      enqueue(tx, registry, clock, {
        kind: ROLLUP_RECOMPUTE_KIND,
        correlationId: uuidv7(),
        refType: 'rollup_dirty',
        refId: uuidv7(),
      }),
    );

  beforeAll(async () => {
    quiet = (await makeTenant(t.db, 'Health Quiet', 'AE')).tenantId;
    busy = (await makeTenant(t.db, 'Health Busy', 'IN')).tenantId;
  });

  it('nothing pending: no alert, gauge zero', async () => {
    expect(await reportingStaleness(t.db, clock)).toEqual({ oldestPendingMs: 0, stalledTenants: 0 });
    await check(t.db);
    expect(alerts('reporting.')).toHaveLength(0);
  });

  it('a waiting recompute alerts only once it is older than 15 minutes', async () => {
    await pendingRecompute(quiet);
    clock.advance(DIRTY_STALE_MS - 1000);
    expect((await check(t.db)).oldestPendingMs).toBe(DIRTY_STALE_MS - 1000);
    expect(alerts('reporting.dirty_stale')).toHaveLength(0);
    clock.advance(2000);
    await check(t.db);
    expect(alerts('reporting.dirty_stale')).toHaveLength(1);
    expect(alerts('reporting.recompute_stalled')).toHaveLength(0); // 15 minutes is not 30
    const gauge = metrics.snapshot().find((m) => m.name === 'reporting_oldest_dirty_age_ms');
    expect(gauge?.series[0]?.value).toBe(DIRTY_STALE_MS + 1000);
  });

  it('a tenant with nothing finished in 30 minutes is stalled; one that keeps finishing recomputes is not', async () => {
    // busy has an old waiting recompute AND a recompute that finished 5 minutes ago
    await pendingRecompute(busy);
    const finished = await pendingRecompute(busy);
    clock.advance(RECOMPUTE_STALL_MS); // both tenants' items are now over 30 minutes old
    const finishedAt = new Date(clock.now().getTime() - 5 * 60_000);
    const updated = await t.db.withTenant(busy, (tx) =>
      tx.db
        .updateTable('platform.work_item')
        .set({ state: 'done', claimed_at: finishedAt })
        .where('id', '=', finished as string)
        .executeTakeFirst(),
    );
    expect(updated.numUpdatedRows).toBe(1n); // a silent no-op here would make the check below meaningless
    const s = await reportingStaleness(t.db, clock);
    expect(s.stalledTenants).toBe(1); // quiet only: busy finished work recently
    await check(t.db);
    const stalled = alerts('reporting.recompute_stalled');
    expect(stalled).toHaveLength(1);
    expect(stalled[0]).toContain('"count":1');
    // the alert carries numbers and a code, no tenant id
    expect(stalled[0]).not.toContain(quiet);
    expect(stalled[0]).not.toContain(busy);
  });
});
