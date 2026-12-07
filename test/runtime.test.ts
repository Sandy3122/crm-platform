// S17-21: the production wiring of the work queue. The registry the API and the worker build is the real
// one, every kind in it declares its fields (PADR-049; A3 "a CI check that every work kind declares its
// fields"), and the worker pools actually run an enqueued item.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { FEED_SEQUENCE_KIND } from '../src/platform/feed/index.ts';
import { IDEMPOTENCY_EXPIRE_KIND } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { buildRuntime, startWorkers } from '../src/platform/runtime/index.ts';
import { enqueue, validateKind } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { recordLog, recordMetrics } from './support/telemetry-capture.ts';

let t: TestDb;
const clock = new TestClock('2026-04-01T10:00:00Z');
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
});
afterAll(async () => t?.dispose());

const EXPECTED = [
  'platform.idempotency_expire',
  'platform.feed_sequence',
  'booking.reservation_expire',
  'inbound.process_inbox',
  'reporting.event',
  'reporting.rollup_recompute',
  'reporting.rollup_rebuild',
  'reporting.nightly_rebuild',
  'reporting.weekly_full_rebuild',
  'workflow.event',
  'workflow.timer',
  'workflow.history_prune',
];

describe('runtime registry', () => {
  it('registers every platform work kind, each with valid declarations', () => {
    const { registry } = buildRuntime(clock);
    expect(
      registry
        .all()
        .map((k) => k.name)
        .sort(),
    ).toEqual([...EXPECTED].sort());
    for (const k of registry.all()) {
      expect(validateKind(k)).toEqual([]);
      // the fields PADR-049 requires, present and not placeholders
      expect(k.pool).toMatch(/^[a-e]$/);
      expect(k.deadLetterOwner).toBeTruthy();
      expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
      expect(['caller', 'after', 'never']).toContain(k.expiry.kind);
      expect(k.pause.maintenance).toMatch(/^(hold|run)$/);
      expect(k.pause.suspended).toMatch(/^(hold|run)$/);
    }
  });

  it('a kind added without being listed here fails this test (the list is the contract)', () => {
    const { registry } = buildRuntime(clock);
    expect(registry.all()).toHaveLength(EXPECTED.length);
  });
});

describe('worker pools', () => {
  it('start per pool, claim an enqueued item and finish it', async () => {
    const A = (await makeTenant(t.db, 'Runtime clinic')).tenantId;
    const runtime = buildRuntime(clock);
    const id = await t.db.withTenant(A, (tx) =>
      enqueue(tx, runtime.registry, clock, {
        kind: FEED_SEQUENCE_KIND,
        orderingKey: 'feed',
        correlationId: uuidv7(),
      }),
    );
    expect(id).toBeTruthy();
    const idem = await t.db.withTenant(A, (tx) =>
      enqueue(tx, runtime.registry, clock, { kind: IDEMPOTENCY_EXPIRE_KIND, correlationId: uuidv7() }),
    );
    expect(idem).toBeTruthy();
    const log = createLogger({
      clock,
      destination: {
        write: (l: string) => {
          recordLog(l);
          return true;
        },
      } as never,
    }).with({
      tenantId: 'platform',
      correlationId: 'runtime-test',
    });
    const workers = startWorkers(t.db, runtime, clock, {
      workerId: 'rt',
      pollMs: 20,
      sampleMs: 100_000,
      log,
    });
    try {
      const su = await t.raw('postgres');
      let states: string[] = [];
      for (let i = 0; i < 200; i++) {
        const r = await su.query(`select state from platform.work_item where id = any($1)`, [[id, idem]]);
        states = r.rows.map((x: { state: string }) => x.state);
        if (states.length === 2 && states.every((s) => s === 'done')) break;
        clock.advance(1_000);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(states).toEqual(['done', 'done']);
    } finally {
      recordMetrics(workers.metrics.snapshot());
      await workers.stop();
    }
  });
});
