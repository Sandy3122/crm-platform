// Work-queue metrics (S17-03, PADR-059 A): outcome per kind and pool, claim latency, and the age of
// the oldest due item per pool (the leading indicator of queue health). Attach `onOutcome` to a
// WorkerPool; call `sampleOldestDue` on a timer from the dispatcher process.
import type { Clock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import type { MetricsRegistry } from '../log/index.ts';
import type { ClaimedItem, Outcome, WorkRegistry } from './registry.ts';

export function workMetrics(metrics: MetricsRegistry, registry: WorkRegistry, clock: Clock) {
  const outcomes = metrics.counter('work_outcome_total', ['pool', 'kind', 'outcome']);
  const claimLatency = metrics.histogram(
    'work_claim_latency_ms',
    [10, 100, 1_000, 5_000, 30_000, 300_000],
    ['pool'],
  );
  const oldestDue = metrics.gauge('work_oldest_due_age_ms', ['pool']);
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
    /** called when an item is claimed; first attempts only, so retries do not skew latency */
    onClaim(item: ClaimedItem): void {
      if (item.attempt === 1)
        claimLatency.observe(Math.max(0, clock.now().getTime() - item.notBefore.getTime()), {
          pool: poolOf(item.kind),
        });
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
