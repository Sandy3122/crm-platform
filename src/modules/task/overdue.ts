// The `task.overdue` trigger event (M6-04f; PADR-051 `05d` 81-83, PADR-005, 049). Nothing WRITES a Task when its due
// time passes, so no command can publish the event: a sweep work kind looks for open Tasks whose due time has passed
// and publishes one `task.overdue` per Task per due time, in its own transaction, with ids and a version only (never a
// title or a note, PADR-053).
//
// Once per Task per due time, without a new table: the event's own key is `md5(task id, due time)` as a uuid, written
// to `platform.processed_event` (consumer `task.overdue`) by `consumeOnce` in the same transaction as the event. Two
// sweeps, a retried sweep or two workers at once raise ONE event (the primary key decides); a Task whose due time is
// moved later is a new due time and is raised again when that one passes. A completed or cancelled Task is never
// overdue (only `open` ones are read). Because the due time is marked raised here, the trigger STARTS on a late event
// (a skipped escalation would never come back) and its guard `task_still_overdue` re-reads the Task before every step:
// completed, cancelled or due later since the raise, the run stops there.
//
// Not purged yet: the `task.overdue` rows in `processed_event` are never needed after the 7-day lookback, but the
// application role holds only SELECT and INSERT on that table (000001), so a purge needs a grant in a migration.
//
// An imported, restored or migrated Task that was already overdue when it was written raises nothing: those origins
// never start business events (PADR-016 Stage 08), and a back catalogue of old Tasks must not fire a workflow per row.
// A Task made by a workflow step raises the event as `automation` one level deeper than its run, so only a workflow
// published as chained reacts to it and the engine's depth limit still holds (A4 (e)).
import { NON_EVENT_ORIGINS } from '../../platform/automation/registry.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { consumeOnce, type EventBus } from '../../platform/events/index.ts';
import { uuidv7 } from '../../platform/ids.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';

export const TASK_OVERDUE_SWEEP_KIND = 'task.overdue_sweep';
/** the dedupe key of the one waiting sweep per tenant */
const SWEEP_KEY = 'task.overdue_sweep';
/** the `processed_event` consumer that holds "this Task's due time was already raised" */
export const TASK_OVERDUE_CONSUMER = 'task.overdue';
/** how often the sweep looks: a Task is reported overdue at most this long after its due time */
export const TASK_OVERDUE_EVERY_MS = 5 * 60_000;
/**
 * How far back a passed due time is still raised. Longer than any outage the worker should survive; a Task overdue for
 * longer than this when the sweep first sees it is old news, and the trigger's own window (a fortnight) is the cap.
 */
export const TASK_OVERDUE_LOOKBACK_MS = 7 * 86_400_000;
export const TASK_OVERDUE_BATCH = 500;
/** a full batch: the next one runs almost at once */
const NEXT_BATCH_MS = 1_000;

export interface TaskKindDeps {
  clock: Clock;
  bus: EventBus;
  /** tests use a small batch; production uses TASK_OVERDUE_BATCH */
  batchSize?: number;
}

interface Due {
  id: string;
  version: number;
  origin: string;
  run_depth: number | null;
  key: string;
}

/** The event key of a Task (`t`) and its due time: computed in SQL, once, so a read and a write never disagree on it. */
const DUE_KEY = sql<string>`md5('task.overdue:' || t.id::text || ':' || (extract(epoch from t.due_at) * 1000)::bigint::text)::uuid::text`;

/**
 * Marks the due times of these Tasks that have passed as already raised, without an event (M12-03: a restore writes a Task
 * with the origin it had, so the origin rule above cannot see it). In the transaction that loads them. A Task that falls
 * due after the load is not marked: the sweep raises it as usual once the clinic is open again.
 */
export async function markOverdueRaised(tx: TenantTx, ids: readonly string[], now: Date): Promise<void> {
  if (ids.length === 0) return;
  const r = await sql<{ key: string }>`
    select ${DUE_KEY} as key from task.task t
     where t.id = any(${[...ids]}::uuid[]) and t.state = 'open' and t.due_at <= ${now}
       and t.due_at > ${new Date(now.getTime() - TASK_OVERDUE_LOOKBACK_MS)}`.execute(tx.db);
  for (const { key } of r.rows) await consumeOnce(tx, TASK_OVERDUE_CONSUMER, key, async () => {});
}

/**
 * Which of these Tasks are overdue with an alert that was held back here: marked as raised, but no event was made since
 * the due time. Read from the database, so a load that is run again names the same Tasks.
 */
export async function overdueHeldBack(tx: TenantTx, ids: readonly string[], now: Date): Promise<string[]> {
  if (ids.length === 0) return [];
  const r = await sql<{ id: string }>`
    select t.id from task.task t
     where t.id = any(${[...ids]}::uuid[]) and t.state = 'open' and t.due_at <= ${now}
       and exists (select 1 from platform.processed_event p
                    where p.consumer = ${TASK_OVERDUE_CONSUMER} and p.event_id = (${DUE_KEY})::uuid)
       and not exists (select 1 from platform.business_event e
                        where e.type = 'task.overdue' and e.entity_type = 'task' and e.entity_id = t.id
                          and e.created_at >= t.due_at)
     order by t.due_at, t.id`.execute(tx.db);
  return r.rows.map((x) => x.id);
}

/**
 * One pass: raise `task.overdue` for up to `batch` open Tasks whose due time has passed and was not raised yet. In the
 * caller's tenant transaction. Answers how many were raised.
 */
export async function raiseOverdueTasks(
  tx: TenantTx,
  deps: { clock: Clock; bus: EventBus },
  batch: number,
): Promise<number> {
  const now = deps.clock.now();
  const since = new Date(now.getTime() - TASK_OVERDUE_LOOKBACK_MS);
  const r = await sql<Due>`
    select t.id, t.version, t.origin, r.chain_depth as run_depth, d.key
      from task.task t
      cross join lateral (
        select ${DUE_KEY} as key) d
      left join platform.workflow_run r on r.id = t.workflow_run_id
     where t.state = 'open'
       and t.due_at is not null
       and t.due_at <= ${now}
       and t.due_at > ${since}
       and (t.origin <> all(${[...NON_EVENT_ORIGINS]}::text[]) or t.due_at > t.created_at)
       and not exists (select 1 from platform.processed_event p
                        where p.consumer = ${TASK_OVERDUE_CONSUMER} and p.event_id = d.key::uuid)
     order by t.due_at, t.id
     limit ${batch}`.execute(tx.db);
  let raised = 0;
  for (const t of r.rows) {
    const automation = t.origin === 'automation';
    const done = await consumeOnce(tx, TASK_OVERDUE_CONSUMER, t.key, async () => {
      await deps.bus.emit(tx, {
        type: 'task.overdue',
        origin: automation ? 'automation' : 'system',
        entityType: 'task',
        entityId: t.id,
        entityVersion: t.version,
        // each Task's run is its own story: a fresh correlation id, not the sweep's
        correlationId: uuidv7(deps.clock.now().getTime()),
        chainDepth: automation ? (t.run_depth ?? 0) + 1 : 0,
      });
    });
    if (done) raised++;
  }
  return raised;
}

/** Arm the next sweep in the caller's transaction (one waiting sweep per tenant; an earlier due time wins). */
async function armNext(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  inMs: number,
  correlationId: string,
) {
  await enqueue(tx, registry, clock, {
    kind: TASK_OVERDUE_SWEEP_KIND,
    correlationId,
    dedupeKey: SWEEP_KEY,
    keepEarliest: true,
    notBefore: new Date(clock.now().getTime() + inMs),
  });
}

/**
 * The sweep (origin system). Runs every few minutes; it enqueues its own next run in the same transaction as the
 * events it raised and its completion, so the chain cannot break on a crash between the two. If it ever goes dead, the
 * worker's hourly `ensureTaskOverdueSweep` starts it again.
 */
export function taskOverdueSweepKind(deps: TaskKindDeps & { registry: WorkRegistry }): WorkKind {
  return {
    name: TASK_OVERDUE_SWEEP_KIND,
    pool: 'b',
    priority: 2,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a late sweep is still correct: it raises what is overdue now, once each',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      return ctx.inTenant(async (tx) => {
        const batch = deps.batchSize ?? TASK_OVERDUE_BATCH;
        const raised = await raiseOverdueTasks(tx, deps, batch);
        await armNext(
          tx,
          deps.registry,
          deps.clock,
          raised >= batch ? NEXT_BATCH_MS : TASK_OVERDUE_EVERY_MS,
          d.correlationId,
        );
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}

/** The Task module's work kinds; the API (to enqueue) and the worker (to run) both register them. */
export function registerTaskKinds(registry: WorkRegistry, deps: TaskKindDeps): void {
  registry.register(taskOverdueSweepKind({ ...deps, registry }));
}

/**
 * Make sure the tenant's overdue sweep is armed: enqueue one due now unless one is already waiting (the dedupe key)
 * or running (it arms its own successor). Safe to call again and again; the worker calls it every hour per tenant.
 */
export async function ensureTaskOverdueSweep(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const live = await sql`select 1 from platform.work_item
                          where kind = ${TASK_OVERDUE_SWEEP_KIND} and state in ('ready', 'claimed') limit 1`.execute(
    tx.db,
  );
  if (live.rows.length > 0) return false;
  await armNext(tx, registry, clock, 0, correlationId);
  return true;
}
