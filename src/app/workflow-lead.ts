// Automation actions that change a lead (M16-08c part 1; PADR-051, PADR-101 and its amendment for this task): set a custom
// field to a chosen or typed value, set the stage, set the Location. Assigning a named person is in workflow-assign.ts, beside
// "by role". The composition root joins the engine to the Inquiry module here, in the API (publish checks) and the worker
// (the runs) alike, so neither has to know the other.
//
// One order for every action (plan section 2):
//  1. lock the Contact and the lead (`lockInquiryForChange`), then read: what is decided on cannot change before the write;
//  2. check the target again: still there, not retired, still an ordinary field;
//  3. a lead that already has the value answers `done` and nothing is written (a run held at a later step must not set a
//     stage again after staff moved it on, and a repeated step writes once);
//  4. write through the module's own command (`updateInquiry`, `moveStage`) inside a savepoint, with origin `automation`, the
//     run's chain depth + 1 and the trigger event as the cause. A unique value another lead holds cannot break the run.
// Part 2, paths: `from: 'path'` with `path: '{{lead....}}'` copies a value of the lead (lead-paths.ts in the Inquiry module),
// read after the lock and checked against the list again at every run, with no grants: nothing found is `skipped:
// no_value` and the field stays; a value that does not fit is `skipped: value_does_not_fit`, counted on the notice once a
// day. An unknown path, one to a field with a special right and a misspelt one get the SAME warning (`path_unknown`), so no
// one learns that a hidden field is there; publishing goes on. The look-alike check never runs on a copied value (`fbc`
// holds digit chains), only on the path the author typed.
// Results: `done`; `skipped` (the run goes on) for a value that does not fit, a duplicate, a closed lead, a filled field;
// `blocked` (the Setup blocks, one notice a day, the next Setup goes on) for a target that is gone; `stopped: record_gone`
// for a lead or Contact merged away or erased. Codes and ids only: no value goes to history, audit, logs or notices.
import { type ContactRecord, lockContactShared } from '../modules/contact/index.ts';
import {
  type InquiryCtx,
  type InquiryRecord,
  isPersonalUrlName,
  type LeadPathType,
  leadPathsFor,
  lockInquiryForChange,
  moveStage,
  parseLeadPath,
  readLeadPath,
  updateInquiry,
} from '../modules/inquiry/index.ts';
import { parseFieldRef, type RecordUse } from '../platform/automation/conditions.ts';
import type { ActionRequest, EngineNotify } from '../platform/automation/engine.ts';
import type { ActionPublisher, ActionResult, AutomationRegistry } from '../platform/automation/registry.ts';
import { typedValueError } from '../platform/automation/typed-value.ts';
import type { Clock } from '../platform/clock/index.ts';
import { type TenantTx, withSavepoint } from '../platform/db/index.ts';
import type { EventBus } from '../platform/events/index.ts';
import { fitValue, settableProblem } from '../platform/fields/fit.ts';
import {
  catalogueFor,
  catalogueId,
  type FieldDefinition,
  FieldRejected,
  getFieldDefinition,
  typed,
} from '../platform/fields/index.ts';
import { ProblemError } from '../platform/http/problems.ts';
import { isUuid } from '../platform/ids.ts';
import { looksPersonal } from '../platform/look-alike.ts';
import { createAccess, Grants, type PermissionCatalogue } from '../platform/policy/index.ts';
import type { Reporting } from '../platform/reporting/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

const DAY = 86_400_000;
const DAY_KEY = (d: Date) => d.toISOString().slice(0, 10);

/** The run history codes of these actions (plain words for each in the automation screens). */
export const LEAD_ACTION_CODES = {
  noValue: 'no_value',
  doesNotFit: 'value_does_not_fit',
  duplicate: 'value_duplicate',
  closed: 'record_closed',
  filled: 'field_filled',
  gone: 'record_gone',
  blockedStage: 'blocked_stage',
  blockedLostReason: 'blocked_lost_reason',
  blockedLocation: 'blocked_location',
  blockedField: 'blocked_target_field',
  blockedOption: 'blocked_option',
} as const;

export interface WorkflowLeadDeps {
  clock: Clock;
  registry: WorkRegistry;
  bus: EventBus;
  reporting: Reporting;
  /** the one permission catalogue: the field catalogue of a write is built from it */
  permissions: PermissionCatalogue;
  /**
   * The engine's notice port (the administrators' Task list): a value that does not fit is counted there once a day per
   * automation, so a skip is never silent. Unwired (a test), the run history line is still written.
   */
  notify?: EngineNotify;
}

// ---- params, as stored in the definition (checked without the database) --------------------------------------------

const only = (p: Readonly<Record<string, string>>, keys: readonly string[]): string | null => {
  for (const k of Object.keys(p)) if (!keys.includes(k)) return 'param_unknown';
  return null;
};

export function checkFieldParams(p: Readonly<Record<string, string>>): string | null {
  const ref = p.field ? parseFieldRef(p.field) : null;
  if (ref?.entityType !== 'inquiry') return 'field_required';
  if (p.from !== undefined && p.from !== 'value' && p.from !== 'path') return 'from_invalid';
  if (p.if_filled !== undefined && p.if_filled !== 'replace' && p.if_filled !== 'keep')
    return 'if_filled_invalid';
  if (p.from === 'path') {
    if (p.path === undefined) return 'path_required';
    // the whole value is ONE path: text around it, two paths together or a formula is refused (an unknown one only warns)
    if (parseLeadPath(p.path) === null) return 'path_invalid';
    return only(p, ['field', 'from', 'path', 'if_filled']);
  }
  if (p.value === undefined) return 'value_required';
  return only(p, ['field', 'from', 'value', 'if_filled']);
}

/**
 * M16-08d B6: what a "set a lead field" step names, for the "used by" warning: the field (by its definition id), an option
 * (a uuid value, for a choice field), and the URL name of a path to a visit value (`lead.utm_params.<name>`,
 * `lead.first_utm_params.<name>`).
 */
function fieldUses(p: Readonly<Record<string, string>>): RecordUse[] {
  const out: RecordUse[] = [];
  const ref = p.field ? parseFieldRef(p.field) : null;
  if (ref) out.push({ kind: 'field', id: ref.definitionId });
  if (p.from === 'path' && p.path !== undefined) {
    const m = /^lead\.(?:first_)?utm_params\.([a-z][a-z0-9_]{0,63})$/.exec(parseLeadPath(p.path) ?? '');
    if (m) out.push({ kind: 'url_name', id: m[1] as string });
  } else if (p.value !== undefined && isUuid(p.value))
    out.push({ kind: 'option', id: p.value.toLowerCase() });
  return out;
}

export function checkStageParams(p: Readonly<Record<string, string>>): string | null {
  if (!p.stage_id || !isUuid(p.stage_id)) return 'stage_required';
  if (p.lost_reason_id !== undefined && !isUuid(p.lost_reason_id)) return 'lost_reason_invalid';
  if (p.if_closed !== undefined && p.if_closed !== 'leave' && p.if_closed !== 'move')
    return 'if_closed_invalid';
  return only(p, ['stage_id', 'lost_reason_id', 'if_closed']);
}

export function checkLocationParams(p: Readonly<Record<string, string>>): string | null {
  if (!p.location_id || !isUuid(p.location_id)) return 'location_required';
  return only(p, ['location_id']);
}

// ---- targets, read in the tenant's transaction (RLS: another tenant's id is simply not there) ----------------------

/** Why a custom field of a lead cannot be set by an automation, or null (the one rule: `settableProblem`). */
function targetFieldProblem(def: FieldDefinition | undefined): 'missing' | 'not_allowed' | 'external' | null {
  if (def?.entityType !== 'inquiry') return 'missing';
  return settableProblem(def);
}

/** The field a step names, as the publisher may see it: `unknown_field` alike for missing, hidden and another tenant's. */
async function publishableTarget(
  tx: TenantTx,
  params: Readonly<Record<string, string>>,
  publisher: ActionPublisher,
): Promise<FieldDefinition | string> {
  const ref = params.field ? parseFieldRef(params.field) : null;
  if (ref?.entityType !== 'inquiry') return 'field_required';
  if (publisher.entityType !== undefined && publisher.entityType !== 'inquiry') return 'wrong_entity';
  const def = await getFieldDefinition(tx, ref.definitionId);
  const problem = targetFieldProblem(def);
  if (problem === 'missing' || !def) return 'unknown_field';
  // the ONE field-visibility point: readable by the publisher, tenant-wide (a field with a special right needs that right)
  const catalogue = await catalogueFor(tx, publisher.access.catalogue, 'inquiry');
  if (!catalogue.canRead(await publisher.access.grants(), catalogueId(def))) return 'unknown_field';
  if (problem === 'not_allowed') return 'field_not_allowed';
  if (problem === 'external') return 'field_external';
  return def;
}

/**
 * What is wrong with the typed value for this field, or null. It must fit the type AND pass the field's own rules
 * (`typed()`: its length, minimum and maximum, an option still in use), so publishing refuses what every run would skip.
 * Text must not look like a phone number or an e-mail, and a number not like a phone number: a whole part of 9 or more
 * digits (the one look-alike helper). A date or a choice id cannot hold one.
 */
function valueProblem(def: FieldDefinition, value: string | undefined): string | null {
  if (value === undefined) return 'value_required';
  if (def.type === 'text' || def.type === 'number') {
    // a number field: only a whole part of 9 or more digits looks like a phone number (an amount of 1500000 is fine)
    const why = typedValueError(value, { numberField: def.type === 'number' });
    if (why) return why;
  }
  // the day of a date is written as it is; no time zone is needed for a chosen or typed value
  const fit = fitValue(def, value, 'UTC', 'value');
  if (!fit.ok) return 'value_does_not_fit';
  try {
    typed(def, fit.value);
  } catch (e) {
    if (e instanceof FieldRejected) return 'value_does_not_fit';
    throw e;
  }
  return null;
}

/** The paths this publisher may see (`leadPathsFor`), with their grants through the one permission point. */
async function publisherPaths(tx: TenantTx, publisher: ActionPublisher) {
  return leadPathsFor(tx, {
    grants: await publisher.access.grants(),
    permissions: publisher.access.catalogue,
  });
}

/**
 * A path the author typed that is NOT one of the paths this publisher may see, and that looks like a phone number or an
 * e-mail, is refused (`value_personal`): it would be a person's data in a definition. Any other unknown path only warns.
 */
async function pathProblem(
  tx: TenantTx,
  params: Readonly<Record<string, string>>,
  publisher: ActionPublisher,
): Promise<string | null> {
  const inner = parseLeadPath(params.path ?? '');
  if (inner === null) return 'path_invalid';
  if ((await publisherPaths(tx, publisher)).some((x) => x.path === `{{${inner}}}`)) return null;
  return looksPersonal(inner) ? 'value_personal' : null;
}

async function checkFieldLive(
  tx: TenantTx,
  params: Readonly<Record<string, string>>,
  publisher: ActionPublisher,
): Promise<string | null> {
  const def = await publishableTarget(tx, params, publisher);
  if (typeof def === 'string') return def;
  if (params.from === 'path') return pathProblem(tx, params, publisher);
  // the same one answer as at draft time: the publish check never says more about a value than the draft check
  return valueProblem(def, params.value) === null ? null : 'value_not_allowed';
}

/**
 * At every draft save (08b's rule for a typed value): the value is held in a definition every holder of `workflows.view`
 * can read. A target the author may not set answers with the publish codes (`unknown_field` alike for missing, hidden and
 * another tenant's, so the draft never says a field is there); a value that can never fit the field (a word for a number,
 * a date in another form) or that looks like a phone number or an e-mail answers ONE code, `value_not_allowed`.
 */
async function checkFieldDraft(
  tx: TenantTx,
  params: Readonly<Record<string, string>>,
  publisher: ActionPublisher,
): Promise<string | null> {
  if (params.from === 'path') {
    if (params.path === undefined) return null;
    const def = await publishableTarget(tx, params, publisher);
    if (typeof def === 'string') return def;
    return pathProblem(tx, params, publisher);
  }
  if (params.value === undefined) return null;
  const def = await publishableTarget(tx, params, publisher);
  if (typeof def === 'string') return def;
  return valueProblem(def, params.value) === null ? null : 'value_not_allowed';
}

/**
 * Whether a value of this path type can NEVER fit this field (a warning at save, plan point 7): a yes/no or a date into a
 * number, a date or a number into a yes/no or an instant ... Text may hold anything, so a text path or target never warns.
 */
function neverFits(target: FieldDefinition['type'], source: LeadPathType): boolean {
  if (target === 'text' || target === 'choice' || source === 'text') return false;
  if (target === source) return false;
  if (target === 'boolean') return source !== 'number'; // 1 and 0 are yes and no
  if (target === 'date') return source !== 'datetime'; // an instant is the day at the lead's Location
  return true;
}

/** The warnings of a path at its row: codes only, the same words for unknown and not allowed. */
async function pathWarnings(
  tx: TenantTx,
  def: FieldDefinition,
  params: Readonly<Record<string, string>>,
  publisher: ActionPublisher,
): Promise<{ field: string; code: string }[]> {
  const inner = parseLeadPath(params.path ?? '');
  if (inner === null) return []; // refused by the shape check
  const url = /^lead\.(?:first_)?utm_params\.(.+)$/.exec(inner);
  // a name that usually carries a person is never listed and never read; said as such, it tells nothing hidden
  if (url && isPersonalUrlName(url[1] as string)) return [{ field: 'path', code: 'path_personal' }];
  const found = (await publisherPaths(tx, publisher)).find((x) => x.path === `{{${inner}}}`);
  if (!found) return [{ field: 'path', code: 'path_unknown' }];
  const out: { field: string; code: string }[] = [];
  // a copied click id is an ordinary value of the business: the field keeps it after the click id's own 90 days
  if (found.group === 'click_id') out.push({ field: 'path', code: 'path_click_id_kept' });
  if (neverFits(def.type, found.type)) out.push({ field: 'path', code: 'path_never_fits' });
  return out;
}

async function fieldWarnings(
  tx: TenantTx,
  params: Readonly<Record<string, string>>,
  publisher: ActionPublisher,
): Promise<{ field: string; code: string }[]> {
  const def = await publishableTarget(tx, params, publisher);
  if (typeof def === 'string') return [];
  // a unique field can be set; a second lead with the same value is skipped (`value_duplicate`), never broken. `field`
  // names the field the step sets (its catalogue id, already in the definition), only when this viewer may read it
  const out = def.unique && params.field ? [{ field: params.field, code: 'unique_field' }] : [];
  if (params.from === 'path') out.push(...(await pathWarnings(tx, def, params, publisher)));
  return out;
}

type Stage = { id: string; category: 'open' | 'won' | 'lost'; retired_at: Date | null };

const readStage = (tx: TenantTx, id: string): Promise<Stage | undefined> =>
  tx.db
    .selectFrom('inquiry.stage')
    .select(['id', 'category', 'retired_at'])
    .where('id', '=', id)
    .executeTakeFirst() as Promise<Stage | undefined>;

const liveLostReason = async (tx: TenantTx, id: string): Promise<boolean> =>
  (await tx.db
    .selectFrom('inquiry.lost_reason')
    .select('id')
    .where('id', '=', id)
    .where('retired_at', 'is', null)
    .executeTakeFirst()) !== undefined;

const locationThere = async (tx: TenantTx, id: string): Promise<boolean> =>
  isUuid(id) &&
  (await tx.db.selectFrom('platform.location').select('id').where('id', '=', id).executeTakeFirst()) !==
    undefined;

/** The stage target, or the problem: unknown (also retired and another tenant's) and the lost-reason rules. */
async function stageProblem(
  tx: TenantTx,
  params: Readonly<Record<string, string>>,
): Promise<'stage' | 'lost_reason_required' | 'lost_reason' | 'lost_reason_not_allowed' | null> {
  const stage = isUuid(params.stage_id ?? '') ? await readStage(tx, params.stage_id as string) : undefined;
  if (!stage || stage.retired_at !== null) return 'stage';
  const reason = params.lost_reason_id;
  if (stage.category === 'lost') {
    if (reason === undefined) return 'lost_reason_required';
    if (!(await liveLostReason(tx, reason))) return 'lost_reason';
  } else if (reason !== undefined) return 'lost_reason_not_allowed';
  return null;
}

async function checkStageLive(
  tx: TenantTx,
  params: Readonly<Record<string, string>>,
): Promise<string | null> {
  const why = await stageProblem(tx, params);
  if (why === 'stage') return 'unknown_stage';
  if (why === 'lost_reason') return 'unknown_lost_reason';
  return why;
}

async function checkLocationLive(
  tx: TenantTx,
  params: Readonly<Record<string, string>>,
): Promise<string | null> {
  return (await locationThere(tx, params.location_id ?? '')) ? null : 'unknown_location';
}

// ---- the runs -------------------------------------------------------------------------------------------------------

/** The Inquiry context of an action: origin `automation`, the run's depth + 1, the trigger event as the cause. */
export function automationInquiryCtx(
  tx: TenantTx,
  deps: Pick<WorkflowLeadDeps, 'clock' | 'registry' | 'bus' | 'reporting'>,
  req: ActionRequest,
): InquiryCtx {
  return {
    tx,
    clock: deps.clock,
    registry: deps.registry,
    actor: { actorType: 'automation', actorId: req.run.workflowId, correlationId: req.run.correlationId },
    origin: 'automation',
    bus: deps.bus,
    reporting: deps.reporting,
    chainDepth: req.run.chainDepth + 1,
    causationId: req.run.triggerEventId,
  };
}

const GONE_CODES: readonly string[] = ['not_found', 'record_merged', 'record_erased'];

/** PostgreSQL's "lock not available", the answer of a NOWAIT lock that another transaction holds. */
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Locks the lead for the action and reads it. Lock order (review D): the timer holds the run's row and an erasure takes the
 * Contact and then the runs, so the Contact is taken WITHOUT waiting, inside a savepoint: held by an erasure or a merge,
 * the action answers `'busy'`, nothing is written and the step is tried again in a few seconds - the erasure goes on and
 * ends the run (`record_erased`). A lead or Contact that was merged away or erased ends the run (`record_gone`): the
 * erasure ended waiting runs already, this is the second net for a run a worker held at that moment.
 */
export async function lockLead(
  c: InquiryCtx,
  req: ActionRequest,
): Promise<InquiryRecord | { stopped: string } | 'busy'> {
  if (req.run.entityType !== 'inquiry') throw new Error('lead_action_unsupported_record');
  return withoutWaiting(c.tx, () => lockInquiryForChange(c, req.run.entityId, { noWait: true }));
}

/**
 * M16-08f F5: the same for an automation about a CONTACT: the Contact locked without waiting (`lockContactShared`, the
 * contact module's one lock), with the same answers: `'busy'` while an erasure or a merge holds it, `record_gone` when it was
 * merged away or erased (the run stops; it never follows a merge, so the survivor's own automations are the only ones).
 */
export async function lockContactRun(
  c: { tx: TenantTx; clock: Clock },
  req: ActionRequest,
): Promise<ContactRecord | { stopped: string } | 'busy'> {
  if (req.run.entityType !== 'contact') throw new Error('contact_action_unsupported_record');
  return withoutWaiting(c.tx, () => lockContactShared(c, req.run.entityId, { noWait: true }));
}

/** One answer for every no-wait lock of an action: held now -> `'busy'` (tried again), merged away or erased -> stop. */
async function withoutWaiting<T>(
  tx: TenantTx,
  lock: () => Promise<T>,
): Promise<T | { stopped: string } | 'busy'> {
  try {
    return await withSavepoint(tx, lock);
  } catch (e) {
    if ((e as { code?: unknown }).code === LOCK_NOT_AVAILABLE) return 'busy';
    if (e instanceof ProblemError && GONE_CODES.includes(e.code)) return { stopped: LEAD_ACTION_CODES.gone };
    throw e;
  }
}

/** The types whose stored text can differ from the step's value for the same value (a time zone, `1.0`, `TRUE`). */
const BY_CANONICAL: readonly string[] = ['number', 'boolean', 'date', 'datetime'];

/**
 * Whether the lead already has this value (review J): numbers, yes/no, dates and instants by their normal form (the same
 * one the field index uses), so `2026-12-24T09:00Z` and `2026-12-24T13:00+04:00` are one value; text and a choice id as
 * they are written (`Gold` and `gold` are two texts).
 */
function sameValue(def: FieldDefinition, current: unknown, next: string | number | boolean): boolean {
  if (current === undefined || current === null) return false;
  if (!BY_CANONICAL.includes(def.type)) return current === next;
  try {
    return typed(def, current).canonical === typed(def, next).canonical;
  } catch {
    return false; // a stored value that no longer fits is never "already so"
  }
}

/**
 * Review M: a field with a special right is written only while the person who published the version the run follows
 * still holds that right, tenant-wide, through the one permission point (their grants as they are now). A system publish
 * (no person) or a person who left holds nothing.
 */
async function publisherHolds(
  tx: TenantTx,
  deps: WorkflowLeadDeps,
  req: ActionRequest,
  permission: string,
): Promise<boolean> {
  const v = await tx.db
    .selectFrom('platform.workflow_version')
    .select('published_by')
    .where('workflow_id', '=', req.run.workflowId)
    .where('version', '=', req.run.workflowVersion)
    .executeTakeFirst();
  if (!v?.published_by) return false;
  const access = createAccess({
    tx,
    catalogue: deps.permissions,
    actor: { kind: 'membership', id: v.published_by },
    clock: deps.clock,
  });
  return (await access.grants()).has(permission);
}

function setFieldAction(deps: WorkflowLeadDeps) {
  return async (tx: TenantTx, req: ActionRequest): Promise<ActionResult> => {
    const ref = req.params.field ? parseFieldRef(req.params.field) : null;
    const byPath = req.params.from === 'path';
    const input = byPath ? req.params.path : req.params.value;
    if (!ref || input === undefined) throw new Error('lead_field_bad_params'); // publish refused this
    const c = automationInquiryCtx(tx, deps, req);
    const lead = await lockLead(c, req);
    if (lead === 'busy' || 'stopped' in lead) return lead;
    const def = await getFieldDefinition(tx, ref.definitionId);
    // archived, removed, made sensitive or health, taken over by another system since publishing: the Setup blocks
    if (targetFieldProblem(def) !== null || !def) return { blocked: LEAD_ACTION_CODES.blockedField };
    // a right on the field (also one added after publishing) that the publisher of this version does not hold: blocks
    if (def.permission !== null && !(await publisherHolds(tx, deps, req, def.permission)))
      return { blocked: LEAD_ACTION_CODES.blockedField };
    // a chosen option that was retired or removed is a target that is gone, like a retired stage (review Q)
    if (!byPath && def.type === 'choice' && !def.options.some((o) => o.id === input && !o.retired))
      return { blocked: LEAD_ACTION_CODES.blockedOption };
    // a path is read now, after the lock, with no grants: only what the list holds at this moment gives a value
    const value = byPath ? await readLeadPath(tx, lead, input, deps.permissions) : input;
    if (value === null) return { skipped: LEAD_ACTION_CODES.noValue }; // the field stays as it was
    const location = await tx.db
      .selectFrom('platform.location')
      .select('time_zone')
      .where('id', '=', lead.locationId)
      .executeTakeFirst();
    const fit = fitValue(def, value, location?.time_zone ?? 'UTC', byPath ? 'path' : 'value');
    if (!fit.ok) {
      await notFit(tx, deps, req);
      return { skipped: LEAD_ACTION_CODES.doesNotFit };
    }
    const current = lead.customValues?.[def.id];
    if (sameValue(def, current, fit.value)) return; // already so: done, nothing written
    if (current !== undefined && current !== null && req.params.if_filled === 'keep')
      return { skipped: LEAD_ACTION_CODES.filled };
    // the automation gets exactly the field's own right (if it has one), for this one write, through the one
    // field-visibility point; the publisher holds that right at publish, at every resume and (above) now
    const grants = new Grants(
      def.permission ? [{ permission: def.permission, scope: { type: 'tenant' } }] : [],
    );
    try {
      await withSavepoint(tx, async () => {
        await updateInquiry(c, lead.id, {
          custom: {
            changes: { [def.id]: fit.value },
            grants,
            catalogue: await catalogueFor(tx, deps.permissions, 'inquiry'),
          },
        });
      });
    } catch (e) {
      if (e instanceof FieldRejected) {
        if (e.code === 'duplicate_value') return { skipped: LEAD_ACTION_CODES.duplicate };
        if (e.code === 'invalid_value') {
          await notFit(tx, deps, req);
          return { skipped: LEAD_ACTION_CODES.doesNotFit };
        }
        if (e.code === 'field_archived' || e.code === 'unknown_field')
          return { blocked: LEAD_ACTION_CODES.blockedField };
      }
      if (
        e instanceof ProblemError &&
        (e.code === 'field_not_permitted' || e.code === 'field_owned_by_external_system')
      )
        return { blocked: LEAD_ACTION_CODES.blockedField };
      throw e;
    }
  };
}

/** A value that does not fit is counted once a day per automation on the administrators' Task list (codes only). */
async function notFit(tx: TenantTx, deps: WorkflowLeadDeps, req: ActionRequest): Promise<void> {
  await deps.notify?.(tx, {
    code: 'automation.value_does_not_fit',
    workflowId: req.run.workflowId,
    runId: req.run.id,
    correlationId: req.run.correlationId,
    key: `wf_value_not_fit:${req.run.workflowId}:${DAY_KEY(deps.clock.now())}`,
    data: { reason: LEAD_ACTION_CODES.doesNotFit },
  });
}

function setStageAction(deps: WorkflowLeadDeps) {
  return async (tx: TenantTx, req: ActionRequest): Promise<ActionResult> => {
    const stageId = req.params.stage_id;
    if (!stageId || !isUuid(stageId)) throw new Error('lead_stage_bad_params'); // publish refused this
    const c = automationInquiryCtx(tx, deps, req);
    const lead = await lockLead(c, req);
    if (lead === 'busy' || 'stopped' in lead) return lead;
    const why = await stageProblem(tx, req.params);
    if (why === 'stage') return { blocked: LEAD_ACTION_CODES.blockedStage };
    if (why !== null) return { blocked: LEAD_ACTION_CODES.blockedLostReason };
    if (lead.stageId === stageId) return; // already so: done, no history row, no event
    // a won or lost lead is left alone unless the step says "also closed leads": a late step never reopens a customer
    if (lead.outcome !== 'open' && req.params.if_closed !== 'move')
      return { skipped: LEAD_ACTION_CODES.closed };
    try {
      await withSavepoint(tx, () =>
        moveStage(c, lead.id, {
          stageId,
          lostReasonId: req.params.lost_reason_id ?? null,
          automation: { workflowId: req.run.workflowId, workflowVersion: req.run.workflowVersion },
        }),
      );
    } catch (e) {
      if (e instanceof ProblemError && e.code === 'inquiry_stage_retired')
        return { blocked: LEAD_ACTION_CODES.blockedStage };
      if (
        e instanceof ProblemError &&
        (e.code === 'lost_reason_required' || e.code === 'lost_reason_not_allowed')
      )
        return { blocked: LEAD_ACTION_CODES.blockedLostReason };
      throw e;
    }
  };
}

function setLocationAction(deps: WorkflowLeadDeps) {
  return async (tx: TenantTx, req: ActionRequest): Promise<ActionResult> => {
    const locationId = req.params.location_id;
    if (!locationId || !isUuid(locationId)) throw new Error('lead_location_bad_params'); // publish refused this
    const c = automationInquiryCtx(tx, deps, req);
    const lead = await lockLead(c, req);
    if (lead === 'busy' || 'stopped' in lead) return lead;
    // a Location has no "closed" state: one that is not there (removed, another tenant's) blocks the Setup
    if (!(await locationThere(tx, locationId))) return { blocked: LEAD_ACTION_CODES.blockedLocation };
    if (lead.locationId === locationId) return; // already so
    // the lead is read at its new Location from now on: a person without access there no longer sees it
    await withSavepoint(tx, () => updateInquiry(c, lead.id, { locationId }));
  };
}

export function registerWorkflowLead(
  automation: AutomationRegistry,
  deps: WorkflowLeadDeps,
): AutomationRegistry {
  const common = {
    module: 'workflows',
    guards: ['contact_not_merging'],
    expiry: { dropAfterMs: DAY },
    idempotencyKey: 'run_step_anchor' as const,
    pool: 'b' as const,
    writesVia: 'inquiries',
    permissions: ['inquiries.manage'],
    entityTypes: ['inquiry'],
  };
  automation.registerAction({
    ...common,
    name: 'set_lead_field',
    kind: 'change_field',
    usesOf: fieldUses,
    // published only when a value really changed; the cycle check sees it
    emits: ['inquiry.field_changed'],
    checkParams: checkFieldParams,
    checkParamsLive: checkFieldLive,
    checkDraft: checkFieldDraft,
    warningsOf: fieldWarnings,
  });
  automation.registerAction({
    ...common,
    name: 'set_lead_stage',
    kind: 'change_stage',
    usesOf: (p) =>
      p.stage_id && isUuid(p.stage_id) ? [{ kind: 'stage', id: p.stage_id.toLowerCase() }] : [],
    emits: ['inquiry.stage_changed'],
    checkParams: checkStageParams,
    checkParamsLive: checkStageLive,
  });
  automation.registerAction({
    ...common,
    name: 'set_lead_location',
    kind: 'change_location',
    emits: [],
    noEmitReason:
      'a Location change records a change-feed entry and an audit row; the Inquiry module publishes no event for it',
    checkParams: checkLocationParams,
    checkParamsLive: checkLocationLive,
  });
  // the editor's list of paths, for the viewer (M16-08c part 2); the action reads a path itself, after the lock
  automation.registerRecordPaths({
    entityType: 'inquiry',
    paths: async (tx, access) =>
      leadPathsFor(tx, { grants: await access.grants(), permissions: access.catalogue }),
  });
  automation.registerActionImpl('change_field', setFieldAction(deps));
  automation.registerActionImpl('change_stage', setStageAction(deps));
  automation.registerActionImpl('change_location', setLocationAction(deps));
  return automation;
}
