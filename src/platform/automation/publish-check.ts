// The publish-time escalation rule (PADR-051 `05d` 135, M6-08): a person can publish a workflow only if they hold the
// permissions its actions need. Checked again at every publish, by both publish paths (`publishWorkflow` and
// `publishDraft`), so a person whose rights shrank since the last publish cannot republish what they could once.
//
// Built here: the action-permission half (M6-08) and the field-read half for CONDITIONS (M6-04) and for the date fields
// a wait is ANCHORED on (M9-01) and for the field a trigger FILTER names (M9-02): the publisher can read every field a
// condition, an anchor or a filter names. Templates carry no field references yet (they arrive with the message
// action, M6-10).
//
// Scope is tenant-wide on purpose: a run acts at every Location its trigger fires for, so a publisher who holds a
// permission at one Location only would gain reach they do not have. This reads 05d 135 strictly; it is a reading of
// the accepted rule, not a new decision.
import type { TenantTx } from '../db/index.ts';
import { catalogueFor, catalogueId, type FieldDefinition, getFieldDefinition } from '../fields/index.ts';
import { ProblemError } from '../http/problems.ts';
import type { Access, Actor } from '../policy/index.ts';
import {
  type ConditionStep,
  needsOperand,
  OPERATORS_BY_TYPE,
  operandError,
  parseFieldRef,
} from './conditions.ts';
import type { AutomationRegistry } from './registry.ts';
import { allStepsOf } from './setups.ts';

/** A stored step as these checks read it; every step and condition of every Setup comes through `allStepsOf`. */
type CheckedStep = { type: string; action?: string; params?: Record<string, string> };

/** The distinct permissions the actions a definition uses declare, in a stable order. */
export function permissionsNeeded(definition: unknown, automation: AutomationRegistry): string[] {
  const needed = new Set<string>();
  const byName = new Map(automation.actions().map((a) => [a.name, a]));
  for (const step of allStepsOf<CheckedStep>(definition)) {
    if (step.type !== 'action' || step.action === undefined) continue;
    // a step names an action KIND (engine.ts Step); every registered action of that kind contributes
    for (const a of byName.values()) if (a.kind === step.action) for (const p of a.permissions) needed.add(p);
  }
  return [...needed].sort();
}

/**
 * Operator support Memberships are read-only and cannot publish, pause, resume or archive (PADR-023, `05d` 136), even
 * if a role gave them the permission. Only a staff Membership acts on workflows. A service client is not an operator.
 */
export async function assertNotOperator(tx: TenantTx, actor: Actor): Promise<void> {
  if (actor.kind !== 'membership') return;
  const m = await tx.db
    .selectFrom('iam.membership')
    .select('kind')
    .where('id', '=', actor.id)
    .executeTakeFirst();
  // an unknown Membership (not visible in this tenant) is refused the same way: fail closed
  if (!m || m.kind === 'operator') throw new ProblemError('forbidden');
}

/**
 * Refuses with 403 `forbidden` unless the publisher holds every permission the workflow's actions need, tenant-wide.
 * The answer names no permission to the caller (the same 403 as any other forbidden). A refused publish writes no
 * audit row today (only a publish that happens is audited, `05d` 138); UI1 records the same gap for denied escalations.
 */
export async function assertPublisherMayPublish(
  tx: TenantTx,
  access: Access,
  actor: Actor,
  definition: { triggerFilter?: { changedField: string } },
  automation: AutomationRegistry,
  triggerEvent: string,
): Promise<void> {
  await assertNotOperator(tx, actor);
  for (const permission of permissionsNeeded(definition, automation)) {
    if (!(await access.can(permission))) throw new ProblemError('forbidden');
  }
  await assertConditionsPublishable(tx, access, definition, automation, triggerEvent);
  await assertAnchorsPublishable(tx, access, definition, automation, triggerEvent);
  await assertTriggerFilterPublishable(tx, access, definition, automation, triggerEvent);
  await assertActionParamsPublishable(tx, definition, automation);
}

/**
 * The field a trigger filter names (M9-02, "only when field X changed") must be one the publisher may name, by the
 * SAME rule as a condition's or an anchor's field (`publishableField`): of the trigger's own record type, there and
 * active, readable by the publisher tenant-wide. A field the publisher cannot read, one that is not there, an archived
 * one and another tenant's all answer `unknown_field`. An index is not needed: the filter matches the event's list of
 * changed field ids and never reads a value. Checked again at every publish and resume.
 */
export async function assertTriggerFilterPublishable(
  tx: TenantTx,
  access: Access,
  definition: { triggerFilter?: { changedField: string } },
  automation: AutomationRegistry,
  triggerEvent: string,
): Promise<void> {
  const ref = definition.triggerFilter?.changedField;
  if (ref === undefined) return;
  const trigger = automation.triggers().find((t) => t.eventType === triggerEvent);
  const def = await publishableField(tx, access, ref, trigger?.entityType);
  // `not_indexed` is accepted here, which is safe ONLY because `publishableField` checks readability BEFORE the index:
  // a field the publisher cannot read answers `unknown_field` first. Keep that order.
  if (def === 'wrong_entity' || def === 'unknown_field')
    throw new ProblemError('bad_request', { errors: [{ field: 'triggerFilter.changedField', code: def }] });
}

/**
 * Every date field a wait is anchored on (M9-01) must be one the publisher may name, by the SAME rule as a field
 * condition: a field of the trigger's own record type that exists and is active, the publisher can read, and that has
 * an index to read; and, for an anchor, a `datetime`. A field the publisher cannot read, one that does not exist and
 * another tenant's field (not visible in this tenant's transaction) all get `unknown_field`, so the answer never
 * confirms a field is there. Checked again at every publish and resume.
 */
export async function assertAnchorsPublishable(
  tx: TenantTx,
  access: Access,
  definition: unknown,
  automation: AutomationRegistry,
  triggerEvent: string,
): Promise<void> {
  const bad = (code: string): never => {
    throw new ProblemError('bad_request', { errors: [{ field: 'steps.anchor', code }] });
  };
  const trigger = automation.triggers().find((t) => t.eventType === triggerEvent);
  for (const raw of allStepsOf<CheckedStep>(definition)) {
    if (raw.type !== 'wait_anchor') continue;
    const anchor = (raw as { anchor?: unknown }).anchor;
    const ref = typeof anchor === 'string' ? parseFieldRef(anchor) : null;
    if (!ref) continue; // a record-time anchor (`booking.starts_at` ...): the shape check already judged it
    const def = await publishableField(tx, access, anchor as string, trigger?.entityType);
    if (typeof def === 'string') return bad(def);
    if (def.type !== 'datetime') bad('not_datetime');
  }
}

/**
 * The one publish-time rule for a field a definition names (a condition's or an anchor's): of the trigger's own record
 * type, there and active, readable by the publisher tenant-wide, with an index to read. The error code otherwise; a
 * field the publisher cannot read and one that is not there answer alike (`unknown_field`).
 */
async function publishableField(
  tx: TenantTx,
  access: Access,
  fieldRef: string,
  triggerEntity: string | undefined,
): Promise<FieldDefinition | 'wrong_entity' | 'unknown_field' | 'not_indexed'> {
  const ref = parseFieldRef(fieldRef);
  if (!ref || triggerEntity === undefined || ref.entityType !== triggerEntity) return 'wrong_entity';
  const def = await getFieldDefinition(tx, ref.definitionId);
  if (!def || def.entityType !== ref.entityType || def.status !== 'active') return 'unknown_field';
  const catalogue = await catalogueFor(tx, access.catalogue, ref.entityType);
  if (!catalogue.canRead(await access.grants(), catalogueId(def))) return 'unknown_field';
  if (!def.filterable && !def.unique) return 'not_indexed';
  return def;
}

/**
 * The action params a step names must still be there at publish time (M6-10 slice 3): `checkParams` saw the shape,
 * this asks the database. A tag that was retired or deleted since the draft was written refuses the publish instead
 * of going live and stopping on every run. Checked again at every publish and resume, like the conditions.
 */
export async function assertActionParamsPublishable(
  tx: TenantTx,
  definition: unknown,
  automation: AutomationRegistry,
): Promise<void> {
  for (const step of allStepsOf<CheckedStep>(definition)) {
    if (step.type !== 'action' || step.action === undefined) continue;
    for (const def of automation.actions().filter((a) => a.kind === step.action)) {
      const why = await def.checkParamsLive?.(tx, step.params ?? {});
      if (why) throw new ProblemError('bad_request', { errors: [{ field: 'steps.params', code: why }] });
    }
  }
}

/**
 * Every condition must be one the publisher may set (PADR-051 `05d` 135, 90). For a field condition: it is a field of the
 * trigger's own record type, it exists and is active, it has an index to read (filterable or unique), THE PUBLISHER CAN
 * READ IT (tenant-wide, the same strict reading as the action permissions), the operator is one its type offers, and the
 * operand fits. A field the publisher cannot read, and one that does not exist, get the SAME answer (`unknown_field`):
 * the error never confirms that a field the person may not see is there. Checked again at every publish and resume.
 */
export async function assertConditionsPublishable(
  tx: TenantTx,
  access: Access,
  definition: unknown,
  automation: AutomationRegistry,
  triggerEvent: string,
): Promise<void> {
  const bad = (code: string): never => {
    throw new ProblemError('bad_request', { errors: [{ field: 'steps.condition', code }] });
  };
  const trigger = automation.triggers().find((t) => t.eventType === triggerEvent);
  // the conditions of every Setup and the condition steps alike (M16-08a1): the same field, tag and rights rules
  for (const raw of allStepsOf<CheckedStep>(definition)) {
    if (raw.type !== 'condition') continue;
    const step = raw as ConditionStep;
    if (step.kind === 'business_hours') {
      if (trigger?.entityType !== 'booking') bad('not_available'); // only a booking has a Location here
      continue;
    }
    if (step.kind === 'contact_tag') {
      // A tag condition is only offered where a contact can be reached from the trigger's record, and only while the
      // tag is still in use. A tag retired or deleted since the draft was written refuses the publish here instead of
      // going live and blocking every run (PADR-086 point 7). Unwired port: the condition cannot be published at all.
      const port = automation.contactTags();
      if (!port || !trigger || !port.entityTypes.includes(trigger.entityType)) bad('not_available');
      // the same answer for a tag that is not there and one that is retired: it never says which
      const tag = await port?.definition(tx, step.tag);
      if (!tag || tag.retired) bad('unknown_tag');
      continue;
    }
    if (step.kind === 'visit') {
      // offered only where a Contact can be reached from the trigger's record (M6-04b); an unwired port: never
      const port = automation.visits();
      if (!port || !trigger || !port.entityTypes.includes(trigger.entityType)) bad('not_available');
      continue;
    }
    const def = await publishableField(tx, access, step.field, trigger?.entityType);
    if (typeof def === 'string') return bad(def);
    if (!OPERATORS_BY_TYPE[def.type].includes(step.op)) bad('operator_not_allowed');
    if (needsOperand(step.op) && operandError(def.type, step.value, def.options) !== null)
      bad('value_invalid');
  }
}
