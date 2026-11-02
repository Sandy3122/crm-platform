// The production wiring of the work queue (S17-21). One function registers every platform work kind, and one
// starts a worker pool for each pool that has kinds. The API process and the worker process both build their
// registry here, so an item the API enqueues is a kind the worker knows. A test lists the result (A3).

import { createWorkflowEngine } from '../automation/engine.ts';
import { AutomationRegistry } from '../automation/registry.ts';
import { reservationExpireKind } from '../booking/expiry.ts';
import type { Clock } from '../clock/index.ts';
import type { Database } from '../db/index.ts';
import { EventBus } from '../events/index.ts';
import { feedSequencerKind } from '../feed/index.ts';
import { idempotencyExpireKind } from '../http/idempotency.ts';
import { inboundProcessKind } from '../inbound/process.ts';
import { type BoundLogger, MetricsRegistry } from '../log/index.ts';
import { createReporting, createReportingRegistry, reportingImpls } from '../reporting/index.ts';
import { type Pool, WorkerPool, WorkRegistry, workMetrics } from '../work/index.ts';

export interface Runtime {
  registry: WorkRegistry;
  bus: EventBus;
}

/** Registers every platform work kind. Feature modules add theirs here when they arrive. */
export function buildRuntime(clock: Clock): Runtime {
  const registry = new WorkRegistry();
  const bus = new EventBus(registry, clock);
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(reservationExpireKind(clock));
  registry.register(inboundProcessKind(clock));
  createReporting({ clock, registry, bus, rollups: createReportingRegistry(), impls: reportingImpls });
  createWorkflowEngine({
    clock,
    registry,
    bus,
    automation: new AutomationRegistry(),
    // No action is implemented yet (tasks, messages and the rest arrive with their modules). A step that
    // reaches this fails loudly and goes to the dead letters; nothing is silently skipped.
    executor: async (_tx, req) => {
      throw new Error(`action ${String(req.action)} has no implementation yet`);
    },
  });
  return { registry, bus };
}

const POOL_CONCURRENCY: Record<Pool, number> = { a: 4, b: 4, c: 2, d: 2, e: 1 };

export interface RunningWorkers {
  metrics: MetricsRegistry;
  stop(): Promise<void>;
}

/** Starts one WorkerPool per pool that has at least one registered kind, with the queue metrics attached. */
export function startWorkers(
  db: Database,
  runtime: Runtime,
  clock: Clock,
  opts: { workerId: string; pollMs?: number; sampleMs?: number; log?: BoundLogger },
): RunningWorkers {
  const metrics = new MetricsRegistry();
  const wm = workMetrics(metrics, runtime.registry, clock, opts.log);
  const pools = [...new Set(runtime.registry.all().map((k) => k.pool))].map(
    (pool) =>
      new WorkerPool(db, runtime.registry, clock, {
        pool,
        workerId: `${opts.workerId}-${pool}`,
        concurrency: POOL_CONCURRENCY[pool],
        ...(opts.pollMs ? { pollMs: opts.pollMs } : {}),
        onOutcome: wm.onOutcome,
        onClaim: wm.onClaim,
      }),
  );
  for (const p of pools) p.start();
  const timer = setInterval(() => {
    void wm.sampleOldestDue(db).catch(() => {});
    void wm.sampleOutcomeUnknown(db).catch(() => {});
  }, opts.sampleMs ?? 15_000);
  timer.unref();
  return {
    metrics,
    async stop() {
      clearInterval(timer);
      await Promise.all(pools.map((p) => p.stop()));
    },
  };
}
