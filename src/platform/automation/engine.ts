// Workflow engine (PADR-051, 009, 046, 05e §12.1). A workflow is a trigger (a business event type) and an ordered list
// of steps. The engine starts runs from events, sleeps on anchored waits, re-reads the record before every step and
// performs actions through an injected executor. Run history holds IDs, codes and times only.
//
// Rules built here, each with a test in test/proofs/a4-workflow.test.ts:
// - runs start only from business events; automation-origin events start a run only for a workflow published as
//   chained (`workflows.publish_chained`) and never beyond chain depth MAX_CHAIN_DEPTH;
// - one run per (workflow version, trigger event) and one waiting run per (workflow, record), both unique indexes;
// - the timer re-reads the record: an anchor that moved later puts the run back to sleep, a move earlier or later
//   made while it sleeps is applied by the event consumer in one transaction (work item not_before and run anchor);
// - a step whose deadline has passed is dropped and recorded, never run late;
// - a sync-origin trigger waits out a grace hold (PADR-046) and exits when the record was rebooked meanwhile;
// - the execution key (run, step, anchor value) lets a retried step act once: the action log has it unique and the
//   executor receives it as the idempotency key towards the vendor;
// - a circuit breaker pauses a workflow that acts faster than its limit.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { consumeOnce, type EventBus } from '../events/index.ts';
import { ProblemError } from '../http/problems.ts';
import type { Access } from '../policy/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { ACTION_KINDS, type ActionKind, type AutomationRegistry } from './registry.ts';

export const MAX_CHAIN_DEPTH = 3;
export const WORKFLOW_EVENT_KIND = 'workflow.event';
export const WORKFLOW_TIMER_KIND = 'workflow.timer';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type Guard = 'booking_active' | 'not_rebooked';
export type Step =
  | { id: string; type: 'wait_anchor'; anchor: 'booking.starts_at'; offsetMs: number }
  | { id: string; type: 'action'; action: ActionKind; guards?: Guard[]; params?: Record<string, string> };

export interface WorkflowDefinition {
  /** sync-origin triggers wait this long, then exit if the record was rebooked (PADR-046) */
  syncGraceMs?: number;
  /** event types the actions cause; used by the publish-time cycle check */
  emits?: string[];
  steps: Step[];
}

export interface Breaker {
  /** fixed cap per hour: the limit for a workflow younger than 7 days, and the floor after that */
  fixedCapPerHour: number;
  /** after 7 days: this many times the highest hourly count of the previous 7 days */
  baselineMultiplier: number;
}
export const DEFAULT_BREAKER: Breaker = { fixedCapPerHour: 200, baselineMultiplier: 10 };

export interface ActionRequest {
  /** pass to the vendor as its idempotency key: the same step on the same anchor is the same key */
  key: string;
  action: ActionKind;
  params: Record<string, string>;
  run: { id: string; workflowId: string; entityType: string; entityId: string; chainDepth: number };
  /** the way an action reports its change: origin `automation`, depth one deeper, caused by the trigger event */
  emit(
    tx: TenantTx,
    e: { type: string; entityType: string; entityId: string; entityVersion: number },
  ): Promise<string>;
}
export type ActionExecutor = (tx: TenantTx, req: ActionRequest) => Promise<void>;

export interface EngineDeps {
  clock: Clock;
  registry: WorkRegistry;
  bus: EventBus;
  automation: AutomationRegistry;
  executor: ActionExecutor;
  breaker?: Breaker;
}

interface RunRow {
  id: string;
  workflow_id: string;
  workflow_version: number;
  entity_type: string;
  entity_id: string;
  trigger_event_id: string;
  chain_depth: number;
  state: string;
  step_index: number;
  grace_pending: boolean;
  anchor_value: Date | null;
  deadline: Date | null;
  correlation_id: string;
}
interface WorkflowRow {
  id: string;
  definition: WorkflowDefinition;
  allow_chained: boolean;
  status: 'active' | 'paused';
  version: number;
  created_at: Date;
}
interface EventRow {
  id: string;
  type: string;
  origin: string;
  entity_type: string;
  entity_id: string;
  correlation_id: string;
  chain_depth: number;
}

const ISO = (d: Date) => d.toISOString();

export function validateDefinition(
  d: WorkflowDefinition,
  triggerEvent: string,
  automation: AutomationRegistry,
): void {
  const bad = (field: string, code: string): never => {
    throw new ProblemError('bad_request', { errors: [{ field, code }] });
  };
  if (!automation.triggers().some((t) => t.eventType === triggerEvent)) bad('trigger_event', 'unknown');
  if (!Array.isArray(d.steps) || d.steps.length === 0) bad('steps', 'required');
  const ids = new Set<string>();
  for (const s of d.steps) {
    if (!s.id || ids.has(s.id)) bad('steps.id', 'duplicate');
    ids.add(s.id);
    if (s.type === 'action' && !(ACTION_KINDS as readonly string[]).includes(s.action))
      bad('steps.action', 'unknown');
    if (s.type === 'wait_anchor' && !Number.isFinite(s.offsetMs)) bad('steps.offset_ms', 'invalid');
  }
}

/** True when the chained workflows (existing plus the new one) can start each other in a loop. */
export function hasChainCycle(chained: { name: string; triggerEvent: string; emits: string[] }[]): boolean {
  const next = (w: { emits: string[] }) => chained.filter((x) => w.emits.includes(x.triggerEvent));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (w: { name: string; emits: string[] }): boolean => {
    if (visiting.has(w.name)) return true;
    if (done.has(w.name)) return false;
    visiting.add(w.name);
    for (const n of next(w)) if (visit(n)) return true;
    visiting.delete(w.name);
    done.add(w.name);
    return false;
  };
  return chained.some((w) => visit(w));
}

export async function publishWorkflow(
  tx: TenantTx,
  deps: { clock: Clock; access: Access; automation: AutomationRegistry },
  input: { name: string; triggerEvent: string; definition: WorkflowDefinition; allowChained?: boolean },
): Promise<{ id: string }> {
  validateDefinition(input.definition, input.triggerEvent, deps.automation);
  const chained = input.allowChained === true;
  // a workflow that may start from another workflow's action needs its own permission (PADR-051 layer 1)
  if (chained) await deps.access.require('workflows.publish_chained');
  if (chained) {
    const others = await sql<{ name: string; trigger_event: string; definition: WorkflowDefinition }>`
      select name, trigger_event, definition from platform.workflow
      where allow_chained and status = 'active' and name <> ${input.name}`.execute(tx.db);
    const all = [
      ...others.rows.map((w) => ({
        name: w.name,
        triggerEvent: w.trigger_event,
        emits: w.definition.emits ?? [],
      })),
      { name: input.name, triggerEvent: input.triggerEvent, emits: input.definition.emits ?? [] },
    ];
    if (hasChainCycle(all))
      throw new ProblemError('bad_request', { errors: [{ field: 'emits', code: 'cycle' }] });
  }
  const r = await tx.db
    .insertInto('platform.workflow')
    .values({
      name: input.name,
      trigger_event: input.triggerEvent,
      definition: JSON.stringify(input.definition),
      allow_chained: chained,
      created_at: deps.clock.now(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { id: r.id };
}

export interface Engine {
  eventKind: WorkKind;
  timerKind: WorkKind;
}

export function createWorkflowEngine(deps: EngineDeps): Engine {
  const { clock, registry, bus, automation } = deps;
  const breaker = deps.breaker ?? DEFAULT_BREAKER;

  const bookingOf = async (tx: TenantTx, id: string) => {
    const r = await sql<{
      starts_at: Date;
      status: 'booked' | 'cancelled';
      rebooked_booking_id: string | null;
    }>`select starts_at, status, rebooked_booking_id from platform.booking where id = ${id}`.execute(tx.db);
    const b = r.rows[0];
    if (!b) throw new Error('booking_not_found'); // a missing record is an error, not "nothing to do" (PADR-019)
    return { startsAt: new Date(b.starts_at), status: b.status, rebooked: b.rebooked_booking_id !== null };
  };

  const finish = async (
    tx: TenantTx,
    runId: string,
    state: 'completed' | 'exited' | 'dropped',
    reason: string | null,
  ) => {
    await sql`update platform.workflow_run set state = ${state}, reason = ${reason}, updated_at = ${clock.now()}
              where id = ${runId}`.execute(tx.db);
  };

  const limitFor = async (tx: TenantTx, wf: WorkflowRow, now: Date): Promise<number> => {
    if (now.getTime() - new Date(wf.created_at).getTime() < 7 * DAY) return breaker.fixedCapPerHour;
    const r = await sql<{ top: number | null }>`
      select max(c)::int as top from (
        select count(*) as c from platform.workflow_action_log
        where workflow_id = ${wf.id} and created_at >= ${new Date(now.getTime() - 7 * DAY)}
          and created_at < ${new Date(now.getTime() - HOUR)}
        group by date_trunc('hour', created_at)) h`.execute(tx.db);
    return Math.max(breaker.fixedCapPerHour, breaker.baselineMultiplier * (r.rows[0]?.top ?? 0));
  };

  // ---- event consumer: re-anchor sleeping runs, then start runs -----------------------------------------------------
  async function reanchor(tx: TenantTx, ev: EventRow, now: Date): Promise<void> {
    if (ev.type !== 'booking.rescheduled') return;
    const runs = await sql<RunRow & { definition: WorkflowDefinition }>`
      select r.*, w.definition from platform.workflow_run r
      join platform.workflow w on w.id = r.workflow_id
      where r.state = 'waiting' and r.entity_id = ${ev.entity_id} and r.anchor_value is not null
      for update of r`.execute(tx.db);
    if (runs.rows.length === 0) return;
    const booking = await bookingOf(tx, ev.entity_id);
    for (const run of runs.rows) {
      const step = run.definition.steps[run.step_index];
      if (step?.type !== 'wait_anchor') continue;
      const due = new Date(booking.startsAt.getTime() + step.offsetMs);
      await sql`update platform.workflow_run set anchor_value = ${booking.startsAt}, deadline = ${booking.startsAt},
                updated_at = ${now} where id = ${run.id}`.execute(tx.db);
      await sql`update platform.work_item set not_before = ${due}
                where kind = ${WORKFLOW_TIMER_KIND} and ref_id = ${run.id} and state = 'ready'`.execute(
        tx.db,
      );
    }
  }

  async function startRuns(tx: TenantTx, ev: EventRow, now: Date): Promise<void> {
    const wfs = await sql<WorkflowRow>`
      select id, definition, allow_chained, status, version, created_at from platform.workflow
      where trigger_event = ${ev.type} and status = 'active'`.execute(tx.db);
    const trigger = automation.triggers().find((t) => t.eventType === ev.type);
    for (const wf of wfs.rows) {
      if (ev.origin === 'automation' && (!wf.allow_chained || ev.chain_depth > MAX_CHAIN_DEPTH)) continue;
      const grace = ev.origin === 'sync' && wf.definition.syncGraceMs ? wf.definition.syncGraceMs : 0;
      const ins = await sql<{ id: string }>`
        insert into platform.workflow_run
          (workflow_id, workflow_version, entity_type, entity_id, trigger_event_id, origin, chain_depth,
           grace_pending, deadline, correlation_id, created_at, updated_at)
        values (${wf.id}, ${wf.version}, ${ev.entity_type}, ${ev.entity_id}, ${ev.id}, ${ev.origin}, ${ev.chain_depth},
                ${grace > 0}, ${new Date(now.getTime() + (trigger?.expiry.dropAfterMs ?? DAY) + grace)},
                ${ev.correlation_id}, ${now}, ${now})
        on conflict do nothing
        returning id`.execute(tx.db);
      const runId = ins.rows[0]?.id;
      if (!runId) continue; // same event twice, or this record already has a waiting run of this workflow
      await enqueue(tx, registry, clock, {
        kind: WORKFLOW_TIMER_KIND,
        correlationId: ev.correlation_id,
        refType: 'workflow_run',
        refId: runId,
        notBefore: new Date(now.getTime() + grace),
        dedupeKey: `run:${runId}`,
      });
    }
  }

  const eventKind: WorkKind = {
    name: WORKFLOW_EVENT_KIND,
    pool: 'b',
    priority: 1,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a business event must be seen by the engine, however late' },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 20_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'business_event' || !d.refId) return { status: 'dead', errorCode: 'bad_work_item' };
      const eventId = d.refId;
      return ctx.inTenant(async (tx) => {
        const r = await sql<EventRow>`
          select id, type, origin, entity_type, entity_id, correlation_id, chain_depth
          from platform.business_event where id = ${eventId}`.execute(tx.db);
        const ev = r.rows[0];
        if (!ev) return { status: 'dead' as const, errorCode: 'event_not_found' };
        const now = clock.now();
        await consumeOnce(tx, 'workflow', ev.id, async () => {
          await reanchor(tx, ev, now);
          await startRuns(tx, ev, now);
        });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };

  // ---- timer: one work item per run, re-reads the record at wake-up ---------------------------------------------------
  const timerKind: WorkKind = {
    name: WORKFLOW_TIMER_KIND,
    pool: 'b',
    priority: 1,
    orderingKey: 'none',
    // the handler applies each run's deadline itself, so a late step is recorded as dropped, not silently lost
    expiry: { kind: 'never', reason: 'the handler drops an expired step and records it on the run' },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 20_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'workflow_run' || !d.refId) return { status: 'dead', errorCode: 'bad_work_item' };
      const runId = d.refId;
      return ctx.inTenant(async (tx) => {
        const now = clock.now();
        const rr =
          await sql<RunRow>`select * from platform.workflow_run where id = ${runId} for update`.execute(
            tx.db,
          );
        const run = rr.rows[0];
        if (!run) return { status: 'dead' as const, errorCode: 'run_not_found' };
        const done = async () => {
          await ctx.completeIn(tx);
          return { status: 'done' as const };
        };
        if (run.state !== 'waiting') return done();
        const wr = await sql<WorkflowRow>`
          select id, definition, allow_chained, status, version, created_at
          from platform.workflow where id = ${run.workflow_id}`.execute(tx.db);
        const wf = wr.rows[0];
        if (!wf) return { status: 'dead' as const, errorCode: 'workflow_not_found' };
        if (wf.status === 'paused') {
          await finish(tx, run.id, 'exited', 'workflow_paused');
          return done();
        }
        const steps = wf.definition.steps;
        let anchor = run.anchor_value ? new Date(run.anchor_value) : null;

        if (run.grace_pending) {
          // PADR-046: the external system's cancel was held; a rebooking in the meantime means nobody cancelled
          if ((await bookingOf(tx, run.entity_id)).rebooked) {
            await finish(tx, run.id, 'exited', 'rebooked');
            return done();
          }
          await sql`update platform.workflow_run set grace_pending = false where id = ${run.id}`.execute(
            tx.db,
          );
        }

        for (let i = run.step_index; i < steps.length; i++) {
          const step = steps[i] as Step;
          if (step.type === 'wait_anchor') {
            const b = await bookingOf(tx, run.entity_id);
            anchor = b.startsAt;
            const due = new Date(anchor.getTime() + step.offsetMs);
            await sql`update platform.workflow_run set step_index = ${i}, anchor_value = ${anchor},
                      deadline = ${anchor}, updated_at = ${now} where id = ${run.id}`.execute(tx.db);
            if (now < due) return { status: 'reschedule' as const, notBefore: due };
            continue;
          }
          const deadline = (
            await sql<{ deadline: Date | null }>`
            select deadline from platform.workflow_run where id = ${run.id}`.execute(tx.db)
          ).rows[0]?.deadline;
          if (deadline && now >= new Date(deadline)) {
            await finish(tx, run.id, 'dropped', 'expired');
            return done();
          }
          const b = await bookingOf(tx, run.entity_id);
          for (const g of step.guards ?? []) {
            const ok = g === 'booking_active' ? b.status === 'booked' : !b.rebooked;
            if (!ok) {
              await finish(tx, run.id, 'exited', g === 'not_rebooked' ? 'rebooked' : 'guard_failed');
              return done();
            }
          }
          const key = `${run.id}|${step.id}|${anchor ? ISO(anchor) : '-'}`;
          const seen =
            await sql`select 1 from platform.workflow_action_log where execution_key = ${key}`.execute(tx.db);
          if (seen.rows.length === 0) {
            const used = await sql<{ n: number }>`
              select count(*)::int as n from platform.workflow_action_log
              where workflow_id = ${wf.id} and created_at > ${new Date(now.getTime() - HOUR)}`.execute(tx.db);
            if ((used.rows[0]?.n ?? 0) >= (await limitFor(tx, wf, now))) {
              await sql`update platform.workflow set status = 'paused', pause_reason = 'circuit_breaker'
                        where id = ${wf.id}`.execute(tx.db);
              await finish(tx, run.id, 'exited', 'circuit_breaker');
              return done();
            }
            await deps.executor(tx, {
              key,
              action: step.action,
              params: step.params ?? {},
              run: {
                id: run.id,
                workflowId: wf.id,
                entityType: run.entity_type,
                entityId: run.entity_id,
                chainDepth: run.chain_depth,
              },
              emit: (etx, e) =>
                bus.emit(etx, {
                  type: e.type,
                  origin: 'automation',
                  entityType: e.entityType,
                  entityId: e.entityId,
                  entityVersion: e.entityVersion,
                  correlationId: run.correlation_id,
                  causationId: run.trigger_event_id,
                  chainDepth: run.chain_depth + 1,
                }),
            });
            await sql`insert into platform.workflow_action_log
                      (workflow_id, run_id, step_id, action, execution_key, created_at)
                      values (${wf.id}, ${run.id}, ${step.id}, ${step.action}, ${key}, ${now})`.execute(
              tx.db,
            );
          }
        }
        await finish(tx, run.id, 'completed', null);
        return done();
      });
    },
  };

  registry.register(eventKind);
  registry.register(timerKind);
  const types = new Set(automation.triggers().map((t) => t.eventType));
  types.add('booking.rescheduled'); // sleeping runs follow a moved anchor even when no workflow starts on it
  bus.subscribe({ consumer: 'workflow', eventTypes: [...types], kind: WORKFLOW_EVENT_KIND });
  return { eventKind, timerKind };
}
