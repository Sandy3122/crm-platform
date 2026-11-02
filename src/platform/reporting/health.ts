// Reporting health (A6, PADR-052, 059 A): is a number going stale? Dirty rows are tenant-private, but each one has a
// pending recompute item in the work queue, which the dispatcher role can count across tenants without reading any
// tenant data. Two alerts: the oldest pending recompute is older than 15 minutes, and a tenant with pending
// recomputes has finished none in 30 minutes (a finished item's last claim time stands for its finish: the dispatcher
// role may read claimed_at, not finished_at). Event codes and numbers only.
import type { Clock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import type { BoundLogger, MetricsRegistry } from '../log/index.ts';
import { ROLLUP_RECOMPUTE_KIND } from './engine.ts';

export const DIRTY_STALE_MS = 15 * 60_000;
export const RECOMPUTE_STALL_MS = 30 * 60_000;

export interface ReportingStaleness {
  /** age of the oldest recompute still waiting (0 when none), across all tenants */
  oldestPendingMs: number;
  /** tenants with recomputes waiting longer than 30 minutes and no recompute finished in the last 30 minutes */
  stalledTenants: number;
}

export async function reportingStaleness(db: Database, clock: Clock): Promise<ReportingStaleness> {
  const now = clock.now();
  const stallBefore = new Date(now.getTime() - RECOMPUTE_STALL_MS);
  const r = await db.withDispatcher(({ db: d }) =>
    sql<{ oldest: Date | null; stalled: string }>`
      select (select min(not_before) from platform.work_item
               where kind = ${ROLLUP_RECOMPUTE_KIND} and state in ('ready', 'claimed') and not_before <= ${now}) as oldest,
             (select count(*) from (
                select p.tenant_id from platform.work_item p
                 where p.kind = ${ROLLUP_RECOMPUTE_KIND} and p.state in ('ready', 'claimed') and p.not_before <= ${stallBefore}
                   and not exists (select 1 from platform.work_item f
                                    where f.tenant_id = p.tenant_id and f.kind = ${ROLLUP_RECOMPUTE_KIND}
                                      and f.state = 'done' and f.claimed_at > ${stallBefore})
                 group by p.tenant_id) s) as stalled`.execute(d),
  );
  const row = r.rows[0];
  return {
    oldestPendingMs: row?.oldest ? Math.max(0, now.getTime() - new Date(row.oldest).getTime()) : 0,
    stalledTenants: Number(row?.stalled ?? 0),
  };
}

/** Run on a timer from the worker: sets the gauge and raises the two alerts. */
export function reportingHealth(metrics: MetricsRegistry, clock: Clock, log?: BoundLogger) {
  const oldest = metrics.gauge('reporting_oldest_dirty_age_ms');
  const stalled = metrics.gauge('reporting_stalled_tenants');
  return async (db: Database): Promise<ReportingStaleness> => {
    const s = await reportingStaleness(db, clock);
    oldest.set(s.oldestPendingMs);
    stalled.set(s.stalledTenants);
    if (s.oldestPendingMs > DIRTY_STALE_MS)
      log?.warn('reporting.dirty_stale', {
        duration_ms: s.oldestPendingMs,
        reason_code: 'oldest_dirty_over_15m',
      });
    if (s.stalledTenants > 0)
      log?.warn('reporting.recompute_stalled', {
        count: s.stalledTenants,
        reason_code: 'no_recompute_in_30m',
      });
    return s;
  };
}
