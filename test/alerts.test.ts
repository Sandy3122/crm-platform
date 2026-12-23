// S17-33: two silent failures now raise alerts (PADR-059 A, 049): a Page's sweep that keeps failing, and work items
// whose external effect is unknown. Event codes, counters and gauges hold numbers and IDs only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute } from '../src/platform/inbound/index.ts';
import { inboundProcessKind } from '../src/platform/inbound/process.ts';
import {
  INBOUND_SWEEP_KIND,
  inboundSweepKind,
  SWEEP_ALERT_AFTER,
  scheduleSweep,
  sweepAlert,
  type VendorLead,
  type VendorLeadLister,
} from '../src/platform/inbound/sweep.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  enqueue,
  listOutcomeUnknown,
  NOT_SAVED_ALERT_AFTER,
  OUTCOME_UNKNOWN_ALERT_MS,
  outcomeUnknownSummary,
  WorkerPool,
  WorkRegistry,
  workMetrics,
} from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Clinic Alerts', 'AE');
});
afterAll(async () => t?.dispose());

const capture = (clock: TestClock) => {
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
    correlationId: 'alerts-test',
  });
  return { lines, log };
};

class Lister implements VendorLeadLister {
  failures = 0;
  async listLeads(): Promise<VendorLead[]> {
    if (this.failures > 0) {
      this.failures--;
      throw new Error('vendor down (+971500000000, ahmed@example.com)'); // must never be logged
    }
    return [];
  }
}

describe('sweep that keeps failing', () => {
  const clock = new TestClock('2026-07-01T09:00:00Z');
  const lister = new Lister();
  const metrics = new MetricsRegistry();
  const { lines, log } = capture(clock);
  const registry = new WorkRegistry();
  let pool: WorkerPool;
  let routeId = '';

  beforeAll(async () => {
    registry.register(inboundProcessKind(clock));
    registry.register(inboundSweepKind(clock, lister, () => registry, sweepAlert(log, metrics)));
    pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'sw', concurrency: 1 });
    const id = await t.db.withConnector(A.tenantId, (tx) =>
      connectRoute(tx, 'meta_leadgen', 'page-alerts-1'),
    );
    routeId = await t.db.withTenant(A.tenantId, async (tx) => {
      await scheduleSweep(tx, registry, clock, id, uuidv7());
      return id;
    });
  });

  const alerts = () => lines.filter((l) => l.includes('inbound.sweep_failing'));
  const counter = () =>
    metrics.snapshot().find((m) => m.name === 'inbound_sweep_failing_total')?.series[0]?.value ?? 0;
  /** one try of the Page's sweep, after waiting past any retry delay or the hourly schedule */
  const attemptSweep = async () => {
    clock.advance(3_700_000);
    return (await pool.runOnce()).filter((i) => i.kind === INBOUND_SWEEP_KIND).length;
  };

  it('is silent for the first two failures, alerts on the third, then on every try while it lasts', async () => {
    lister.failures = 5;
    for (let i = 1; i < SWEEP_ALERT_AFTER; i++) {
      expect(await attemptSweep()).toBe(1);
      expect(alerts()).toHaveLength(0);
    }
    expect(await attemptSweep()).toBe(1); // third failure
    expect(alerts()).toHaveLength(1);
    expect(counter()).toBe(1);
    expect(await attemptSweep()).toBe(1); // fourth: the hourly try
    expect(alerts()).toHaveLength(2);
    expect(counter()).toBe(2);
    // it names the Page's route and the count, never the vendor's error text
    expect(alerts()[1]).toContain(routeId);
    expect(alerts()[1]).toContain('"count":4');
    // the route id is random and may hold "971" by chance: take it out, then nothing else may match
    expect(lines.join('\n').replaceAll(routeId, '')).not.toMatch(/971|ahmed|vendor down/);
  });

  it('a success resets the count: the next failure chain is silent again until its third', async () => {
    expect(await attemptSweep()).toBe(1); // fifth try: the fifth planned failure
    const before = alerts().length;
    expect(await attemptSweep()).toBe(1); // lister is healthy now: sweep succeeds, schedules a fresh item
    lister.failures = 2;
    expect(await attemptSweep()).toBe(1);
    expect(await attemptSweep()).toBe(1);
    expect(alerts().length).toBe(before); // two failures after the success: still below the threshold
    expect(await attemptSweep()).toBe(1); // lister healthy again: success
    expect(alerts().length).toBe(before);
  });
});

describe('outcome_unknown items are visible', () => {
  const clock = new TestClock('2026-07-02T09:00:00Z');
  const registry = new WorkRegistry();
  const KIND = 'test.alert_uncertain';
  let itemId = '';

  beforeAll(async () => {
    registry.register({
      name: KIND,
      pool: 'a',
      priority: 1,
      orderingKey: 'none',
      expiry: { kind: 'after', ms: 3_600_000 },
      pause: { maintenance: 'hold', suspended: 'hold' },
      retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 },
      leaseMs: 30_000,
      timeoutMs: 10_000,
      deadLetterOwner: 'platform_operations',
      handler: async () => ({ status: 'outcome_unknown', errorCode: 'vendor_timeout_after_submit' }),
    });
    itemId =
      (await t.db.withTenant(A.tenantId, (tx) =>
        enqueue(tx, registry, clock, { kind: KIND, correlationId: uuidv7() }),
      )) ?? '';
    await new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'ou', concurrency: 1 }).runOnce();
  });

  it('a read gives the count per kind and the IDs to investigate', async () => {
    const summary = await outcomeUnknownSummary(t.db, clock);
    expect(summary.find((s) => s.kind === KIND)).toMatchObject({ count: 1 });
    const ids = await listOutcomeUnknown(t.db);
    expect(ids.find((i) => i.id === itemId)).toEqual({ id: itemId, tenantId: A.tenantId, kind: KIND });
  });

  it('the gauge shows the count; the alert comes only after 15 minutes', async () => {
    const metrics = new MetricsRegistry();
    const { lines, log } = capture(clock);
    const wm = workMetrics(metrics, registry, clock, log);
    await wm.sampleOutcomeUnknown(t.db);
    const gauge = metrics.snapshot().find((m) => m.name === 'work_outcome_unknown_items');
    expect(gauge?.series.find((s) => s.labels.includes(KIND))?.value).toBe(1);
    clock.advance(OUTCOME_UNKNOWN_ALERT_MS - 1000);
    await wm.sampleOutcomeUnknown(t.db);
    expect(lines.filter((l) => l.includes('work.outcome_unknown_stale'))).toHaveLength(0);
    clock.advance(2000);
    await wm.sampleOutcomeUnknown(t.db);
    const alert = lines.filter((l) => l.includes('work.outcome_unknown_stale'));
    expect(alert).toHaveLength(1);
    expect(alert[0]).toContain(KIND);
    expect(alert[0]).not.toContain('vendor_timeout'); // the error code is not needed in the alert
  });
});

describe('an item whose outcome is never saved', () => {
  it('raises an alert with its id from the third time in a row; a saved outcome ends the count', () => {
    const clock = new TestClock('2026-07-03T09:00:00Z');
    const metrics = new MetricsRegistry();
    const { lines, log } = capture(clock);
    const wm = workMetrics(metrics, new WorkRegistry(), clock, log);
    const item = {
      id: uuidv7(),
      tenantId: A.tenantId,
      kind: 'test.never_saved',
      attempt: 1,
      orderingKey: null,
      dropAfter: null,
      notBefore: clock.now(),
    };
    const alerts = () => lines.filter((l) => l.includes('work.item_never_saved'));
    for (let i = 1; i < NOT_SAVED_ALERT_AFTER; i++) wm.onLeftToLease(item, 'xx001');
    expect(alerts()).toHaveLength(0);
    wm.onLeftToLease(item, 'xx001');
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain(item.id);
    wm.onOutcome(item, { status: 'done' });
    wm.onLeftToLease(item, 'xx001');
    expect(alerts()).toHaveLength(1);
    const total = metrics.snapshot().find((m) => m.name === 'work_outcome_not_saved_total');
    expect(total?.series[0]?.value).toBe(NOT_SAVED_ALERT_AFTER + 1);
  });
});
