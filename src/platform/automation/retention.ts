// Run history retention (PADR-051 `05d` 113-118, 170; PADR-084; owner decisions 2026-11-29). Three ages:
//   - per-step history (`platform.workflow_run_step`): 90 days;
//   - a finished run (`platform.workflow_run`, so also the read view `rv_workflow_run_fact`): 13 months, and the
//     action log rows and step rows of that run go with it (the action log is never rewritten, only deleted whole);
//   - a run still `waiting` is never pruned, whatever its age.
// One work kind per tenant, self-arming like the idempotency clean-up: the engine arms it when a run starts or
// finishes (coalesced by its dedupe key), each pass deletes in bounded batches, then arms itself for the next
// due row. Counts only in logs; the deleted rows hold ids, codes and times, never message text.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { BoundLogger } from '../log/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';

export const HISTORY_PRUNE_KIND = 'workflow.history_prune';
export const STEP_RETENTION_DAYS = 90;
export const RUN_RETENTION_MONTHS = 13;
const DAY = 86_400_000;
const BATCH = 500;
const MAX_BATCHES = 10;
/** A tenant whose only runs are still waiting is looked at again after this long. */
const IDLE_RECHECK_MS = 30 * DAY;

/** Asks for a prune pass at `notBefore` (one per tenant; an already-ready one is kept). */
export async function armHistoryPrune(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
  notBefore: Date,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: HISTORY_PRUNE_KIND,
    correlationId,
    dedupeKey: 'prune',
    notBefore,
    // a pass that is running re-arms while the engine arms for a run that just started: the sooner one must win
    keepEarliest: true,
  });
}

/** The first moment a step row, or a finished run, is old enough to delete (null: nothing is waiting to age). */
async function nextDue(tx: TenantTx, now: Date): Promise<Date | null> {
  const r = await sql<{ step_at: Date | null; run_at: Date | null; waiting: boolean }>`
    select (select min(created_at) + make_interval(days => ${STEP_RETENTION_DAYS}) from platform.workflow_run_step) as step_at,
           (select min(updated_at) + make_interval(months => ${RUN_RETENTION_MONTHS})
              from platform.workflow_run where state <> 'waiting') as run_at,
           exists (select 1 from platform.workflow_run where state = 'waiting') as waiting`.execute(tx.db);
  const row = r.rows[0];
  const dues = [row?.step_at, row?.run_at].filter((d): d is Date => d != null).map((d) => new Date(d));
  if (dues.length === 0) return row?.waiting ? new Date(now.getTime() + IDLE_RECHECK_MS) : null;
  // never further out than a step line's own age: lines written meanwhile are due 90 days after they are written
  return new Date(Math.min(...dues.map((d) => d.getTime()), now.getTime() + STEP_RETENTION_DAYS * DAY));
}

export function historyPruneKind(clock: Clock, registry: () => WorkRegistry, log?: BoundLogger): WorkKind {
  return {
    name: HISTORY_PRUNE_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a missed pass only delays the clean-up; the next pass deletes everything that is due',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 300_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      await ctx.inTenant(async (tx) => {
        const now = clock.now();
        let steps = 0;
        let runs = 0;
        let more = false;
        for (let i = 0; i < MAX_BATCHES; i++) {
          const r = await sql<{ n: number }>`
            with gone as (
              delete from platform.workflow_run_step
              where id in (select id from platform.workflow_run_step
                           where created_at < ${now}::timestamptz - make_interval(days => ${STEP_RETENTION_DAYS})
                           limit ${BATCH})
              returning 1)
            select count(*)::int as n from gone`.execute(tx.db);
          const n = r.rows[0]?.n ?? 0;
          steps += n;
          if (n < BATCH) break;
          if (i === MAX_BATCHES - 1) more = true;
        }
        for (let i = 0; i < MAX_BATCHES; i++) {
          // children first in one statement: foreign keys are checked at the end of it
          const r = await sql<{ n: number }>`
            with old as materialized (
              select id from platform.workflow_run
              where state <> 'waiting'
                and updated_at < ${now}::timestamptz - make_interval(months => ${RUN_RETENTION_MONTHS})
              limit ${BATCH}),
            a as (delete from platform.workflow_action_log where run_id in (select id from old)),
            s as (delete from platform.workflow_run_step where run_id in (select id from old)),
            gone as (delete from platform.workflow_run where id in (select id from old) returning 1)
            select count(*)::int as n from gone`.execute(tx.db);
          const n = r.rows[0]?.n ?? 0;
          runs += n;
          if (n < BATCH) break;
          if (i === MAX_BATCHES - 1) more = true;
        }
        if (steps + runs > 0) log?.info('automation.history_pruned', { count: steps + runs });
        const due = more ? now : await nextDue(tx, now);
        if (due)
          await armHistoryPrune(
            tx,
            registry(),
            clock,
            ctx.item.id,
            new Date(Math.max(due.getTime(), now.getTime() + 1000)),
          );
        await ctx.completeIn(tx);
      });
      return { status: 'done' };
    },
  };
}
