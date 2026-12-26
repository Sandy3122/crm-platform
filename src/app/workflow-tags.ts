// The workflow `tag_or_list` action (M6-10 slice 3; PADR-086, accepted 2026-12-03). The composition root joins the
// workflow engine to the Contact module, so neither has to know the other (the same shape as `workflow-assign.ts`).
//
// Readings (recorded in docs/build/TASKS-M6.md, M6-10; none changes an accepted decision):
//  * A step names one tag by ID (`tag_id`, a uuid) and an operation (`op`: `add` or `remove`), as `assign` names a
//    role by id. No label, no code, no free text ever enters a definition.
//  * "A list" is a saved view filtered by tag (PADR-086 point 8), so "add to a list" IS "add the tag the list is
//    filtered on". There is no list entity to write to.
//  * Which Contact: a Contact run's own record; an Inquiry run's Contact; a booking run's attendees (booked or
//    confirmed, the same people the message action reaches). A booking with several attendees tags each of them,
//    which is what "the Contact of the run" means when the run is about a visit for a family.
//  * A tag the Contact already carries (or removing one it does not) changes nothing and emits nothing (`05d` 87);
//    the step's history line still says it ran. A retired tag cannot be added (`tag_retired`), a merged, erased or
//    held Contact is not written to (`contact_unavailable`).
//  * Publish needs `contacts.manage` (the escalation rule, `05d` 135) and the tag must exist and not be retired at
//    publish time (`checkParamsLive`), so a workflow naming a deleted or retired tag cannot go live.
//  * The `contact_tag` CONDITION (PADR-086 point 7) reads the same tables through the port below. It fails closed: no
//    port, a missing or retired tag, no Contact behind the run's record, or attendees who disagree all BLOCK the run
//    (`blocked_unknown_tag`, `blocked_no_contact`) instead of being read as "does not carry it".
import {
  addContactTag,
  contactHasTag,
  contactReadableForTags,
  getTagDefinition,
  removeContactTag,
  type TagCtx,
} from '../modules/contact/index.ts';
import type { ContactTagPort } from '../platform/automation/conditions.ts';
import type { ActionRequest } from '../platform/automation/engine.ts';
import type { ActionResult, AutomationRegistry } from '../platform/automation/registry.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { TenantTx } from '../platform/db/index.ts';
import { ProblemError } from '../platform/http/problems.ts';
import { isUuid } from '../platform/ids.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

const DAY = 86_400_000;

export function checkTagParams(p: Readonly<Record<string, string>>): string | null {
  if (p.op !== 'add' && p.op !== 'remove') return 'op_invalid';
  if (!p.tag_id || !isUuid(p.tag_id)) return 'tag_required';
  for (const k of Object.keys(p)) if (k !== 'op' && k !== 'tag_id') return 'param_unknown';
  return null;
}

/** The publish-time read: the tag must be in this tenant's list, and a step that ADDS it must not name a retired one. */
export async function checkTagParamsLive(
  tx: TenantTx,
  p: Readonly<Record<string, string>>,
): Promise<string | null> {
  const def = p.tag_id ? await getTagDefinition(tx, p.tag_id) : undefined;
  if (!def) return 'tag_unknown';
  // removing a retired tag stays possible: that is how a tenant takes a retired label off people
  if (def.retired && p.op === 'add') return 'tag_retired';
  return null;
}

export interface WorkflowTagsDeps {
  clock: Clock;
  registry: WorkRegistry;
}

/** The Contacts the step writes to, or null when the run's record type has none (fail loudly, PADR-019). */
async function contactsOfRun(tx: TenantTx, run: { entityType: string; entityId: string }): Promise<string[]> {
  if (run.entityType === 'contact') return [run.entityId];
  if (run.entityType === 'inquiry') {
    const r = await tx.db
      .selectFrom('inquiry.inquiry')
      .select('contact_id')
      .where('id', '=', run.entityId)
      .executeTakeFirst();
    if (!r) throw new Error('inquiry_not_found');
    return [r.contact_id];
  }
  if (run.entityType === 'booking') {
    const rows = await tx.db
      .selectFrom('platform.booking_attendee')
      .select('contact_id')
      .where('booking_id', '=', run.entityId)
      .where('status', 'in', ['booked', 'confirmed'])
      .execute();
    return [...new Set(rows.map((x) => x.contact_id))].sort();
  }
  throw new Error('tag_or_list_unsupported_record');
}

/**
 * The Contact module's answer to the `contact_tag` condition. Read-only; it writes nothing and emits nothing.
 * A booking with several attendees answers only when they ALL agree: a family where one person carries the label and
 * another does not has no single answer, and the engine must not pick one for them.
 */
export const contactTagPort: ContactTagPort = {
  entityTypes: ['contact', 'inquiry', 'booking'],
  definition: async (tx, tagId) => {
    const def = await getTagDefinition(tx, tagId);
    return def ? { retired: def.retired } : undefined;
  },
  carriedBy: async (tx, run, tagId) => {
    let contactIds: string[];
    try {
      contactIds = await contactsOfRun(tx, run);
    } catch {
      return undefined; // an unsupported record type, or an Inquiry that is no longer there
    }
    if (contactIds.length === 0) return undefined;
    const answers = new Set<boolean>();
    for (const contactId of contactIds) {
      if (!(await contactReadableForTags(tx, contactId))) return undefined;
      answers.add(await contactHasTag(tx, contactId, tagId));
    }
    return answers.size === 1 ? [...answers][0] : undefined;
  },
};

export function tagOrListAction(deps: WorkflowTagsDeps) {
  return async (tx: TenantTx, req: ActionRequest): Promise<ActionResult> => {
    const op = req.params.op;
    const tagId = req.params.tag_id;
    // publish refused these; a step that got through anyway fails loudly instead of doing something else
    if ((op !== 'add' && op !== 'remove') || !tagId || !isUuid(tagId))
      throw new Error('tag_or_list_bad_params');
    const def = await getTagDefinition(tx, tagId);
    if (!def) return { stopped: 'tag_unknown' };
    if (def.retired && op === 'add') return { stopped: 'tag_retired' };
    const contactIds = await contactsOfRun(tx, req.run);
    if (contactIds.length === 0) return { stopped: 'no_contact' };
    const c: TagCtx = {
      tx,
      clock: deps.clock,
      registry: deps.registry,
      actor: { actorType: 'automation', actorId: req.run.workflowId, correlationId: req.run.correlationId },
      origin: 'automation',
      // the engine's own emitter: `contact.tags_changed` then carries this run's chain depth and causation, which is
      // what the publish-time cycle check and the depth limit need to see (A4 (e), `05d` 107-109)
      emit: (tx2, e) => req.emit(tx2, e),
    };
    let changed = 0;
    let unavailable = 0;
    for (const contactId of contactIds) {
      try {
        const r =
          op === 'add'
            ? await addContactTag(c, contactId, tagId)
            : await removeContactTag(c, contactId, tagId);
        if (r.changed) changed++;
      } catch (e) {
        // a merged, erased or held Contact (404 from the command) is not a failure of the workflow: it is a person
        // the step may not write to. A plan limit and anything else keep failing loudly into the dead letters.
        if (e instanceof ProblemError && e.code === 'not_found') unavailable++;
        else throw e;
      }
    }
    if (changed === 0 && unavailable === contactIds.length) return { stopped: 'contact_unavailable' };
    // changed === 0 with the tag already there (or already gone) is a real, successful no-op (`05d` 87)
  };
}

export function registerWorkflowTags(
  automation: AutomationRegistry,
  deps: WorkflowTagsDeps,
): AutomationRegistry {
  automation.registerAction({
    name: 'tag_or_list',
    module: 'contacts',
    kind: 'tag_or_list',
    // M16-08d B6: the tag it names, for the "used by" warning
    usesOf: (p) => (p.tag_id && isUuid(p.tag_id) ? [{ kind: 'tag', id: p.tag_id.toLowerCase() }] : []),
    guards: ['record_state'],
    expiry: { dropAfterMs: DAY },
    idempotencyKey: 'run_step_anchor',
    // an internal effect, idempotent on the execution key inside the Contact module's transaction (PADR-082 point 5)
    pool: 'b',
    writesVia: 'contacts',
    permissions: ['contacts.manage'],
    // A4 (e): a real tag change publishes `contact.tags_changed`, so the cycle check sees any loop a tag workflow
    // could start (no trigger for it exists yet; PADR-086 risk "chained workflows").
    emits: ['contact.tags_changed'],
    entityTypes: ['contact', 'inquiry', 'booking'],
    checkParams: checkTagParams,
    checkParamsLive: checkTagParamsLive,
  });
  automation.registerActionImpl('tag_or_list', tagOrListAction(deps));
  automation.registerContactTags(contactTagPort);
  return automation;
}
