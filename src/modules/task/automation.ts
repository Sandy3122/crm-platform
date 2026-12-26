// The Task module's part of the automation catalogue (M1-12; PADR-051, 05d:103-104; TASKS-S17 430).
//  * The `create_task` action: its declaration (so a workflow may name it at publish) and its implementation
//    (`registerActionImpl`), registered by the composition root in the API and the worker alike. The task gets the
//    step's execution key, so a retried step makes ONE task; origin `automation`; the type is a short code from the
//    step's params (free text is refused at publish); `due_in_hours` sets the due time.
//  * Two guards a step may name: `contact_not_held` (no open retention hold on the step's Contact) and
//    `contact_marketing_allowed` (an effective marketing opt-in on at least one channel). Both fail closed for an
//    unknown, merged or erased Contact and for a record type they do not know.
import type { ActionRequest, EngineNotify } from '../../platform/automation/engine.ts';
import type { ActionResult, AutomationRegistry } from '../../platform/automation/registry.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { addWorkingDays, getLocationLocale } from '../../platform/locale/index.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { canSendMarketing } from '../contact/index.ts';
import { ADMIN_ALERT_TASK_TYPE, createTask, type TaskCtx, TYPE_CODE } from './commands.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MAX_DUE_HOURS = 24 * 366;
const CHANNELS = ['whatsapp', 'sms', 'email', 'voice'] as const;

export interface TaskAutomationDeps {
  clock: Clock;
  registry: WorkRegistry;
}

/** The step's subject, from the run's record: a Contact, an Inquiry (and its Contact) or a visit. */
async function subjectOf(
  tx: TenantTx,
  run: ActionRequest['run'],
): Promise<{ contactId?: string; inquiryId?: string; bookingId?: string; locationId?: string }> {
  if (run.entityType === 'contact') return { contactId: run.entityId };
  if (run.entityType === 'inquiry') return { inquiryId: run.entityId };
  if (run.entityType === 'booking') {
    const b = await tx.db
      .selectFrom('platform.booking')
      .select(['id', 'location_id'])
      .where('id', '=', run.entityId)
      .executeTakeFirst();
    // a missing record is an error, not "nothing to do" (PADR-019)
    if (!b) throw new Error('booking_not_found');
    return { bookingId: b.id, locationId: b.location_id };
  }
  throw new Error('create_task_unsupported_record');
}

/** The Location whose calendar a due date in working days counts on: the visit's, the Contact's or the Inquiry's. */
async function calendarLocationOf(tx: TenantTx, run: ActionRequest['run']): Promise<string | null> {
  const table =
    run.entityType === 'booking'
      ? ('platform.booking' as const)
      : run.entityType === 'contact'
        ? ('contact.contact' as const)
        : run.entityType === 'inquiry'
          ? ('inquiry.inquiry' as const)
          : run.entityType === 'task'
            ? ('task.task' as const)
            : null;
  if (!table) return null; // a record type with no Location of its own
  const row = await tx.db
    .selectFrom(table)
    .select('location_id')
    .where('id', '=', run.entityId)
    .executeTakeFirst();
  // a missing record is an error, never "no calendar" (PADR-019); only an existing record with no Location is null
  if (!row) throw new Error(`${run.entityType}_not_found`);
  return row.location_id ?? null;
}

/** Whole number of days for a due date counted in working days (a year at most). */
const MAX_WORKING_DAYS = 366;

/** Checks a `create_task` step's params at publish (the run-time reads below stay as the second line). */
export function checkCreateTaskParams(p: Readonly<Record<string, string>>): string | null {
  if (p.type_code !== undefined && !TYPE_CODE.test(p.type_code)) return 'type_code_invalid';
  if (p.due_in_hours !== undefined && p.due_in_working_days !== undefined) return 'due_in_conflict';
  if (p.due_in_hours !== undefined) {
    const h = Number(p.due_in_hours);
    if (!Number.isInteger(h) || h < 0 || h > MAX_DUE_HOURS) return 'due_in_hours_invalid';
  }
  if (p.due_in_working_days !== undefined) {
    const d = Number(p.due_in_working_days);
    if (!Number.isInteger(d) || d < 0 || d > MAX_WORKING_DAYS) return 'due_in_working_days_invalid';
  }
  return null;
}

/** The `create_task` implementation the engine calls (through the registry) inside the run's transaction. */
export function createTaskAction(deps: TaskAutomationDeps) {
  return async (tx: TenantTx, req: ActionRequest): Promise<ActionResult> => {
    const typeCode = req.params.type_code ?? 'follow_up';
    if (!TYPE_CODE.test(typeCode)) throw new Error('create_task_bad_type_code');
    let dueAt: Date | undefined;
    if (req.params.due_in_hours !== undefined) {
      const h = Number(req.params.due_in_hours);
      if (!Number.isInteger(h) || h < 0 || h > MAX_DUE_HOURS) throw new Error('create_task_bad_due_in_hours');
      dueAt = new Date(deps.clock.now().getTime() + h * HOUR);
    }
    if (req.params.due_in_working_days !== undefined) {
      const days = Number(req.params.due_in_working_days);
      if (!Number.isInteger(days) || days < 0 || days > MAX_WORKING_DAYS)
        throw new Error('create_task_bad_due_in_working_days');
      // the Location's own calendar (hours, holidays, zone); without one there is no safe date, so the step stops
      const locationId = await calendarLocationOf(tx, req.run);
      const locale = locationId ? await getLocationLocale(tx.db, locationId) : null;
      if (!locale) return { stopped: 'no_location_calendar' };
      const due = addWorkingDays(
        deps.clock.now(),
        days,
        locale.settings.businessHours,
        locale.settings.holidays,
        locale.settings.timeZone,
      );
      if (!due) return { stopped: 'no_working_day' };
      dueAt = due;
    }
    const c: TaskCtx = {
      tx,
      clock: deps.clock,
      registry: deps.registry,
      actor: { actorType: 'automation', actorId: req.run.workflowId, correlationId: req.run.correlationId },
      origin: 'automation',
    };
    const subject = await subjectOf(tx, req.run);
    await createTask(c, {
      typeCode,
      ...subject,
      ...(dueAt ? { dueAt } : {}),
      executionKey: req.key,
      workflowRunId: req.run.id,
    });
  };
}

/** The `notify_staff` implementation: one `admin_alert` Task per step (the execution key makes a retry make one). */
export function notifyStaffAction(deps: TaskAutomationDeps) {
  return async (tx: TenantTx, req: ActionRequest): Promise<ActionResult> => {
    const notice = req.params.notice;
    if (!notice || !TYPE_CODE.test(notice)) throw new Error('notify_staff_bad_notice');
    const c: TaskCtx = {
      tx,
      clock: deps.clock,
      registry: deps.registry,
      actor: { actorType: 'automation', actorId: req.run.workflowId, correlationId: req.run.correlationId },
      origin: 'automation',
    };
    const subject = await subjectOf(tx, req.run);
    await createTask(c, {
      typeCode: ADMIN_ALERT_TASK_TYPE,
      title: notice,
      ...subject,
      executionKey: req.key,
      workflowRunId: req.run.id,
    });
  };
}

/**
 * The engine's notices to people, as `admin_alert` Tasks (M6-07; it closes the open halves of M6-08 and M6-09, where
 * a breaker trip, a breaker warning and the allowance warnings were an audit row and a log line that nobody sees).
 * The platform engine cannot import this module (`.dependency-cruiser.cjs`), so the composition root injects this as
 * `EngineDeps.notify`.
 *
 * The Task carries the notice's fixed code as its title and nothing else: no name, no number, no message text. The
 * notice's own key makes a repeat harmless, exactly as every other automation Task does.
 */
export function engineNoticeTasks(deps: TaskAutomationDeps): EngineNotify {
  return async (tx, notice) => {
    const c: TaskCtx = {
      tx,
      clock: deps.clock,
      registry: deps.registry,
      actor: {
        actorType: 'automation',
        actorId: notice.workflowId,
        correlationId: notice.correlationId,
      },
      origin: 'automation',
    };
    await createTask(c, {
      typeCode: ADMIN_ALERT_TASK_TYPE,
      // the fixed notice code and nothing else: no name, no number, no message text (PADR-053)
      title: notice.code,
      // a platform-wide notice, not a Location's: the tenant's administrators own it
      locationId: null,
      executionKey: notice.key,
      // which run raised it, so an administrator can reach the workflow from the Task
      workflowRunId: notice.runId,
      // M16-08d B6: and the automation itself (GET /v1/tasks/{id}/automation)
      workflowId: notice.workflowId,
    });
  };
}

/** A platform notice to the tenant's administrators that no workflow raised (M11-04: the daily 100% usage notice). */
export interface AdminAlert {
  /** a fixed code; it becomes the Task's title and nothing else */
  code: string;
  /** the notice's own idempotency key: the same key twice is the same Task */
  key: string;
  /** a new one when the caller has none */
  correlationId?: string;
  /** codes and numbers the caller keeps for its own record; the Task stores none of it */
  data?: Record<string, number | string>;
  /** M16-08d B6: the automation the alert is about, when there is one (the Task links it; an id, never a name) */
  workflowId?: string;
}
export type AdminAlertSink = (tx: TenantTx, alert: AdminAlert) => Promise<void>;

/**
 * The platform's own admin-alert Tasks (M11-04): the same `admin_alert` Task as `engineNoticeTasks`, raised by the
 * system rather than by a workflow run, so it links to no run. The platform cannot import this module, so the
 * composition root injects it. The title is the fixed code: no name, no number, no message text (PADR-053).
 */
export function adminAlertTasks(deps: TaskAutomationDeps): AdminAlertSink {
  return async (tx, alert) => {
    const c: TaskCtx = {
      tx,
      clock: deps.clock,
      registry: deps.registry,
      actor: { actorType: 'system', actorId: null, correlationId: alert.correlationId ?? uuidv7() },
      origin: 'system',
    };
    await createTask(c, {
      typeCode: ADMIN_ALERT_TASK_TYPE,
      title: alert.code,
      locationId: null,
      executionKey: alert.key,
      ...(alert.workflowId !== undefined ? { workflowId: alert.workflowId } : {}),
    });
  };
}

/** The Contacts a guard checks for the run's record; undefined when the record type is not known (fail closed). */
async function contactsOf(tx: TenantTx, entity: { type: string; id: string }): Promise<string[] | undefined> {
  if (!isUuid(entity.id)) return undefined;
  if (entity.type === 'contact') return [entity.id];
  if (entity.type === 'inquiry') {
    const r = await tx.db
      .selectFrom('inquiry.inquiry')
      .select('contact_id')
      .where('id', '=', entity.id)
      .executeTakeFirst();
    return r ? [r.contact_id] : undefined;
  }
  if (entity.type === 'booking') {
    const r = await tx.db
      .selectFrom('platform.booking_attendee')
      .select('contact_id')
      .where('booking_id', '=', entity.id)
      .execute();
    return [...new Set(r.map((x) => x.contact_id))];
  }
  if (entity.type === 'task') {
    const r = await tx.db
      .selectFrom('task.task')
      .select('contact_id')
      .where('id', '=', entity.id)
      .executeTakeFirst();
    // a missing Task fails closed; a Task about no Contact has no one to check (a staff to-do, not a patient's)
    if (!r) return undefined;
    return r.contact_id ? [r.contact_id] : [];
  }
  return undefined;
}

/** Every one of these Contacts exists and is active (merged, erased and unknown fail closed). */
async function allActive(tx: TenantTx, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return true;
  const r = await sql<{ n: number }>`
    select count(*)::int as n from contact.contact where id = any(${ids}::uuid[]) and status = 'active'`.execute(
    tx.db,
  );
  return (r.rows[0]?.n ?? 0) === ids.length;
}

/** The guards `contact_not_held` and `contact_marketing_allowed` (TASKS-S17 430). */
export function registerTaskGuards(automation: AutomationRegistry): AutomationRegistry {
  automation.registerGuard({
    name: 'contact_not_held',
    module: 'tasks',
    async check(tx, entity) {
      const ids = await contactsOf(tx, entity);
      if (!ids || !(await allActive(tx, ids))) return false;
      return (await heldAmong(tx, 'contact', ids)).size === 0;
    },
  });
  // OWNER-CONFIRM (M1-12 point 4): passes when at least one channel has an effective marketing opt-in for each
  // Contact of the record (and no hold); customer-facing sends get their per-channel check with messaging (M4).
  automation.registerGuard({
    name: 'contact_marketing_allowed',
    module: 'tasks',
    async check(tx, entity) {
      const ids = await contactsOf(tx, entity);
      if (!ids || ids.length === 0 || !(await allActive(tx, ids))) return false;
      for (const id of ids) {
        let any = false;
        for (const ch of CHANNELS) {
          if ((await canSendMarketing(tx, id, ch)).allowed) {
            any = true;
            break;
          }
        }
        if (!any) return false;
      }
      return true;
    },
  });
  return automation;
}

/**
 * The Task module's automation: the `create_task` action (declaration and implementation) and the guards
 * `contact_not_held` and `contact_marketing_allowed`. The API needs the declarations to publish a workflow naming
 * them; the worker needs the implementation and the guards to run it. Both call this once, next to
 * `registerContactGuards`.
 */
export function registerTaskAutomation(
  automation: AutomationRegistry,
  deps: TaskAutomationDeps,
): AutomationRegistry {
  automation.registerAction({
    name: 'create_task',
    module: 'tasks',
    kind: 'create_task',
    guards: ['record_state'],
    expiry: { dropAfterMs: DAY },
    idempotencyKey: 'run_step_anchor',
    // a Task is an internal effect, idempotent on the execution key in the Task module's own transaction (PADR-082 pt 5)
    pool: 'b',
    writesVia: 'tasks',
    // the route that makes a Task by hand needs this (routes.ts); a publisher must hold it too, tenant-wide
    permissions: ['tasks.manage'],
    // A4 (e): a Task write records a change-feed entry, never a business event, so a created Task starts no run.
    emits: [],
    noEmitReason: 'a Task write records a change-feed entry only; no business event is published',
    // the records `subjectOf` can make a Task about; a Task trigger is refused at publish, not dead-lettered per run
    entityTypes: ['booking', 'contact', 'inquiry'],
    checkParams: checkCreateTaskParams,
  });
  automation.registerActionImpl('create_task', createTaskAction(deps));
  // notify_staff (M6-10): the in-product notice is a Task of the existing `admin_alert` type, the pattern the template
  // health alert already uses; no notice store exists or is invented. The title is the step's own `notice` code.
  automation.registerAction({
    name: 'notify_staff',
    module: 'tasks',
    kind: 'notify_staff',
    guards: ['record_state'],
    expiry: { dropAfterMs: DAY },
    idempotencyKey: 'run_step_anchor',
    pool: 'b',
    writesVia: 'tasks',
    permissions: ['tasks.manage'],
    emits: [],
    noEmitReason: 'an admin-alert Task records a change-feed entry only; no business event is published',
    entityTypes: ['booking', 'contact', 'inquiry'],
    checkParams: (p) => (p.notice !== undefined && TYPE_CODE.test(p.notice) ? null : 'notice_required'),
  });
  automation.registerActionImpl('notify_staff', notifyStaffAction(deps));
  // the guards a create_task step names; registered here so one call gives a process the whole task catalogue
  registerTaskGuards(automation);
  registerTaskOverdueGuard(automation, deps.clock);
  return automation;
}

/**
 * `task_still_overdue` (M6-04f), the guard of the `task_overdue` trigger: the run's Task is still open and its due time
 * has still passed, by the platform clock. The trigger STARTS on a late event (a newer event for the Task, such as a
 * completion and a reopen, must not silently drop the escalation), so this re-read is what stops a run for a Task that
 * was completed, cancelled or given a later due time after it was raised - before every step, not only the first.
 * Another record type, or a missing Task, fails closed.
 */
export function registerTaskOverdueGuard(automation: AutomationRegistry, clock: Clock): AutomationRegistry {
  return automation.registerGuard({
    name: 'task_still_overdue',
    module: 'tasks',
    failCode: 'task_not_overdue',
    async check(tx, entity) {
      if (entity.type !== 'task') return false;
      const r = await tx.db
        .selectFrom('task.task')
        .select(['state', 'due_at'])
        .where('id', '=', entity.id)
        .executeTakeFirst();
      if (r?.state !== 'open' || r.due_at === null) return false;
      return new Date(r.due_at).getTime() <= clock.now().getTime();
    },
  });
}
