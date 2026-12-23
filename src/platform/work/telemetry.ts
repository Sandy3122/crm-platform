// Work-queue metrics (S17-03, PADR-059 A): outcome per kind and pool, claim latency, and the age of
// the oldest due item per pool (the leading indicator of queue health). Attach `onOutcome` to a
// WorkerPool; call `sampleOldestDue` on a timer from the dispatcher process.
import type { Clock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import type { BoundLogger, MetricsRegistry } from '../log/index.ts';
import type { ClaimedItem, Outcome, WorkRegistry } from './registry.ts';

/** An item whose external effect is unknown must be looked at: older than this, it raises an alert. */
export const OUTCOME_UNKNOWN_ALERT_MS = 15 * 60_000;

/** The same item could not be saved this many times in a row: it will not get better by itself, so it raises an alert. */
export const NOT_SAVED_ALERT_AFTER = 3;
/** how many such items are remembered; the oldest is forgotten first */
const NOT_SAVED_REMEMBERED = 1000;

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

export function workMetrics(
  metrics: MetricsRegistry,
  registry: WorkRegistry,
  clock: Clock,
  log?: BoundLogger,
) {
  const outcomes = metrics.counter('work_outcome_total', ['pool', 'kind', 'outcome']);
  const leftToLease = metrics.counter('work_outcome_not_saved_total', ['pool', 'kind', 'result']);
  const merged = metrics.counter('work_merged_total', ['pool', 'kind']);
  /** in this process only: how often in a row each item's outcome was not saved */
  const notSaved = new Map<string, number>();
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
      notSaved.delete(item.id);
      outcomes.inc({ pool, kind: item.kind, outcome: outcome.status });
    },
    /** Two waiting items with one dedupe key became one. */
    onMerged(item: ClaimedItem): void {
      merged.inc({ pool: poolOf(item.kind), kind: item.kind });
    },
    /**
     * An outcome the database did not take: the item waits for its lease to end. Kind and code only. From the third time in a
     * row for the same item an alert names it (its id), once per try: it would go round for ever.
     */
    onLeftToLease(item: ClaimedItem, errorCode: string): void {
      const pool = poolOf(item.kind);
      leftToLease.inc({ pool, kind: item.kind, result: errorCode });
      log?.error('work.outcome_not_saved', { pool, work_kind: item.kind, error_code: errorCode });
      const times = (notSaved.get(item.id) ?? 0) + 1;
      notSaved.delete(item.id); // to the end: the oldest is first
      notSaved.set(item.id, times);
      if (notSaved.size > NOT_SAVED_REMEMBERED) notSaved.delete(notSaved.keys().next().value as string);
      if (times >= NOT_SAVED_ALERT_AFTER)
        log?.error('work.item_never_saved', {
          pool,
          work_kind: item.kind,
          work_item_id: item.id,
          error_code: errorCode,
          count: times,
        });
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
