// Task commands (M1-12; PADR-014, 051; CR-020). A Task is a piece of work for staff: an assignee, a due time, an
// optional subject (a Contact, one of its Inquiries, a visit) and a state (open, done, cancelled). Each command runs
// inside the caller's tenant transaction and writes, in that same transaction, the record, a change-feed entry (ids
// and versions only) and an audit row (ids and codes only). The title and the completion note are free text: they never
// go to the feed, the audit data, an error, a log or the idempotency store, and an erasure deletes them.
//
// Rules (tested in test/task.test.ts):
//  * A task may stand alone. A Contact is locked FOR SHARE (merged 409, erased 410 during the lag, then 404); an
//    Inquiry must belong to the task's Contact (422 task_subject_mismatch) and brings its Contact when none is given.
//    The task's Location (its permission scope) defaults to the Contact's; null means tenant-wide.
//  * An execution key (an automation step, a deadline) makes the create idempotent: the same key, also from
//    concurrent calls, gives the one existing task (a unique index decides).
//  * open -> done (done_at, done_by, completion note) -> open again (reopen clears them); open -> cancelled -> open.
//  * Merging two Contacts moves the loser's tasks to the survivor; erasing a Contact clears its tasks' title and
//    completion note and keeps type, state and dates (`taskMergeMover`, `taskErasureHook`, composition root).
import { audit } from '../../platform/audit/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { FeedOrigin, TaskState } from '../../platform/db/schema.ts';
import { isEventOrigin } from '../../platform/events/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { type ContactCtx, type ErasureHook, lockContactShared, type MergeMover } from '../contact/index.ts';

/** Same shape as the Contact module's context, so one transaction context serves both modules' commands. */
export type TaskCtx = ContactCtx;

export interface TaskRecord {
  id: string;
  locationId: string | null;
  contactId: string | null;
  inquiryId: string | null;
  assigneeMembershipId: string | null;
  dueAt: Date | null;
  state: TaskState;
  typeCode: string;
  title: string | null;
  completionNote: string | null;
  origin: FeedOrigin;
  workflowRunId: string | null;
  executionKey: string | null;
  bookingId: string | null;
  doneAt: Date | null;
  doneBy: string | null;
  cancelledAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export class StaleTaskVersion extends Error {
  readonly current: number;
  constructor(current: number) {
    super('stale_version');
    this.current = current;
  }
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

export const TYPE_CODE = /^[a-z][a-z0-9_.:-]{0,63}$/;
export const TITLE_MAX = 200;
export const NOTE_MAX = 500;
const KEY_MAX = 200;

interface Row {
  id: string;
  location_id: string | null;
  contact_id: string | null;
  inquiry_id: string | null;
  assignee_membership_id: string | null;
  due_at: Date | null;
  state: TaskState;
  type_code: string;
  title: string | null;
  completion_note: string | null;
  origin: FeedOrigin;
  workflow_run_id: string | null;
  execution_key: string | null;
  booking_id: string | null;
  done_at: Date | null;
  done_by: string | null;
  cancelled_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const date = (d: Date | null): Date | null => (d ? new Date(d) : null);

const toRecord = (r: Row): TaskRecord => ({
  id: r.id,
  locationId: r.location_id,
  contactId: r.contact_id,
  inquiryId: r.inquiry_id,
  assigneeMembershipId: r.assignee_membership_id,
  dueAt: date(r.due_at),
  state: r.state,
  typeCode: r.type_code,
  title: r.title,
  completionNote: r.completion_note,
  origin: r.origin,
  workflowRunId: r.workflow_run_id,
  executionKey: r.execution_key,
  bookingId: r.booking_id,
  doneAt: date(r.done_at),
  doneBy: r.done_by,
  cancelledAt: date(r.cancelled_at),
  version: r.version,
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

async function log(
  c: TaskCtx,
  action: string,
  id: string,
  version: number,
  op: 'created' | 'updated',
  data: Record<string, string | number> = {},
): Promise<void> {
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'task',
    entityId: id,
    entityVersion: version,
    op,
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, { ...c.actor, action, entityType: 'task', entityId: id, data: { version, ...data } });
}

/**
 * The business event a workflow trigger starts from (M6-04; PADR-051 `05d` 81-83), in the command's own transaction:
 * the task's id and version only, never its title or note. Only a caller that passes a bus publishes (the staff
 * routes); a Task an automation step or an engine notice makes passes none, so no workflow chain starts from it
 * (`emits: []` on `create_task` and `notify_staff`, A4 (e)). An import, restore, migration or parameter_change
 * publishes nothing.
 */
async function publish(c: TaskCtx, type: string, id: string, version: number): Promise<void> {
  if (!c.events || !isEventOrigin(c.origin)) return;
  await c.events.bus.emit(c.tx, {
    type,
    origin: c.origin,
    entityType: 'task',
    entityId: id,
    entityVersion: version,
    correlationId: c.actor.correlationId,
    chainDepth: c.events.chainDepth ?? 0,
  });
}

/** Another tenant's id, an unknown id and a malformed id are the same: undefined (RLS hides the other tenant's row). */
/**
 * The automation a Task is about (M16-08d B6): its own link (written once, migration 000097), else the automation of the run
 * that made it (Tasks made before 000097). Undefined: none. An id only; the caller checks the right to see automations.
 */
export async function taskWorkflowOf(tx: TenantTx, id: string): Promise<string | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('task.task as t')
    .leftJoin('platform.workflow_run as r', 'r.id', 't.workflow_run_id')
    .select(['t.workflow_id as own', 'r.workflow_id as byRun'])
    .where('t.id', '=', id)
    .executeTakeFirst();
  return r?.own ?? r?.byRun ?? undefined;
}

export async function getTask(tx: TenantTx, id: string): Promise<TaskRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db.selectFrom('task.task').selectAll().where('id', '=', id).executeTakeFirst();
  return r ? toRecord(r as Row) : undefined;
}

function checkTitle(title: string | null | undefined, field = 'title', max = TITLE_MAX): string | null {
  if (title === undefined || title === null) return null;
  if (typeof title !== 'string') return bad(field, 'invalid');
  const t = title.trim();
  if (t.length > max) bad(field, 'too_long');
  return t.length === 0 ? null : t;
}

function checkDate(d: Date | null | undefined, field: string): Date | null {
  if (d === undefined || d === null) return null;
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return bad(field, 'invalid');
  return d;
}

async function assertLocation(c: TaskCtx, locationId: string): Promise<void> {
  const ok = isUuid(locationId)
    ? await c.tx.db
        .selectFrom('platform.location')
        .select('id')
        .where('id', '=', locationId)
        .executeTakeFirst()
    : undefined;
  // another tenant's Location and an unknown one are refused the same way
  if (!ok) bad('location_id', 'unknown');
}

async function assertMembership(c: TaskCtx, membershipId: string | null | undefined): Promise<void> {
  if (membershipId === null || membershipId === undefined) return;
  const ok = isUuid(membershipId)
    ? await c.tx.db
        .selectFrom('iam.membership')
        .select('id')
        .where('id', '=', membershipId)
        .where('status', '=', 'active')
        // only staff own work: a platform operator's Membership is temporary support access (M10-02)
        .where('kind', '=', 'staff')
        .executeTakeFirst()
    : undefined;
  if (!ok) bad('assignee_membership_id', 'unknown');
}

async function assertBooking(c: TaskCtx, bookingId: string): Promise<void> {
  const ok = isUuid(bookingId)
    ? await c.tx.db.selectFrom('platform.booking').select('id').where('id', '=', bookingId).executeTakeFirst()
    : undefined;
  if (!ok) bad('booking_id', 'unknown');
}

/**
 * The subject of a task: the Contact (locked FOR SHARE against erasure and merge) and the Inquiry, which must be the
 * Contact's (locked FOR SHARE against a merge moving it). Lock order: the Contact, then the Inquiry, like the Inquiry
 * commands. An Inquiry without a Contact brings its own Contact.
 */
async function lockSubject(
  c: TaskCtx,
  contactId: string | null | undefined,
  inquiryId: string | null | undefined,
): Promise<{ contactId: string | null; inquiryId: string | null; contactLocationId: string | null }> {
  let cid = contactId ?? null;
  if (inquiryId !== undefined && inquiryId !== null && cid === null) {
    const seen = isUuid(inquiryId)
      ? await c.tx.db
          .selectFrom('inquiry.inquiry')
          .select('contact_id')
          .where('id', '=', inquiryId)
          .executeTakeFirst()
      : undefined;
    if (!seen) throw new ProblemError('not_found');
    cid = seen.contact_id;
  }
  const contact = cid === null ? undefined : await lockContactShared(c, cid);
  if (inquiryId === undefined || inquiryId === null)
    return { contactId: cid, inquiryId: null, contactLocationId: contact?.locationId ?? null };
  const inq = isUuid(inquiryId)
    ? await c.tx.db
        .selectFrom('inquiry.inquiry')
        .select(['id', 'contact_id'])
        .where('id', '=', inquiryId)
        .forShare()
        .executeTakeFirst()
    : undefined;
  if (!inq) throw new ProblemError('not_found');
  if (inq.contact_id !== cid) throw new ProblemError('task_subject_mismatch');
  return { contactId: cid, inquiryId: inq.id, contactLocationId: contact?.locationId ?? null };
}

export interface CreateTaskInput {
  typeCode: string;
  title?: string | null;
  contactId?: string | null;
  inquiryId?: string | null;
  /** the permission scope; default: the Contact's Location; null = tenant-wide */
  locationId?: string | null;
  assigneeMembershipId?: string | null;
  dueAt?: Date | null;
  bookingId?: string | null;
  /** makes the create idempotent: the same key gives the existing task (automation steps, deadlines) */
  executionKey?: string;
  workflowRunId?: string;
  /** M16-08d B6: the automation an admin Task is about (written once; an id, never a name) */
  workflowId?: string;
}

const byKey = async (tx: TenantTx, key: string): Promise<TaskRecord | undefined> => {
  const r = await tx.db
    .selectFrom('task.task')
    .selectAll()
    .where('execution_key', '=', key)
    .executeTakeFirst();
  return r ? toRecord(r as Row) : undefined;
};

export async function createTask(c: TaskCtx, input: CreateTaskInput): Promise<TaskRecord> {
  if (typeof input.typeCode !== 'string' || !TYPE_CODE.test(input.typeCode)) bad('type_code', 'invalid');
  const title = checkTitle(input.title);
  const dueAt = checkDate(input.dueAt, 'due_at');
  const key = input.executionKey;
  if (key !== undefined && (typeof key !== 'string' || key.length < 1 || key.length > KEY_MAX))
    bad('execution_key', 'invalid');
  if (input.workflowRunId !== undefined && !isUuid(input.workflowRunId)) bad('workflow_run_id', 'invalid');
  if (input.workflowId !== undefined && !isUuid(input.workflowId)) bad('workflow_id', 'invalid');
  // a repeat finds the task without taking any lock
  if (key !== undefined) {
    const found = await byKey(c.tx, key);
    if (found) return found;
  }
  const subject = await lockSubject(c, input.contactId, input.inquiryId);
  const locationId = input.locationId !== undefined ? input.locationId : subject.contactLocationId;
  if (locationId !== null) await assertLocation(c, locationId);
  await assertMembership(c, input.assigneeMembershipId);
  if (input.bookingId !== undefined && input.bookingId !== null) await assertBooking(c, input.bookingId);
  const id = uuidv7();
  const now = c.clock.now();
  const ins = await c.tx.db
    .insertInto('task.task')
    .values({
      id,
      location_id: locationId,
      contact_id: subject.contactId,
      inquiry_id: subject.inquiryId,
      assignee_membership_id: input.assigneeMembershipId ?? null,
      due_at: dueAt,
      type_code: input.typeCode,
      title,
      origin: c.origin,
      workflow_run_id: input.workflowRunId ?? null,
      workflow_id: input.workflowId ?? null,
      execution_key: key ?? null,
      booking_id: input.bookingId ?? null,
      created_at: now,
      updated_at: now,
    })
    // a concurrent create with the same key: the unique index waits for it, then this one inserts nothing
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'execution_key']).where('execution_key', 'is not', null).doNothing(),
    )
    .returning('id')
    .executeTakeFirst();
  if (!ins) {
    const found = key === undefined ? undefined : await byKey(c.tx, key);
    if (!found) throw new Error('task_execution_key_conflict');
    return found;
  }
  await log(c, 'task.created', id, 1, 'created', { type_code: input.typeCode });
  await publish(c, 'task.created', id, 1);
  return (await getTask(c.tx, id)) as TaskRecord;
}

/** The row, locked for a change; not_found like an unknown one. */
async function lockTask(c: TaskCtx, id: string, expectedVersion?: number): Promise<Row> {
  const cur = isUuid(id)
    ? await c.tx.db.selectFrom('task.task').selectAll().where('id', '=', id).forUpdate().executeTakeFirst()
    : undefined;
  if (!cur) throw new ProblemError('not_found');
  if (expectedVersion !== undefined && expectedVersion !== cur.version)
    throw new StaleTaskVersion(cur.version);
  return cur as Row;
}

/**
 * Lock a task for a change the way erasure and merge lock: its Contact first (FOR SHARE, which also refuses a merged
 * Contact with 409 and an erased one with 410 during the lag, then 404), then the task (FOR UPDATE).
 */
async function lockTaskAndContact(c: TaskCtx, id: string, expectedVersion?: number): Promise<Row> {
  const seen = isUuid(id)
    ? await c.tx.db.selectFrom('task.task').select('contact_id').where('id', '=', id).executeTakeFirst()
    : undefined;
  if (!seen) throw new ProblemError('not_found');
  if (seen.contact_id !== null) await lockContactShared(c, seen.contact_id);
  const cur = await lockTask(c, id, expectedVersion);
  // a merge moved it to another Contact between the read and the lock
  if (cur.contact_id !== seen.contact_id) throw new ProblemError('not_found');
  return cur;
}

export interface UpdateTaskInput {
  title?: string | null;
  assigneeMembershipId?: string | null;
  dueAt?: Date | null;
  /** null = tenant-wide */
  locationId?: string | null;
  expectedVersion?: number;
}

export async function updateTask(c: TaskCtx, id: string, input: UpdateTaskInput): Promise<TaskRecord> {
  const title = input.title === undefined ? undefined : checkTitle(input.title);
  const dueAt = input.dueAt === undefined ? undefined : checkDate(input.dueAt, 'due_at');
  const cur = await lockTaskAndContact(c, id, input.expectedVersion);
  if (input.locationId !== undefined && input.locationId !== null) await assertLocation(c, input.locationId);
  if (input.assigneeMembershipId !== undefined) await assertMembership(c, input.assigneeMembershipId);
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('task.task')
    .set({
      ...(title !== undefined ? { title } : {}),
      ...(dueAt !== undefined ? { due_at: dueAt } : {}),
      ...(input.locationId !== undefined ? { location_id: input.locationId } : {}),
      ...(input.assigneeMembershipId !== undefined
        ? { assignee_membership_id: input.assigneeMembershipId }
        : {}),
      version,
      updated_at: c.clock.now(),
    })
    .where('id', '=', cur.id)
    .execute();
  await log(c, 'task.updated', cur.id, version, 'updated');
  return (await getTask(c.tx, cur.id)) as TaskRecord;
}

const notInState = (): never => bad('state', 'invalid_transition');

const doneBy = (c: TaskCtx): string | null =>
  c.actor.actorType === 'membership' || c.actor.actorType === 'service_client' ? c.actor.actorId : null;

/** open -> done, with an optional completion note (free text, never logged). */
export async function completeTask(
  c: TaskCtx,
  id: string,
  input: { note?: string | null; expectedVersion?: number } = {},
): Promise<TaskRecord> {
  const note = checkTitle(input.note, 'completion_note', NOTE_MAX);
  const cur = await lockTaskAndContact(c, id, input.expectedVersion);
  if (cur.state !== 'open') notInState();
  const version = cur.version + 1;
  const now = c.clock.now();
  await c.tx.db
    .updateTable('task.task')
    .set({ state: 'done', done_at: now, done_by: doneBy(c), completion_note: note, version, updated_at: now })
    .where('id', '=', cur.id)
    .execute();
  await log(c, 'task.completed', cur.id, version, 'updated');
  await publish(c, 'task.completed', cur.id, version);
  return (await getTask(c.tx, cur.id)) as TaskRecord;
}

/** done or cancelled -> open again; the completion (time, who, note) and the cancellation are cleared. */
export async function reopenTask(
  c: TaskCtx,
  id: string,
  input: { expectedVersion?: number } = {},
): Promise<TaskRecord> {
  const cur = await lockTaskAndContact(c, id, input.expectedVersion);
  if (cur.state === 'open') notInState();
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('task.task')
    .set({
      state: 'open',
      done_at: null,
      done_by: null,
      completion_note: null,
      cancelled_at: null,
      version,
      updated_at: c.clock.now(),
    })
    .where('id', '=', cur.id)
    .execute();
  await log(c, 'task.reopened', cur.id, version, 'updated');
  return (await getTask(c.tx, cur.id)) as TaskRecord;
}

/** open -> cancelled. */
export async function cancelTask(
  c: TaskCtx,
  id: string,
  input: { expectedVersion?: number } = {},
): Promise<TaskRecord> {
  const cur = await lockTaskAndContact(c, id, input.expectedVersion);
  if (cur.state !== 'open') notInState();
  const version = cur.version + 1;
  const now = c.clock.now();
  await c.tx.db
    .updateTable('task.task')
    .set({ state: 'cancelled', cancelled_at: now, version, updated_at: now })
    .where('id', '=', cur.id)
    .execute();
  await log(c, 'task.cancelled', cur.id, version, 'updated');
  return (await getTask(c.tx, cur.id)) as TaskRecord;
}

export interface TaskQuery {
  after?: string;
  limit: number;
  /** the Locations the caller may see tasks in; 'all' also shows tenant-wide tasks (location null) */
  locations: 'all' | string[];
  assignee?: string;
  state?: TaskState;
  dueBefore?: Date;
  contactId?: string;
}

/** A page of tasks in id order, filtered by ids, state and due time only (never by title). */
export async function listTasks(tx: TenantTx, q: TaskQuery): Promise<TaskRecord[]> {
  if (q.locations !== 'all' && q.locations.length === 0) return [];
  for (const v of [q.after, q.assignee, q.contactId]) if (v !== undefined && !isUuid(v)) return [];
  let query = tx.db.selectFrom('task.task').selectAll().orderBy('id').limit(q.limit);
  if (q.locations !== 'all') query = query.where('location_id', 'in', q.locations);
  if (q.after) query = query.where('id', '>', q.after);
  if (q.assignee) query = query.where('assignee_membership_id', '=', q.assignee);
  if (q.state) query = query.where('state', '=', q.state);
  if (q.dueBefore) query = query.where('due_at', '<', q.dueBefore);
  if (q.contactId) query = query.where('contact_id', '=', q.contactId);
  return (await query.execute()).map((r) => toRecord(r as Row));
}

/**
 * The Task module's part of a Contact merge: the loser's tasks move to the survivor (each one a new version and a
 * feed entry). Registered at the composition root with the other merge movers.
 */
export const taskMergeMover: MergeMover = async (c, m) => {
  const moved = await c.tx.db
    .updateTable('task.task')
    .set((eb) => ({ contact_id: m.survivorId, version: eb('version', '+', 1), updated_at: c.clock.now() }))
    .where('contact_id', '=', m.loserId)
    .returning(['id', 'version'])
    .execute();
  for (const r of moved)
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'task',
      entityId: r.id,
      entityVersion: r.version,
      op: 'updated',
      origin: c.origin,
      correlationId: c.actor.correlationId,
    });
  return { tasks: moved.length };
};

/**
 * The Task module's part of an erasure (runs inside eraseContact, which holds the Contacts locked): the erased
 * Contacts' tasks lose their free text (title and completion note, deleted entirely); type, state and dates stay.
 */
export const taskErasureHook: ErasureHook = async (c, e) => {
  if (e.erasedIds.length === 0) return { tasks: 0 };
  const rows = await c.tx.db
    .updateTable('task.task')
    .set((eb) => ({
      title: null,
      completion_note: null,
      version: eb('version', '+', 1),
      updated_at: c.clock.now(),
    }))
    .where('contact_id', 'in', e.erasedIds)
    .returning(['id', 'version'])
    .execute();
  for (const r of rows)
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'task',
      entityId: r.id,
      entityVersion: r.version,
      op: 'updated',
      origin: c.origin,
      correlationId: c.actor.correlationId,
    });
  return { tasks: rows.length };
};

// ---------------------------------------------------------------------------------------------------------
// Deadline tasks for a message template that became stricter (A10 gap (h); 05c:382)

export const DEADLINE_TASK_TYPE = 'deadline';
export const ADMIN_ALERT_TASK_TYPE = 'admin_alert';
const DEADLINE_LEAD_MS = 24 * 3_600_000;

export interface StricterTemplateInput {
  templateId: string;
  becameStricter: boolean;
  /** names the change the one admin alert is for (the new meta category or the template version) */
  metaCategory?: string;
  version?: number;
  /**
   * When true, each change (the `metaCategory` or `version` above) gets its own deadline task per booking, so a second
   * genuine change of the same template creates new tasks (M4-06 fix item 3: the template sync sets it). Without it a
   * visit gets one deadline task per template, whatever the number of changes (the M1-12 behaviour other callers keep).
   */
  deadlinePerChange?: boolean;
  bookings: { bookingId: string; contactId?: string | null; startsAt: Date; locationId: string }[];
}

/**
 * A template that became stricter (re-categorized) can no longer carry the visits' messages as planned: one deadline
 * task per affected visit, due 24 hours before it (now when that is already past), and exactly one tenant-wide admin
 * alert per template change. Execution keys make repeats and concurrent calls create each task once. Titles are short
 * codes, never the template text or a person's name.
 */
export async function deadlineTasksForStricterTemplate(
  c: TaskCtx,
  input: StricterTemplateInput,
): Promise<{
  tasks: TaskRecord[];
  alert: TaskRecord | null;
  /** bookings whose task was made without its Contact (erased or merged since the batch was read); ids and codes only */
  withoutContact: { bookingId: string; code: ContactGoneCode }[];
}> {
  if (!input.becameStricter) return { tasks: [], alert: null, withoutContact: [] };
  if (!isUuid(input.templateId)) bad('template_id', 'invalid');
  // a discriminator is required: without one every re-categorization of this template would share one execution
  // key, and the second and every later change would raise no alert at all (the admin hears about it only once, ever)
  const change: string =
    input.metaCategory !== undefined
      ? input.metaCategory
      : input.version !== undefined
        ? String(input.version)
        : bad('meta_category', 'required');
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(change)) bad('meta_category', 'invalid');
  const now = c.clock.now();
  // the alert is the safety net, so it is created FIRST: one bad booking (an erased or merged Contact) must never
  // stop the admin from hearing about the change, even if some deadline tasks then fail to create
  const alert = await createTask(c, {
    typeCode: ADMIN_ALERT_TASK_TYPE,
    title: 'template re-categorized',
    locationId: null,
    executionKey: `template_recat:${input.templateId}:${change}`,
  });
  const tasks: TaskRecord[] = [];
  const withoutContact: { bookingId: string; code: ContactGoneCode }[] = [];
  // in booking id order, so two concurrent calls lock the Contacts in the same order
  for (const b of [...input.bookings].sort((x, y) => x.bookingId.localeCompare(y.bookingId))) {
    const due = new Date(Math.max(new Date(b.startsAt).getTime() - DEADLINE_LEAD_MS, now.getTime()));
    const task = (contactId: string | null) =>
      createTask(c, {
        typeCode: DEADLINE_TASK_TYPE,
        title: 'template re-categorized: check the visit messages',
        contactId,
        locationId: b.locationId,
        bookingId: b.bookingId,
        dueAt: due,
        executionKey:
          input.deadlinePerChange === true
            ? `deadline:${input.templateId}:${change}:${b.bookingId}`
            : `deadline:${input.templateId}:${b.bookingId}`,
      });
    const contactId = b.contactId ?? null;
    if (contactId === null) {
      tasks.push(await task(null));
      continue;
    }
    // Per-booking isolation (M1-12 follow-up): a Contact erased or merged since the batch was read must not stop the
    // others. The visit still needs its check, so the task is made without the Contact. Safe to catch here only
    // because the Contact check is a read that throws a ProblemError after the statement succeeded: the transaction
    // is still usable. Every other error (a database error, an unknown booking or Location) still rejects the call.
    try {
      tasks.push(await task(contactId));
    } catch (e) {
      const code = contactGone(e);
      if (code === undefined) throw e;
      withoutContact.push({ bookingId: b.bookingId, code });
      tasks.push(await task(null));
    }
  }
  return { tasks, alert, withoutContact };
}

/** Why a deadline task was made without its Contact: fixed codes only. */
export type ContactGoneCode = 'contact_not_found' | 'contact_merged' | 'contact_erased';

const GONE: Partial<Record<string, ContactGoneCode>> = {
  not_found: 'contact_not_found',
  record_merged: 'contact_merged',
  record_erased: 'contact_erased',
};

function contactGone(e: unknown): ContactGoneCode | undefined {
  return e instanceof ProblemError ? GONE[e.code] : undefined;
}
