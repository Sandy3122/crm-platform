// S17-03: the work queue reports outcome, claim latency and oldest due age (PADR-059 A).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { MetricsRegistry } from '../src/platform/log/index.ts';
import { enqueue, WorkerPool, type WorkKind, WorkRegistry, workMetrics } from '../src/platform/work/index.ts';
import { recordMetrics } from './support/telemetry-capture.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let tenant: string;
beforeAll(async () => {
  t = await createTestDb();
  tenant = (await makeTenant(t.db, 'Clinic T')).tenantId;
});
afterAll(async () => t?.dispose());

const kind: WorkKind = {
  name: 'test.telemetry',
  pool: 'b',
  priority: 1,
  orderingKey: 'none',
  expiry: { kind: 'after', ms: 3_600_000 },
  pause: { maintenance: 'hold', suspended: 'hold' },
  retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 60_000 },
  leaseMs: 30_000,
  timeoutMs: 10_000,
  deadLetterOwner: 'platform_operations',
  handler: async () => ({ status: 'done' }),
};

describe('work queue telemetry', () => {
  it('counts outcomes, records claim latency and reports the oldest due age per pool', async () => {
    const clock = new TestClock('2026-03-01T08:00:00Z');
    const reg = new WorkRegistry();
    reg.register(kind);
    const metrics = new MetricsRegistry();
    const wm = workMetrics(metrics, reg, clock);
    await t.db.withTenant(tenant, (tx) =>
      enqueue(tx, reg, clock, { kind: kind.name, correlationId: tenant }),
    );

    clock.advance(2_000);
    await wm.sampleOldestDue(t.db);
    const age = metrics.snapshot().find((m) => m.name === 'work_oldest_due_age_ms');
    expect(age?.series.find((s) => s.labels === 'pool=b')?.value).toBe(2_000);
    expect(age?.series.find((s) => s.labels === 'pool=a')?.value).toBe(0);

    const pool = new WorkerPool(t.db, reg, clock, {
      pool: 'b',
      workerId: 'w1',
      concurrency: 1,
      onOutcome: wm.onOutcome,
      onClaim: wm.onClaim,
    });
    expect(await pool.runOnce()).toHaveLength(1);

    const snap = metrics.snapshot();
    recordMetrics(snap);
    const outcome = snap.find((m) => m.name === 'work_outcome_total');
    expect(outcome?.series).toEqual([{ labels: 'pool=b,kind=test.telemetry,outcome=done', value: 1 }]);
    const latency = snap.find((m) => m.name === 'work_claim_latency_ms')?.series[0];
    expect(latency).toMatchObject({ labels: 'pool=b', count: 1, sum: 2_000 });
  });
});
