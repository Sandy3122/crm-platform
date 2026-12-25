// The workflow `assign` action (M6-10; PADR-065 "round-robin assignment within a role and Location"). The composition
// root joins the workflow engine to the Inquiry and Task modules, so neither has to know the other.
//
// Readings (recorded in docs/build/TASKS-M6.md, M6-10; none changes an accepted decision):
//  * A step names a role by ID (`role_id`, a uuid: an id, never free text). Who may be picked: an active staff Membership
//    (never an operator) holding that role at the record's Location, or tenant-wide, whose assignment has not expired.
//  * The record is an Inquiry or a Task, both of which have an assignee. A record that already has one is left alone
//    (`already_assigned`): a person's choice wins over the rotation.
//  * No rotation pointer and no migration. The rotation is read from the audit trail of this action
//    (`workflow.assigned`, ids only): the person assigned longest ago goes first, a person never assigned goes before
//    anyone, ties go to the one with fewer turns and then the lower id. A new joiner therefore gets one turn and then
//    waits their place; nobody gets a catch-up flood. A per-(Location, role) lock keeps two runs from picking the same
//    person.
//  * "Location queue" is read as: when nobody is eligible the step stops (`no_assignee`) and the record stays unassigned
//    at its Location, which is where the staff queue for that Location already finds it.
//  * Permission to publish: `inquiries.manage` and `tasks.manage` (the two permissions a person needs to assign by hand).
import { type InquiryCtx, updateInquiry } from '../modules/inquiry/index.ts';
import { type TaskCtx, updateTask } from '../modules/task/index.ts';
import { audit } from '../platform/audit/index.ts';
import type { ActionRequest } from '../platform/automation/engine.ts';
import type { ActionResult, AutomationRegistry } from '../platform/automation/registry.ts';
import type { Clock } from '../platform/clock/index.ts';
import { sql, type TenantTx, withSavepoint } from '../platform/db/index.ts';
import { isMembershipActive } from '../platform/identity/index.ts';
import { isUuid } from '../platform/ids.ts';
import type { WorkRegistry } from '../platform/work/index.ts';
import { lockLead } from './workflow-lead.ts';

const DAY = 86_400_000;
export const ASSIGN_AUDIT_ACTION = 'workflow.assigned';

/**
 * A step names a role (`role_id`, the rotation) OR a person (`membership_id`, M16-08c). With a person, `if_assigned` says
 * what happens when someone already has the record: `keep` (the default, the same rule as "by role") or `replace`.
 */
export function checkAssignParams(p: Readonly<Record<string, string>>): string | null {
  if (p.membership_id !== undefined) {
    if (p.role_id !== undefined) return 'role_or_person';
    if (!isUuid(p.membership_id)) return 'person_required';
    if (p.if_assigned !== undefined && p.if_assigned !== 'keep' && p.if_assigned !== 'replace')
      return 'if_assigned_invalid';
    for (const k of Object.keys(p)) if (k !== 'membership_id' && k !== 'if_assigned') return 'param_unknown';
    return null;
  }
  if (!p.role_id || !isUuid(p.role_id)) return 'role_required';
  for (const k of Object.keys(p)) if (k !== 'role_id') return 'param_unknown';
  return null;
}

/** The person must be an active staff Membership of this tenant at publish (another tenant's is simply not there). */
async function checkAssignLive(tx: TenantTx, p: Readonly<Record<string, string>>): Promise<string | null> {
  if (p.membership_id === undefined) return null;
  return (await isAssignable(tx, p.membership_id, false)) ? null : 'unknown_person';
}

/**
 * Who may be named (review H): exactly whom staff may assign by hand (`updateInquiry`'s own check): an active staff
 * Membership, never an operator. No check of the person's access at the record's Location: assigning by hand has none
 * either, and the person's own reads still check it. `lock` holds the row, so a removal cannot land before the write.
 */
async function isAssignable(tx: TenantTx, id: string, lock: boolean): Promise<boolean> {
  if (!isUuid(id)) return false;
  let q = tx.db
    .selectFrom('iam.membership')
    .select('id')
    .where('id', '=', id)
    .where('status', '=', 'active')
    .where('kind', '=', 'staff');
  if (lock) q = q.forShare();
  return (await q.executeTakeFirst()) !== undefined;
}

export interface WorkflowAssignDeps {
  clock: Clock;
  registry: WorkRegistry;
}

export function registerWorkflowAssign(
  automation: AutomationRegistry,
  deps: WorkflowAssignDeps,
): AutomationRegistry {
  automation.registerAction({
    name: 'assign',
    module: 'workflows',
    kind: 'assign',
    guards: ['record_state'],
    expiry: { dropAfterMs: DAY },
    idempotencyKey: 'run_step_anchor',
    pool: 'b',
    writesVia: 'inquiries',
    permissions: ['inquiries.manage', 'tasks.manage'],
    // A4 (e): assigning writes a change-feed entry (ids and versions), not a business event, so no workflow can
    // be triggered by it and no chain can start here. A later `inquiry.assigned` event belongs in this list.
    emits: [],
    noEmitReason: 'assigning records a change-feed entry only; no business event is published (M6-10)',
    entityTypes: ['inquiry', 'task'],
    checkParams: checkAssignParams,
    checkParamsLive: (tx, p) => checkAssignLive(tx, p),
  });
  automation.registerActionImpl('assign', assignAction(deps));
  return automation;
}

/** The eligible people for a role at a Location, in the order the rotation takes them. */
export async function rotationOrder(
  tx: TenantTx,
  roleId: string,
  locationId: string,
  now: Date,
): Promise<string[]> {
  const rows = await sql<{ membership_id: string }>`
    with eligible as (
      select distinct ra.membership_id
        from iam.role_assignment ra
        join iam.membership m on m.id = ra.membership_id and m.tenant_id = ra.tenant_id
       where ra.role_id = ${roleId}
         and (ra.scope_type = 'tenant' or ra.location_id = ${locationId})
         and (ra.expires_at is null or ra.expires_at > ${now})
         and m.status = 'active' and m.kind = 'staff'
    ), turns as (
      select data->>'membership_id' as membership_id, max(id::text) as last_id, count(*) as n
        from platform.audit_log
       where action = ${ASSIGN_AUDIT_ACTION}
         and data->>'role_id' = ${roleId} and data->>'location_id' = ${locationId}
       group by 1
    )
    select e.membership_id
      from eligible e left join turns t on t.membership_id = e.membership_id::text
     order by t.last_id asc nulls first, coalesce(t.n, 0) asc, e.membership_id asc`.execute(tx.db);
  return rows.rows.map((r) => r.membership_id);
}

export function assignAction(deps: WorkflowAssignDeps) {
  return async (tx: TenantTx, req: ActionRequest): Promise<ActionResult> => {
    if (req.params.membership_id !== undefined) return assignPerson(tx, deps, req);
    const roleId = req.params.role_id;
    if (!roleId || !isUuid(roleId)) throw new Error('assign_bad_role'); // publish refused this
    const c: TaskCtx & InquiryCtx = {
      tx,
      clock: deps.clock,
      registry: deps.registry,
      actor: { actorType: 'automation', actorId: req.run.workflowId, correlationId: req.run.correlationId },
      origin: 'automation',
    };
    const isInquiry = req.run.entityType === 'inquiry';
    if (!isInquiry && req.run.entityType !== 'task') throw new Error('assign_unsupported_record');
    if (isInquiry) {
      // the lead and its Contact first, without waiting for an erasure or a merge (review D, `lockLead`)
      const lead = await lockLead(c, req);
      if (lead === 'busy' || 'stopped' in lead) return lead;
    }
    /** The record's Location and assignee. `lock` takes the row lock, so what is read cannot change before the write. */
    const read = async (lock: boolean) => {
      if (isInquiry) {
        let q = tx.db
          .selectFrom('inquiry.inquiry')
          .select(['location_id', 'assignee_membership_id'])
          .where('id', '=', req.run.entityId);
        if (lock) q = q.forUpdate();
        const r = await q.executeTakeFirst();
        if (!r) throw new Error('inquiry_not_found'); // PADR-019: a missing record is an error
        return { locationId: r.location_id as string | null, assignee: r.assignee_membership_id, open: true };
      }
      let q = tx.db
        .selectFrom('task.task')
        .select(['location_id', 'assignee_membership_id', 'state'])
        .where('id', '=', req.run.entityId);
      if (lock) q = q.forUpdate();
      const r = await q.executeTakeFirst();
      if (!r) throw new Error('task_not_found');
      return { locationId: r.location_id, assignee: r.assignee_membership_id, open: r.state === 'open' };
    };
    let current = await read(false);
    // a finished or cancelled Task takes no one's turn
    if (!current.open) return { skipped: 'record_closed' };
    if (current.assignee !== null) return { skipped: 'already_assigned' };
    if (!current.locationId) return { stopped: 'no_location' };
    const role = await tx.db.selectFrom('iam.role').select('id').where('id', '=', roleId).executeTakeFirst();
    if (!role) return { stopped: 'role_unknown' };

    // one pick at a time per (Location, role): two runs must not both take the same person's turn
    await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text || ':assign:' || ${current.locationId} || ':' || ${roleId}, 0))`.execute(
      tx.db,
    );
    // The record may have changed while this run waited for its turn (a person assigned it by hand, another workflow
    // took it, it moved to another Location): read it again under a row lock and decide on that, not on the first look.
    const lockedLocation = current.locationId;
    current = await read(true);
    if (!current.open) return { skipped: 'record_closed' };
    if (current.assignee !== null) return { skipped: 'already_assigned' };
    if (current.locationId !== lockedLocation) return { stopped: 'record_moved' };
    // the first of the rotation who is still a Membership in good standing: the same fence as PADR-074 (status,
    // removal and expiry), with a lock so a removal cannot land between this check and the write
    const now = deps.clock.now();
    let next: string | undefined;
    for (const candidate of await rotationOrder(tx, roleId, lockedLocation, now)) {
      if (await isMembershipActive(tx, candidate, now, { lock: true })) {
        next = candidate;
        break;
      }
    }
    if (!next) return { stopped: 'no_assignee' };

    if (req.run.entityType === 'inquiry')
      await updateInquiry(c, req.run.entityId, { assigneeMembershipId: next });
    else await updateTask(c, req.run.entityId, { assigneeMembershipId: next });
    await audit(tx, {
      actorType: 'automation',
      actorId: req.run.workflowId,
      action: ASSIGN_AUDIT_ACTION,
      entityType: req.run.entityType,
      entityId: req.run.entityId,
      correlationId: req.run.correlationId,
      data: { membership_id: next, role_id: roleId, location_id: lockedLocation },
    });
  };
}

/**
 * Assign a named person (M16-08c). The record is locked first (a lead with its Contact, as every Inquiry command locks),
 * then the person is checked under a lock, so a removal cannot land between the check and the write. A person who left
 * (not an active staff Membership any more, or another tenant's) BLOCKS the Setup: one notice a day, the next Setup goes on. An assignment
 * counts as activity, whatever made it.
 */
async function assignPerson(
  tx: TenantTx,
  deps: WorkflowAssignDeps,
  req: ActionRequest,
): Promise<ActionResult> {
  const person = req.params.membership_id as string;
  const c: TaskCtx & InquiryCtx = {
    tx,
    clock: deps.clock,
    registry: deps.registry,
    actor: { actorType: 'automation', actorId: req.run.workflowId, correlationId: req.run.correlationId },
    origin: 'automation',
  };
  let assignee: string | null;
  if (req.run.entityType === 'inquiry') {
    const lead = await lockLead(c, req);
    if (lead === 'busy' || 'stopped' in lead) return lead;
    assignee = lead.assigneeMembershipId;
  } else if (req.run.entityType === 'task') {
    const t = await tx.db
      .selectFrom('task.task')
      .select(['assignee_membership_id', 'state'])
      .where('id', '=', req.run.entityId)
      .forUpdate()
      .executeTakeFirst();
    if (!t) throw new Error('task_not_found');
    if (t.state !== 'open') return { skipped: 'record_closed' };
    assignee = t.assignee_membership_id;
  } else throw new Error('assign_unsupported_record');
  if (!(await isAssignable(tx, person, true))) return { blocked: 'blocked_person' };
  if (assignee === person) return; // already so: done, nothing written
  if (assignee !== null && req.params.if_assigned !== 'replace') return { skipped: 'already_assigned' };
  if (req.run.entityType === 'inquiry')
    await withSavepoint(tx, () => updateInquiry(c, req.run.entityId, { assigneeMembershipId: person }));
  else await withSavepoint(tx, () => updateTask(c, req.run.entityId, { assigneeMembershipId: person }));
}
