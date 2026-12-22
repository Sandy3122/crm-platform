// The daily purge of the change feed (PADR-043: entries are kept 30 days; PADR-049).
//
//  * The age is counted from when an entry was NUMBERED: only then could a client read it, so each one can be read for the
//    full 30 days. An entry that is not numbered yet is never deleted.
//  * Entries go from the front, in number order, and the purge stops at the first one that is young enough. The purge
//    point is therefore exact: a cursor at it continues, a cursor before it has really lost an entry and gets 410.
//  * One item per tenant and day, armed by the worker's hourly check when the oldest entry is due. A full batch comes back
//    a minute later. A dead item is said, and the next check arms a fresh one.
//  * Suspended: runs. Maintenance: waits (a restore or a move may be reading or writing the feed) and catches up after.
// Alerts, logs and the work item hold ids and counts only.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Logger, MetricsRegistry } from '../log/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';

export const FEED_PURGE_KIND = 'platform.feed_purge';
export const FEED_RETENTION_DAYS = 30;
export const FEED_PURGE_BATCH = 5_000;
export const FEED_PURGE_SOON_MS = 60_000;
const DAY_MS = 86_400_000;
const DEDUPE_KEY = 'feed_purge';

export interface FeedPurgeAlert {
  purged(info: { tenantId: string; workItemId: string; count: number }): void;
  deadLettered(info: { tenantId: string; workItemId: string; errorCode: string }): void;
}

export function feedPurgeAlert(logger: Logger, metrics: MetricsRegistry): FeedPurgeAlert {
  const purged = metrics.counter('feed_entries_purged_total');
  const dead = metrics.counter('feed_purge_dead_letter_total');
  const line = (tenantId: string, workItemId: string) => logger.with({ tenantId, correlationId: workItemId });
  return {
    purged({ tenantId, workItemId, count }) {
      purged.inc({}, count);
      line(tenantId, workItemId).info('feed.purged', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'feed_retention',
      });
    },
    deadLettered({ tenantId, workItemId, errorCode }) {
      dead.inc();
      line(tenantId, workItemId).error('feed.purge_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        error_code: errorCode,
      });
    },
  };
}

const cutoffOf = (now: Date): Date => new Date(now.getTime() - FEED_RETENTION_DAYS * DAY_MS);

/**
 * Delete the oldest entries numbered before `before`, at most `batch` of them, and move the purge point with them in the
 * same transaction. Answers how many went, and whether more may be due.
 */
export async function purgeFeed(
  tx: TenantTx,
  before: Date,
  batch = FEED_PURGE_BATCH,
): Promise<{ purged: number; more: boolean }> {
  const r = await sql<{ max: string | null; n: number }>`
    with head as (
      select id, seq, sequenced_at from platform.change_entry where seq is not null order by seq limit ${batch}
    ), edge as (
      select min(seq) as seq from head where sequenced_at >= ${before}
    ), gone as (
      delete from platform.change_entry c
       using head, edge
       where c.id = head.id and (edge.seq is null or head.seq < edge.seq)
      returning c.seq
    ) select max(seq)::text as max, count(*)::int as n from gone`.execute(tx.db);
  const max = r.rows[0]?.max;
  if (max) {
    await sql`update platform.feed_state set purged_through_seq = greatest(purged_through_seq, ${max}::bigint)`.execute(
      tx.db,
    );
  }
  const purged = r.rows[0]?.n ?? 0;
  return { purged, more: purged === batch };
}

/** The worker's hourly call for each runnable tenant. Arms a run when one is due; answers whether it did. */
export async function ensureFeedPurge(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const now = clock.now();
  const due = await sql<{ due: boolean }>`
    select coalesce((select sequenced_at < ${cutoffOf(now)} from platform.change_entry
                      where seq is not null order by seq limit 1), false)
       and not exists (select 1 from platform.work_item
                        where kind = ${FEED_PURGE_KIND}
                          and (state in ('ready', 'claimed')
                               or (state = 'done' and finished_at > ${new Date(now.getTime() - DAY_MS)}))) as due`.execute(
    tx.db,
  );
  if (!due.rows[0]?.due) return false;
  await enqueue(tx, registry, clock, { kind: FEED_PURGE_KIND, correlationId, dedupeKey: DEDUPE_KEY });
  return true;
}

export function feedPurgeKind(deps: {
  clock: Clock;
  registry: () => WorkRegistry;
  alert?: FeedPurgeAlert | undefined;
}): WorkKind {
  return {
    name: FEED_PURGE_KIND,
    // housekeeping in the database, no vendor call
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a late run still deletes the same entries' },
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    onDeadLetter: (item, errorCode) =>
      deps.alert?.deadLettered({ tenantId: item.tenantId, workItemId: item.id, errorCode }),
    handler: async (ctx) => {
      const { correlationId } = await ctx.details();
      const now = deps.clock.now();
      const purged = await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return 0; // the pool records "fenced"
        const r = await purgeFeed(tx, cutoffOf(now));
        if (r.more)
          await enqueue(tx, deps.registry(), deps.clock, {
            kind: FEED_PURGE_KIND,
            correlationId,
            dedupeKey: DEDUPE_KEY,
            notBefore: new Date(now.getTime() + FEED_PURGE_SOON_MS),
          });
        await ctx.completeIn(tx);
        return r.purged;
      });
      // after the commit: a rolled-back or fenced run says nothing
      if (purged > 0)
        deps.alert?.purged({ tenantId: ctx.item.tenantId, workItemId: ctx.item.id, count: purged });
      return { status: 'done' };
    },
  };
}

/** Registers the purge (the composition root: the API and the worker alike; the worker arms and runs it). */
export function registerFeedPurge(
  registry: WorkRegistry,
  deps: { clock: Clock; alert?: FeedPurgeAlert },
): void {
  registry.register(feedPurgeKind({ ...deps, registry: () => registry }));
}
