// Work-queue metrics (S17-03, PADR-059 A): outcome per kind and pool, claim latency, and the age of
// the oldest due item per pool (the leading indicator of queue health). Attach `onOutcome` to a
// WorkerPool; call `sampleOldestDue` on a timer from the dispatcher process.
import type { Clock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import type { BoundLogger, MetricsRegistry } from '../log/index.ts';
import type { ClaimedItem, Outcome, Pool, WorkRegistry } from './registry.ts';

/** An item whose external effect is unknown must be looked at: older than this, it raises an alert. */
export const OUTCOME_UNKNOWN_ALERT_MS = 15 * 60_000;

/** A pool whose claim rounds fail writes one line per error code in this time; the counter counts every failure. */
export const POLL_FAILED_LOG_MS = 60_000;

export interface OutcomeUnknownSummary {
  kind: string;
  count: number;
  /** age of the oldest item, measured from its last claim */
  oldestAgeMs: number;
}

/** Items waiting for a person to find out what happened: counts per kind, no tenant data. */
export async function outcomeUnknownSummary(db: Database, clock: Clock): Promise<OutcomeUnknownSummary[]> {
  const now = clock.now();
  const rows = await db.withDispatcher(({ db: d }) =>
    sql<{ kind: string; n: string; oldest: Date | null }>`
      select kind, count(*) as n, min(claimed_at) as oldest
        from platform.work_item where state = 'outcome_unknown' group by kind order by kind`.execute(d),
  );
  return rows.rows.map((r) => ({
    kind: r.kind,
    count: Number(r.n),
    oldestAgeMs: r.oldest ? Math.max(0, now.getTime() - new Date(r.oldest).getTime()) : 0,
  }));
}

/** The IDs to investigate (ID, tenant, kind only), oldest first. */
export async function listOutcomeUnknown(
  db: Database,
  limit = 100,
): Promise<{ id: string; tenantId: string; kind: string }[]> {
  const rows = await db.withDispatcher(({ db: d }) =>
    sql<{ id: string; tenant_id: string; kind: string }>`
      select id, tenant_id, kind from platform.work_item
       where state = 'outcome_unknown' order by claimed_at nulls last, id limit ${limit}`.execute(d),
  );
  return rows.rows.map((r) => ({ id: r.id, tenantId: r.tenant_id, kind: r.kind }));
}

/** One business's work items in trouble (M17-19 system health): counts, and the oldest moment each trouble is measured from. */
export interface WorkTrouble {
  tenantId: string;
  /** gave up (dead letters); the oldest is measured from its last claim (the dispatcher cannot read finished_at) */
  dead: number;
  deadOldestAt: Date | null;
  /** waiting for a person to find out what happened; from the last claim */
  outcomeUnknown: number;
  outcomeUnknownOldestAt: Date | null;
  /** still waiting after their expiry (drop_after passed: held, they will be dropped, never sent late); from drop_after */
  expired: number;
  expiredOldestAt: Date | null;
  /** claimed, and the lease ended without an outcome (the worker went away); from the end of the lease */
  stuckLeases: number;
  stuckLeasesOldestAt: Date | null;
}

/**
 * The work items in trouble of every business (or one), counted per business in ONE statement by the dispatcher role, the
 * one role that may see every tenant's scheduling columns (PADR-019 approved deviation): ids, states and times only, never a
 * payload, a reference or an error code. Only businesses with at least one item in trouble come back.
 */
export async function workTroubleByTenant(
  db: Database,
  now: Date,
  tenantId?: string,
): Promise<WorkTrouble[]> {
  // one business: a plain equality on tenant_id, so the planner can use the tenant index (no "is null or" filter)
  const oneTenant = tenantId ? sql`and tenant_id = ${tenantId}::uuid` : sql``;
  const rows = await db.withDispatcher(({ db: d }) =>
    sql<{
      tenant_id: string;
      dead: string;
      dead_at: Date | null;
      unknown: string;
      unknown_at: Date | null;
      expired: string;
      expired_at: Date | null;
      stuck: string;
      stuck_at: Date | null;
    }>`
      select tenant_id,
             count(*) filter (where state = 'dead') as dead,
             min(claimed_at) filter (where state = 'dead') as dead_at,
             count(*) filter (where state = 'outcome_unknown') as unknown,
             min(claimed_at) filter (where state = 'outcome_unknown') as unknown_at,
             count(*) filter (where state = 'ready' and drop_after < ${now}) as expired,
             min(drop_after) filter (where state = 'ready' and drop_after < ${now}) as expired_at,
             count(*) filter (where state = 'claimed' and lease_until < ${now}) as stuck,
             min(lease_until) filter (where state = 'claimed' and lease_until < ${now}) as stuck_at
        from platform.work_item
       where (state in ('dead', 'outcome_unknown')
              or (state = 'ready' and drop_after < ${now})
              or (state = 'claimed' and lease_until < ${now}))
         ${oneTenant}
       group by tenant_id`.execute(d),
  );
  const at = (d: Date | null) => (d ? new Date(d) : null);
  return rows.rows.map((r) => ({
    tenantId: r.tenant_id,
    dead: Number(r.dead),
    deadOldestAt: at(r.dead_at),
    outcomeUnknown: Number(r.unknown),
    outcomeUnknownOldestAt: at(r.unknown_at),
    expired: Number(r.expired),
    expiredOldestAt: at(r.expired_at),
    stuckLeases: Number(r.stuck),
    stuckLeasesOldestAt: at(r.stuck_at),
  }));
}

export function workMetrics(
  metrics: MetricsRegistry,
  registry: WorkRegistry,
  clock: Clock,
  log?: BoundLogger,
) {
  const outcomes = metrics.counter('work_outcome_total', ['pool', 'kind', 'outcome']);
  const leftToLease = metrics.counter('work_outcome_not_saved_total', ['pool', 'kind', 'result']);
  const pollFailed = metrics.counter('work_poll_failed_total', ['pool', 'result']);
  /** per pool and error code: when the last line was written, and the failures since that have none */
  const pollLines = new Map<string, { at: number; unsaid: number }>();
  const merged = metrics.counter('work_merged_total', ['pool', 'kind']);
  const claimLatency = metrics.histogram(
    'work_claim_latency_ms',
    [10, 100, 1_000, 5_000, 30_000, 300_000],
    ['pool'],
  );
  const oldestDue = metrics.gauge('work_oldest_due_age_ms', ['pool']);
  const unknownItems = metrics.gauge('work_outcome_unknown_items', ['kind']);
  const poolOf = (kind: string): string => {
    try {
      return registry.get(kind).pool;
    } catch {
      return 'unknown';
    }
  };
  return {
    onOutcome(item: ClaimedItem, outcome: Outcome | { status: 'fenced' }): void {
      const pool = poolOf(item.kind);
      outcomes.inc({ pool, kind: item.kind, outcome: outcome.status });
    },
    /** Two waiting items with one dedupe key became one. */
    onMerged(item: ClaimedItem): void {
      merged.inc({ pool: poolOf(item.kind), kind: item.kind });
    },
    /**
     * An outcome the database did not take: the item waits for its lease to end. Kind and code only. When the attempt before
     * was not saved either (the claim says so, whichever worker made that attempt), it will not get better by itself: an
     * alert names the item by its id, once per try, because it would go round for ever.
     */
    onLeftToLease(item: ClaimedItem, errorCode: string): void {
      const pool = poolOf(item.kind);
      leftToLease.inc({ pool, kind: item.kind, result: errorCode });
      log?.error('work.outcome_not_saved', { pool, work_kind: item.kind, error_code: errorCode });
      if (item.reclaimed)
        log?.error('work.item_never_saved', {
          pool,
          work_kind: item.kind,
          work_item_id: item.id,
          error_code: errorCode,
          attempt: item.attempt,
        });
    },
    /**
     * A claim round failed, so the pool took no work in it. Every failure is counted; the log gets the first one and then at most
     * one line a minute, with the number of failures since the last line, so a database that is away does not flood it.
     */
    onPollFailed(pool: Pool, errorCode: string): void {
      pollFailed.inc({ pool, result: errorCode });
      const key = `${pool}:${errorCode}`;
      const now = clock.now().getTime();
      const last = pollLines.get(key);
      if (last && now - last.at < POLL_FAILED_LOG_MS) {
        last.unsaid++;
        return;
      }
      log?.error('work.poll_failed', { pool, error_code: errorCode, count: (last?.unsaid ?? 0) + 1 });
      pollLines.set(key, { at: now, unsaid: 0 });
    },
    /** called when an item is claimed; first attempts only, so retries do not skew latency */
    onClaim(item: ClaimedItem): void {
      if (item.attempt === 1)
        claimLatency.observe(Math.max(0, clock.now().getTime() - item.notBefore.getTime()), {
          pool: poolOf(item.kind),
        });
    },
    /** Gauge per kind, and an alert for each kind with an item waiting longer than 15 minutes. Run on a timer. */
    async sampleOutcomeUnknown(db: Database): Promise<OutcomeUnknownSummary[]> {
      const summary = await outcomeUnknownSummary(db, clock);
      for (const s of summary) {
        unknownItems.set(s.count, { kind: s.kind });
        if (s.oldestAgeMs > OUTCOME_UNKNOWN_ALERT_MS)
          log?.warn('work.outcome_unknown_stale', {
            work_kind: s.kind,
            count: s.count,
            duration_ms: s.oldestAgeMs,
          });
      }
      return summary;
    },
    async sampleOldestDue(db: Database): Promise<void> {
      const now = clock.now();
      const rows = await db.withDispatcher(({ db: d }) =>
        sql<{ pool: string; oldest: Date | null }>`
          select p.pool, (select min(w.not_before) from platform.work_item w
                           where w.pool = p.pool and w.state = 'ready' and w.not_before <= ${now}) as oldest
            from (values ('a'), ('b'), ('c'), ('d'), ('e')) as p(pool)`.execute(d),
      );
      for (const r of rows.rows)
        oldestDue.set(r.oldest ? now.getTime() - new Date(r.oldest).getTime() : 0, { pool: r.pool });
    },
  };
}
