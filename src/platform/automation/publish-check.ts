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
import type { Access, Actor, FieldCatalogue } from '../policy/index.ts';
import {
  type ConditionStep,
  factById,
  isPlainOperand,
  needsOperand,
  operandError,
  operatorsFor,
  parseFieldRef,
  type RecordFact,
  type RecordFactsPort,
  takesList,
} from './conditions.ts';
import type { ActionPublisher, AutomationRegistry } from './registry.ts';
import { allStepsOf, placedStepsOf, type Setup, setupsOf } from './setups.ts';
import { typedValueError } from './typed-value.ts';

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
  await assertActionParamsPublishable(tx, definition, automation, {
    access,
    entityType: automation.triggers().find((t) => t.eventType === triggerEvent)?.entityType,
    triggerEvent,
  });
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
  publisher: ActionPublisher,
): Promise<void> {
  // M16-08f: the longest the waits before a step can add up to, over the Setups in their order (a later Setup runs after
  // the earlier ones): a wait anchored on a record field has no bound
  let waitBeforeMs = 0;
  for (const setup of setupsOf<CheckedStep & { durationMs?: number; timeoutMs?: number }>(definition)) {
    for (const step of setup.steps) {
      if (step.type === 'wait') waitBeforeMs += step.durationMs ?? 0;
      else if (step.type === 'wait_event') waitBeforeMs += step.timeoutMs ?? 0;
      else if (step.type === 'wait_anchor') waitBeforeMs = Number.POSITIVE_INFINITY;
      if (step.type !== 'action' || step.action === undefined) continue;
      for (const def of automation.actions().filter((a) => a.kind === step.action)) {
        // M16-08c: with the publisher, so a target the publisher cannot read (a field with a right they lack) is refused
        const why = await def.checkParamsLive?.(tx, step.params ?? {}, { ...publisher, waitBeforeMs });
        if (why) throw new ProblemError('bad_request', { errors: [{ field: 'steps.params', code: why }] });
      }
    }
  }
}

/**
 * Every condition must be one the publisher may set (PADR-051 `05d` 135, 90). For a field condition: it is a field of the
 * trigger's own record type, it exists and is active, it has an index to read (filterable or unique), THE PUBLISHER CAN
 * READ IT (tenant-wide, the same strict reading as the action permissions), the operator is one its type and class
 * offer (`operatorsFor`), and the operand fits. A field the publisher cannot read, and one that does not exist, get the
 * SAME answer (`unknown_field`): the error never confirms that a field the person may not see is there. A `fact`
 * condition (M16-08b) is checked by the same rules against the facts its record type's port declares; a chosen stage,
 * person, source or Location that is retired, removed, another tenant's or missing answers `unknown_option` alike.
 * Checked again at every publish and resume.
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
  // what a definition may hold at all (typed values only on ordinary text), with the draft's one answer, first
  await assertTypedTextAllowed(tx, access, definition, automation);
  const trigger = automation.triggers().find((t) => t.eventType === triggerEvent);
  // the conditions of every Setup and the condition steps alike (M16-08a1): the same field, tag and rights rules
  for (const raw of allStepsOf<CheckedStep>(definition)) {
    if (raw.type !== 'condition') continue;
    const step = raw as ConditionStep;
    if (step.kind === 'business_hours') {
      // a booking has a Location; so does a record type whose facts port names one (a lead, M16-08b)
      const facts = trigger ? automation.recordFacts(trigger.entityType) : undefined;
      if (trigger?.entityType !== 'booking' && !facts?.locationFact) bad('not_available');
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
    if (step.kind === 'fact') {
      const fact = await publishableFact(tx, access, automation, step.fact, trigger?.entityType);
      if (typeof fact === 'string') return bad(fact);
      const f = fact.fact.field;
      const ops = operatorsFor(f.type, f.classification, fact.fact.presenceOnly === true);
      if (!ops.includes(step.op)) bad('operator_not_allowed');
      const why = await factOperandError(tx, fact.port, fact.fact, step);
      if (why) bad(why);
      continue;
    }
    const def = await publishableField(tx, access, step.field, trigger?.entityType);
    if (typeof def === 'string') return bad(def);
    if (!operatorsFor(def.type, def.classification).includes(step.op)) bad('operator_not_allowed');
    if (takesList(step.op)) {
      for (const v of step.values ?? [])
        if (operandError(def.type, v, def.options) !== null) bad('value_invalid');
    } else if (needsOperand(step.op)) {
      const why = operandError(def.type, step.value, def.options);
      // a typed value on a text field keeps its own code (a look-alike, too long), anything else is `value_invalid`
      if (why) bad(def.type === 'text' && why !== 'value_invalid' ? why : 'value_invalid');
    }
  }
}

/**
 * The one publish-time rule for a fact a condition names (M16-08b): the port of the trigger's own record type declares
 * it, and THE PUBLISHER CAN READ IT, through the same field catalogue as custom fields. A fact that is not declared, one
 * of a record type without a port and one the publisher cannot read all answer `unknown_field`.
 */
async function publishableFact(
  tx: TenantTx,
  access: Access,
  automation: AutomationRegistry,
  factId: string,
  triggerEntity: string | undefined,
): Promise<{ port: RecordFactsPort; fact: RecordFact } | 'wrong_entity' | 'unknown_field'> {
  if (triggerEntity === undefined || !factId.startsWith(`${triggerEntity}.`)) return 'wrong_entity';
  const port = automation.recordFacts(triggerEntity);
  if (!port) return 'unknown_field';
  const facts = await port.facts(tx);
  const fact = facts.find((f) => f.field.id === factId);
  if (!fact || fact.field.archived) return 'unknown_field';
  const catalogue = await catalogueFor(
    tx,
    access.catalogue,
    triggerEntity,
    facts.map((f) => f.field),
  );
  if (!catalogue.canRead(await access.grants(), factId)) return 'unknown_field';
  return { port, fact };
}

/** What is wrong with a fact condition's value or list at publish, or null. */
async function factOperandError(
  tx: TenantTx,
  port: RecordFactsPort,
  fact: RecordFact,
  step: Extract<ConditionStep, { kind: 'fact' }>,
): Promise<string | null> {
  if (!needsOperand(step.op)) return null;
  const operands: unknown[] = takesList(step.op) ? [...(step.values ?? [])] : [step.value];
  const type = fact.field.type;
  if (type === 'choice') {
    if (operands.some((v) => typeof v !== 'string')) return 'value_invalid';
    const ids = operands as string[];
    if (fact.options) return ids.every((v) => fact.options?.includes(v)) ? null : 'unknown_option';
    const live = await port.liveOptions(tx, fact.field.id, ids);
    return ids.every((v) => live.has(v)) ? null : 'unknown_option';
  }
  if (type === 'text') {
    for (const v of operands) {
      if (typeof v !== 'string') return 'value_invalid';
      const why = typedValueError(v, { plainNumbers: fact.plainNumbers === true });
      if (why) return why;
    }
    return null;
  }
  for (const v of operands) if (operandError(type, v, []) !== null) return 'value_invalid';
  return null;
}

/**
 * At draft time too (M16-08b): a TYPED value (a string that is not a date, an instant or an id) is allowed only on an
 * ordinary text custom field or on a declared text or choice fact. Everything else - a field that is missing, archived,
 * of another tenant, sensitive or health, or of another type, and a fact that is not declared - gets ONE answer,
 * `value_not_allowed`, so a draft can never hold a person's details typed against a field that does not take them.
 * The plain-digit rule is applied here with the target known: refused for a custom field, allowed where the fact says.
 * Rights are not checked here (that is the publish check's job); this only decides what a definition may hold.
 */
export async function assertTypedTextAllowed(
  tx: TenantTx,
  access: Access,
  definition: unknown,
  automation: AutomationRegistry,
): Promise<void> {
  const bad = (code: string): never => {
    throw new ProblemError('bad_request', { errors: [{ field: 'steps.condition', code }] });
  };
  // a field or fact the author may not read answers like a missing one: the draft never says it is there
  const catalogues = new Map<string, FieldCatalogue>();
  const readable = async (entity: string, id: string): Promise<boolean> => {
    let catalogue = catalogues.get(entity);
    if (!catalogue) {
      const port = automation.recordFacts(entity);
      const facts = port ? await port.facts(tx) : [];
      catalogue = await catalogueFor(
        tx,
        access.catalogue,
        entity,
        facts.map((f) => f.field),
      );
      catalogues.set(entity, catalogue);
    }
    return catalogue.canRead(await access.grants(), id);
  };
  for (const raw of allStepsOf<CheckedStep>(definition)) {
    if (raw.type !== 'condition') continue;
    const step = raw as ConditionStep;
    if (step.kind !== 'field' && step.kind !== 'fact') continue;
    const typed = [step.value, ...(step.values ?? [])].filter(
      (v): v is string => typeof v === 'string' && !isPlainOperand(v),
    );
    if (typed.length === 0) continue;
    let plainNumbers = false;
    if (step.kind === 'fact') {
      const entity = step.fact.split('.')[0] as string;
      const port = automation.recordFacts(entity);
      const fact = port ? await factById(tx, port, step.fact) : undefined;
      // text takes a typed value; a choice only one of its fixed codes (a choice of ids takes ids, never text)
      const ok =
        fact !== undefined &&
        !fact.presenceOnly &&
        (fact.field.type === 'text' ||
          (fact.field.type === 'choice' && typed.every((v) => fact.options?.includes(v) === true)));
      if (!ok || !(await readable(entity, step.fact))) bad('value_not_allowed');
      plainNumbers = fact?.plainNumbers === true;
    } else {
      const ref = parseFieldRef(step.field);
      const def = ref ? await getFieldDefinition(tx, ref.definitionId) : undefined;
      if (
        !ref ||
        !def ||
        def.entityType !== ref.entityType ||
        def.status !== 'active' ||
        def.type !== 'text' ||
        def.classification !== 'normal' ||
        !(await readable(ref.entityType, step.field))
      )
        bad('value_not_allowed');
    }
    for (const v of typed) {
      const why = typedValueError(v, { plainNumbers });
      if (why) bad(why);
    }
  }
}

/** One warning about a step that may still be published (M16-08c): the step's id, the param it is about, a code. */
export interface StepWarning {
  step_id: string;
  field: string;
  code: string;
}

/** A warning with where it stands (M16-08d): the Setup and the row by their ids. Codes only, never a value. */
export interface PlacedWarning {
  setupId: string;
  rowId: string;
  field: string;
  code: string;
}

/**
 * What the editor is told about a definition that may be published (a unique target field ...): codes only, never a
 * refusal. Read with the viewer's rights; a step the viewer cannot judge gives no warning (the publish check refuses it).
 */
export async function definitionWarnings(
  tx: TenantTx,
  access: Access,
  definition: unknown,
  automation: AutomationRegistry,
  triggerEvent: string,
): Promise<StepWarning[]> {
  const out: StepWarning[] = [];
  for (const w of await placedWarnings(tx, access, definition, automation, triggerEvent))
    if (!out.some((x) => x.step_id === w.rowId && x.field === w.field && x.code === w.code))
      out.push({ step_id: w.rowId, field: w.field, code: w.code });
  return out;
}

/**
 * The warnings of every row of every Setup, each with its Setup and row (M16-08d): what the actions say about their
 * params (`warningsOf`), and `plain_number` beside a plain run of digits typed into a condition on a URL value, which is
 * allowed there and would be refused as a phone number anywhere else (amendment 3 to PADR-101: the editor says so).
 * Only about a fact this viewer may read. Codes only, never a value.
 */
export async function placedWarnings(
  tx: TenantTx,
  access: Access,
  definition: unknown,
  automation: AutomationRegistry,
  triggerEvent: string,
): Promise<PlacedWarning[]> {
  const out: PlacedWarning[] = [];
  const setups = setupsOf(definition);
  const entityType = automation.triggers().find((t) => t.eventType === triggerEvent)?.entityType;
  const plainFacts = await plainNumberFacts(tx, access, automation, entityType);
  const add = (w: PlacedWarning) => {
    if (!out.some((x) => x.rowId === w.rowId && x.field === w.field && x.code === w.code)) out.push(w);
  };
  const timed = timedActions(definition);
  const looseSetups = setupsOf<LooseCondition>(definition);
  for (const placed of placedStepsOf<CheckedStep & { id?: string }>(definition)) {
    const raw = placed.step;
    const setupId = setups[placed.setupIndex]?.id;
    if (typeof raw.id !== 'string' || setupId === undefined) continue;
    const rowId = raw.id;
    if (raw.type === 'condition') {
      const step = raw as unknown as ConditionStep;
      if (step.kind !== 'fact' || !plainFacts.has(step.fact)) continue;
      const typed = [step.value, ...(step.values ?? [])].filter(
        (v): v is string => typeof v === 'string' && !isPlainOperand(v),
      );
      // allowed here (a URL value), refused as a phone number anywhere else: the editor puts a note beside it
      if (
        typed.some((v) => typedValueError(v, { plainNumbers: true }) === null && typedValueError(v) !== null)
      )
        add({ setupId, rowId, field: step.fact, code: 'plain_number' });
      continue;
    }
    if (raw.type !== 'action' || raw.action === undefined) continue;
    const earlier = earlierOf(timed, looseSetups, placed.setupIndex, rowId, raw.action);
    for (const def of automation.actions().filter((a) => a.kind === raw.action)) {
      for (const w of (await def.warningsOf?.(tx, raw.params ?? {}, {
        access,
        entityType,
        triggerEvent,
        earlier,
      })) ?? [])
        add({ setupId, rowId, field: w.field, code: w.code });
    }
  }
  return out;
}

/** An action step with when it runs: counted from the Setup's start or from a date a wait names; `base` null: not known. */
interface TimedAction {
  setupIndex: number;
  rowId: string;
  action: string;
  params: Readonly<Record<string, string>>;
  base: string | null;
  ms: number;
}
/** A stored step as the timing reads it (loosely: the shapes are judged by the publish check). */
type TimedStep = CheckedStep & { id?: unknown; durationMs?: unknown; offsetMs?: unknown; anchor?: unknown };
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * When each action of each Setup runs, as far as the definition tells it (M16-08f, box 643). The same rule as the builder's
 * own warning (`apps/web/src/screens/automations/model.ts`, `marketingSends`): a fixed wait adds its time, a wait on a date
 * counts from that date, and after a wait for an event the time is not known.
 */
function timedActions(definition: unknown): TimedAction[] {
  const out: TimedAction[] = [];
  setupsOf<TimedStep>(definition).forEach((setup, setupIndex) => {
    let base: string | null = 'start';
    let ms = 0;
    for (const step of setup.steps) {
      if (step.type === 'wait') ms += num(step.durationMs);
      else if (step.type === 'wait_anchor') {
        base = `anchor:${String(step.anchor)}`;
        ms = num(step.offsetMs);
      } else if (step.type === 'wait_event') base = null;
      else if (step.type === 'action' && typeof step.id === 'string' && typeof step.action === 'string')
        out.push({ setupIndex, rowId: step.id, action: step.action, params: step.params ?? {}, base, ms });
    }
  });
  return out;
}

type LooseCondition = {
  kind?: unknown;
  field?: unknown;
  fact?: unknown;
  op?: unknown;
  value?: unknown;
  values?: unknown;
};
const norm = (v: string): string => v.normalize('NFKC').trim().toLocaleLowerCase();

/** The values a condition accepts when it is an "is" or "is one of" on a field or fact, else null. */
function acceptedValues(c: LooseCondition): { target: string; values: Set<string> } | null {
  if (c.kind !== 'field' && c.kind !== 'fact') return null;
  const target = c.kind === 'field' ? c.field : c.fact;
  if (typeof target !== 'string') return null;
  if (c.op === 'eq' && typeof c.value === 'string' && c.value !== '')
    return { target, values: new Set([norm(c.value)]) };
  if (
    c.op === 'in' &&
    Array.isArray(c.values) &&
    c.values.length > 0 &&
    c.values.every((v) => typeof v === 'string')
  )
    return { target, values: new Set((c.values as string[]).map(norm)) };
  return null;
}

/**
 * Two Setups that can never both fit (the builder's `exclusiveSetups`): both need all their conditions, and one condition of
 * each names the same field with values that share nothing ("Source is Google", "Source is Facebook"). Only this clear case.
 */
function exclusiveSetups(
  a: Setup<LooseCondition> | undefined,
  b: Setup<LooseCondition> | undefined,
): boolean {
  if (!a || !b || a.mode !== 'all' || b.mode !== 'all') return false;
  for (const ca of a.conditions) {
    const x = acceptedValues(ca);
    if (!x) continue;
    for (const cb of b.conditions) {
      const y = acceptedValues(cb);
      if (y && y.target === x.target && ![...x.values].some((v) => y.values.has(v))) return true;
    }
  }
  return false;
}

/** The earlier actions of the same kind whose time to this one is known: same Setup, or a Setup that can fit too. */
function earlierOf(
  timed: readonly TimedAction[],
  setups: readonly Setup<LooseCondition>[],
  setupIndex: number,
  rowId: string,
  action: string,
): { rowId: string; params: Readonly<Record<string, string>>; gapMs: number }[] {
  const at = timed.findIndex((x) => x.setupIndex === setupIndex && x.rowId === rowId);
  const me = timed[at];
  if (!me || me.base === null) return [];
  return timed
    .slice(0, at)
    .filter((x) => x.action === action && x.base === me.base)
    .filter(
      (x) => x.setupIndex === me.setupIndex || !exclusiveSetups(setups[x.setupIndex], setups[me.setupIndex]),
    )
    .map((x) => ({ rowId: x.rowId, params: x.params, gapMs: Math.abs(me.ms - x.ms) }));
}

/** The facts of the trigger's record type where a plain run of digits may be typed, and this viewer may read. */
async function plainNumberFacts(
  tx: TenantTx,
  access: Access,
  automation: AutomationRegistry,
  entityType: string | undefined,
): Promise<ReadonlySet<string>> {
  const port = entityType === undefined ? undefined : automation.recordFacts(entityType);
  if (!port || entityType === undefined) return new Set();
  const facts = await port.facts(tx);
  const plain = facts.filter((f) => f.plainNumbers === true);
  if (plain.length === 0) return new Set();
  const catalogue = await catalogueFor(
    tx,
    access.catalogue,
    entityType,
    facts.map((f) => f.field),
  );
  const grants = await access.grants();
  return new Set(plain.filter((f) => catalogue.canRead(grants, f.field.id)).map((f) => f.field.id));
}

/**
 * M16-08c: at every DRAFT save, an action that holds a typed value (set a field) says itself what its value may be
 * (`ActionDef.checkDraft`; for a field the one answer `value_not_allowed`, 08b's rule). At publish the action's live check
 * answers instead, with the publish codes (`unknown_field` ...).
 */
export async function assertActionDraftAllowed(
  tx: TenantTx,
  access: Access,
  definition: unknown,
  automation: AutomationRegistry,
  triggerEvent: string,
): Promise<void> {
  const entityType = automation.triggers().find((t) => t.eventType === triggerEvent)?.entityType;
  for (const raw of allStepsOf<CheckedStep>(definition)) {
    if (raw.type !== 'action' || raw.action === undefined) continue;
    for (const def of automation.actions().filter((a) => a.kind === raw.action)) {
      const why = await def.checkDraft?.(tx, raw.params ?? {}, { access, entityType });
      if (why) throw new ProblemError('bad_request', { errors: [{ field: 'steps.params', code: why }] });
    }
  }
}
