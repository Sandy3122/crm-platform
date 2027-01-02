// The production wiring of the work queue (S17-21). One function registers every platform work kind, and one
// starts a worker pool for each pool that has kinds. The API process and the worker process both build their
// registry here, so an item the API enqueues is a kind the worker knows. A test lists the result (A3).

import {
  createWorkflowEngine,
  type Engine,
  type EngineNotify,
  type UsageCrossed,
} from '../automation/engine.ts';
import { AutomationRegistry } from '../automation/registry.ts';
import { reservationExpireKind } from '../booking/expiry.ts';
import type { Clock } from '../clock/index.ts';
import type { WorkerPoolName } from '../config/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { EventBus } from '../events/index.ts';
import { feedSequencerKind } from '../feed/index.ts';
import { idempotencyExpireKind } from '../http/idempotency.ts';
import { uuidv7 } from '../ids.ts';
import type { BookingReplyDeps } from '../inbound/booking-reply.ts';
import type { InboxDeadLetterAlert } from '../inbound/lead-attention.ts';
import type { LeadWiring } from '../inbound/lead-processing.ts';
import type { InboundIdentityPort } from '../inbound/port.ts';
import { inboundProcessKind } from '../inbound/process.ts';
import { limitsIn } from '../limits/resolver.ts';
import { type BoundLogger, type Logger, MetricsRegistry } from '../log/index.ts';
import type { SendPath } from '../messaging/send.ts';
import {
  createReporting,
  createReportingRegistry,
  type Reporting,
  reportingHealth,
  reportingImpls,
} from '../reporting/index.ts';
import type { FingerprintKeys } from '../retention/index.ts';
import { runnableTenantIds } from '../tenancy/index.ts';
import { fanOutOrQueue } from '../webhooks/index.ts';
import {
  type KindGroupCap,
  type PermissionAtFence,
  type Pool,
  WorkerPool,
  WorkRegistry,
  workMetrics,
} from '../work/index.ts';

/**
 * Arms every tenant's nightly and weekly reporting rebuilds (the items re-arm themselves, so this only fills in new
 * tenants). Each tenant is armed on its own: one tenant's failure neither undoes another's nor skips the tenants after
 * it, and failures are counted in one warning with no tenant in it. Returns the number of tenants that failed.
 */
export async function armReportingSchedules(
  db: Database,
  reporting: Pick<Reporting, 'ensureNightlyRebuild' | 'ensureWeeklyRebuild'>,
  log?: BoundLogger,
): Promise<number> {
  let failed = 0;
  // listed as the dispatcher role: the application role sees no tenant without a tenant context (test/tenant-listing)
  for (const id of await runnableTenantIds(db)) {
    try {
      await db.withTenant(id, async (tx) => {
        await reporting.ensureNightlyRebuild(tx, uuidv7());
        await reporting.ensureWeeklyRebuild(tx, uuidv7());
      });
    } catch {
      failed++;
    }
  }
  if (failed > 0) log?.warn('reporting.schedule_arm_failed', { count: failed, reason_code: 'arm_error' });
  return failed;
}

export interface Runtime {
  registry: WorkRegistry;
  bus: EventBus;
  reporting: Reporting;
  /** the trigger, action and guard catalogue; modules add theirs at the composition root (looked up at run time) */
  automation: AutomationRegistry;
  /**
   * The inbox processor's identity port (M4-05). The composition root sets it once the modules exist (src/app
   * compose.ts and worker.ts); the processor reads it at run time. Unset, a Gallabox entry goes to the dead letters
   * with `no_identity_port` and nothing is created.
   */
  inbound: {
    port: InboundIdentityPort | undefined;
    /**
     * The lead path (M5-06): set by the composition root with the route resolver and the intake port. Unset, a Meta
     * lead entry is only marked processed (as before M5).
     */
    leads?: LeadWiring | undefined;
    /** said when an inbox entry ends in the dead letters; the worker sets it with its logger */
    deadLetter?: InboxDeadLetterAlert | undefined;
    /**
     * Confirm by reply (M6-13): the send path's recipient match and the Task port, set by the composition root
     * (src/app/booking-reply.ts). Unset, a quick-reply tap is only a message on the staff thread.
     */
    bookingReply?: BookingReplyWiring | undefined;
    /** where the inbox processor logs the holding reply's outcome (M11-07); the worker sets it with its logger */
    logger?: Logger | undefined;
    /** when a WhatsApp sender was last erased in the tenant (M12-21); the worker sets it when the fingerprint key is configured */
    erasedAt?:
      | ((
          tx: TenantTx,
          sender: { kind: 'phone' | 'provider_user'; key: string },
        ) => Promise<Date | undefined>)
      | undefined;
    /** M15-S7: the keys a website's own visitor id is fingerprinted with; set where the key is configured (else no id is matched) */
    siteVisitKeys?: FingerprintKeys | undefined;
  };
  /**
   * The one outbound send path (M4-07). The composition root registers its work kind and sets it (src/app/send-ports.ts,
   * from compose.ts and worker.ts); the kind is not in this registry by itself because its ports are the modules'.
   */
  messaging: { send: SendPath | undefined };
  /** the workflow engine's kinds and `stepStillValid`, which the send path asks just before a workflow's send is made */
  workflow: Engine;
  /**
   * Where the engine's notices to people go (M6-07): the composition root sets `notify` to the Task module's
   * admin-alert sink. Unset (a test, a process without the Task module), a breaker trip or warning is still
   * audited and logged — a notice is never the only record.
   */
  notices: {
    notify?: EngineNotify;
    publisherRemoved?: MembershipRemovedNotice;
    /** M11-04: the composition root queues the usage e-mail notice here (src/platform/limits/notices.ts) */
    usageCrossed?: UsageCrossed;
    /**
     * M16-08b: where the engine logs a blocked run or a tripped breaker (codes and ids only); the worker sets it with
     * its logger. Unset, the run is still audited and the notice still raised.
     */
    log?: BoundLogger;
  };
}

/**
 * M6-08: called inside the transaction that removes a Membership. The automations that person published keep
 * running - the engine acts as the system, not as them - so the tenant's administrators are told instead, because
 * the publish escalation rule is checked again at every resume. The composition root sets it
 * (`src/app/publisher-removed.ts`, and since M15-IX the person's open chats going back to their team's queue,
 * PADR-108 point 8); the member route takes it from here.
 */
export type MembershipRemovedNotice = (
  tx: TenantTx,
  a: { membershipId: string; correlationId: string },
) => Promise<void>;

/** What `inbound.bookingReply` holds: the parts of the reply rule that come from outside the platform. */
export type BookingReplyWiring = Omit<BookingReplyDeps, 'clock' | 'registry' | 'bus'>;

/**
 * Registers every platform work kind. Feature modules add theirs here when they arrive. `log`: the workflow engine's
 * log lines (an operator tool passes its own, src/app/tool-runtime.ts).
 */
export function buildRuntime(clock: Clock, log?: BoundLogger): Runtime {
  const registry = new WorkRegistry();
  const bus = new EventBus(registry, clock);
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(
    feedSequencerKind(
      clock,
      () => registry,
      (tx, range, correlationId) => fanOutOrQueue(tx, registry, clock, range, correlationId),
    ),
  );
  registry.register(reservationExpireKind(clock));
  const inbound: Runtime['inbound'] = { port: undefined };
  // the one send path, set by the composition root; the inbox processor reads it at run time (the holding reply)
  const messaging: Runtime['messaging'] = { send: undefined };
  registry.register(
    inboundProcessKind(clock, {
      port: () => inbound.port,
      bus: () => bus,
      leads: () => inbound.leads,
      registry: () => registry,
      deadLetter: () => inbound.deadLetter,
      bookingReply: () => inbound.bookingReply,
      send: () => messaging.send,
      logger: () => inbound.logger,
      erasedAt: () => inbound.erasedAt,
      siteVisitKeys: () => inbound.siteVisitKeys,
    }),
  );
  const reporting = createReporting({
    clock,
    registry,
    bus,
    rollups: createReportingRegistry(),
    impls: reportingImpls,
  });
  const automation = new AutomationRegistry();
  // The engine is built before the modules register anything, so its notice sink is late-bound: the composition
  // root (API and worker alike) puts the Task module's admin-alert sink in here. Unset, a notice is still audited
  // and logged; it just reaches nobody, which is what M6-08 and M6-09 recorded as their open half.
  // `log` is an operator tool's own (it has no worker that sets it later); the engine writes through `notices.log` only
  const notices: Runtime['notices'] = log ? { log } : {};
  const workflow = createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    // the tenant's plan from platform.tenant_plan (PADR-097, M11-02), read inside the run's own transaction
    planFor: limitsIn,
    notify: async (tx, notice) => {
      await notices.notify?.(tx, notice);
    },
    usageCrossed: async (tx, crossing) => {
      await notices.usageCrossed?.(tx, crossing);
    },
    // late-bound like the notices: the engine is built before the worker has its logger
    log: {
      debug: (code, fields) => notices.log?.debug(code, fields),
      info: (code, fields) => notices.log?.info(code, fields),
      warn: (code, fields) => notices.log?.warn(code, fields),
      error: (code, fields) => notices.log?.error(code, fields),
    },
    // No action is implemented yet (tasks, messages and the rest arrive with their modules). A step that
    // reaches this fails loudly and goes to the dead letters; nothing is silently skipped.
    executor: async (_tx, req) => {
      throw new Error(`action ${String(req.action)} has no implementation yet`);
    },
  });
  return { registry, bus, reporting, automation, inbound, messaging, workflow, notices };
}

// c (webhooks): an endpoint gets at most 2 places (PADR-050), one when it is slow, and a tenant 3, so a receiver that hangs leaves
// room for the tenant's other endpoints, and two tenants leave room for the others (M12-13, proposed in PADR-099; the sizing
// note of PADR-049 says 4 in all). A place only waits for an answer: it holds no database connection meanwhile.
export const POOL_CONCURRENCY: Record<Pool, number> = { a: 4, b: 4, c: 8, d: 2, e: 1 };
/** Places one tenant may take in a pool; half of it where nothing is said. */
export const TENANT_CAP: Partial<Record<Pool, number>> = { c: 3 };
/**
 * M16-12a: kinds that may hold at most this many places of a pool in one process. Pool c is shared by partner webhooks and the
 * ad-result sender (`ad_results.*`); the sender takes at most half, so a platform that hangs never stops the webhooks.
 */
export const KIND_GROUP_CAP: Partial<Record<Pool, KindGroupCap>> = {
  c: { has: (kind) => kind.startsWith('ad_results.'), cap: Math.floor(POOL_CONCURRENCY.c / 2) },
};

/**
 * M15 C4 (PADR-055 A: pool b carries "the scheduler that creates periodic work items"): the process that runs this pool also runs
 * the loops tied to no pool: the reporting arms and queue samplers below, and the worker's hourly checks (src/app/worker.ts).
 * Every one of them is safe when several processes run it (dedupe keys, idempotent writes); none runs in a process without b.
 */
export const SCHEDULER_POOL: Pool = 'b';

// the pool names of the configuration and of the work queue are the same set (a compile error otherwise)
const poolNamesAgree: [Pool, WorkerPoolName] extends [WorkerPoolName, Pool] ? true : never = true;
void poolNamesAgree;

export interface RunningWorkers {
  metrics: MetricsRegistry;
  /** M15 C4: the pools this process claims work for (only pools with a registered kind), in name order */
  pools: readonly Pool[];
  /** M15 C4: whether this process runs the scheduler (it runs SCHEDULER_POOL) */
  scheduler: boolean;
  stop(): Promise<void>;
}

/**
 * Starts one WorkerPool per pool that has at least one registered kind (only the `pools` named, when given), with the queue
 * metrics attached. The loops tied to no pool run only with SCHEDULER_POOL; a process without it says so at its start.
 */
export function startWorkers(
  db: Database,
  runtime: Runtime,
  clock: Clock,
  opts: {
    workerId: string;
    pollMs?: number;
    sampleMs?: number;
    log?: BoundLogger;
    /**
     * PADR-074 Decision 3: the delivery fence's permission re-check, built by the composition root from the one
     * enforcement point. Left out, a kind that declares `deliverPermission` withholds its result (fails closed);
     * every kind that declares none is unaffected.
     */
    holdsPermission?: PermissionAtFence;
    /** M15 C4: the pools to run (config `workerPools`); absent = every pool with a registered kind */
    pools?: readonly Pool[] | undefined;
    /**
     * M15-B1: how long a stop waits for the items in hand before it gives the rest back to the queue (WorkerPool.stop).
     * Left out, a stop waits as long as they take (tests). The worker process passes CRM_WORKER_STOP_GRACE_MS.
     */
    stopGraceMs?: number;
  },
): RunningWorkers {
  const metrics = new MetricsRegistry();
  const wm = workMetrics(metrics, runtime.registry, clock, opts.log);
  const withKinds = new Set(runtime.registry.all().map((k) => k.pool));
  const wanted = opts.pools ?? [...withKinds];
  // a named pool with no kind (pool e while AI is off) runs nothing: said, so an empty deployment is not mistaken for a working one
  for (const pool of wanted) if (!withKinds.has(pool)) opts.log?.warn('worker.pool_without_kinds', { pool });
  const running = wanted.filter((p) => withKinds.has(p)).sort();
  const scheduler = wanted.includes(SCHEDULER_POOL);
  const pools = running.map(
    (pool) =>
      new WorkerPool(db, runtime.registry, clock, {
        pool,
        workerId: `${opts.workerId}-${pool}`,
        concurrency: POOL_CONCURRENCY[pool],
        ...(TENANT_CAP[pool] ? { inflightCapPerTenant: TENANT_CAP[pool] } : {}),
        ...(KIND_GROUP_CAP[pool] ? { kindGroup: KIND_GROUP_CAP[pool] } : {}),
        ...(opts.pollMs ? { pollMs: opts.pollMs } : {}),
        onOutcome: wm.onOutcome,
        onClaim: wm.onClaim,
        onLeftToLease: wm.onLeftToLease,
        onPollFailed: wm.onPollFailed,
        onMerged: wm.onMerged,
        // ids and codes only, as every work log line
        onGivenBack: (item) => opts.log?.warn('work.given_back_at_stop', { pool, work_kind: item.kind }),
        ...(opts.holdsPermission ? { holdsPermission: opts.holdsPermission } : {}),
      }),
  );
  for (const p of pools) p.start();
  if (!scheduler) {
    // the hourly checks, reporting arms and queue samplers run in the deployment of pool b: if none runs it, they run nowhere
    opts.log?.warn('worker.scheduler_elsewhere', { pool: SCHEDULER_POOL, reason_code: 'pool_not_here' });
    return {
      metrics,
      pools: running,
      scheduler,
      async stop() {
        await Promise.all(pools.map((p) => p.stop()));
      },
    };
  }
  // Every tenant gets its nightly and weekly reporting rebuilds (the items re-arm themselves, so this only fills in new
  // tenants).
  const ensureNightly = () => armReportingSchedules(db, runtime.reporting, opts.log);
  const reportStaleness = reportingHealth(metrics, clock, opts.log);
  let lastEnsure = Number.NEGATIVE_INFINITY;
  const timer = setInterval(() => {
    void wm.sampleOldestDue(db).catch(() => {});
    void wm.sampleOutcomeUnknown(db).catch(() => {});
    void reportStaleness(db).catch(() => {});
    if (clock.now().getTime() - lastEnsure >= 3_600_000) {
      lastEnsure = clock.now().getTime();
      void ensureNightly().catch(() => {});
    }
  }, opts.sampleMs ?? 15_000);
  timer.unref();
  return {
    metrics,
    pools: running,
    scheduler,
    async stop() {
      clearInterval(timer);
      const grace = opts.stopGraceMs === undefined ? {} : { graceMs: opts.stopGraceMs };
      await Promise.all(pools.map((p) => p.stop(grace)));
    },
  };
}
