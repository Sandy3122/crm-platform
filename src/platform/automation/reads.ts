// Reading workflows, their versions and their runs (M6-15). Reads only: every write goes through `lifecycle.ts`, so
// there is one place that checks the permissions, the escalation rule and the cycle check.
//
// What a read may carry (PADR-043, 044): ids, versions, codes, counts and times. Never a person's name, a phone, an
// e-mail or message text - a run is about a record, and the record's id is all a run says about the person.
// Row level security does the tenant filter: another tenant's id simply finds nothing, which the routes turn into the
// same 404 as an id that never existed.
import { sql, type TenantTx } from '../db/index.ts';
import { settableProblem } from '../fields/fit.ts';
import { catalogueFor, catalogueId, listFieldDefinitions, readableChoiceFields } from '../fields/index.ts';
import type { Access, FieldCatalogue } from '../policy/index.ts';
import {
  type ConditionStep,
  type FactChoice,
  type FieldOperator,
  operatorsFor,
  parseFieldRef,
} from './conditions.ts';
import type { ActionDef, AutomationRegistry, RecordPath, TriggerDef } from './registry.ts';
import { allStepsOf, OLD_FORM_SETUP_ID, setupsOf } from './setups.ts';
import { type Use, usesOf } from './uses.ts';

export type WorkflowStatus = 'draft' | 'active' | 'paused' | 'archived';
export type RunState = 'waiting' | 'completed' | 'exited' | 'dropped' | 'blocked';

export interface WorkflowSummary {
  id: string;
  name: string;
  status: WorkflowStatus;
  /** the live version a run uses; 0 for a workflow that was never published */
  version: number;
  triggerEvent: string;
  allowChained: boolean;
  pauseReason: string | null;
  createdAt: Date;
  /** whether there is a draft waiting to be published, and when it was last touched */
  hasDraft: boolean;
  draftUpdatedAt: Date | null;
  /**
   * Which notification type this workflow IS (M6-12), or null for an ordinary tenant workflow. A protected system
   * workflow is read like any other but can only be changed on the notification-type routes.
   */
  systemType: string | null;
}

export interface WorkflowDetail extends WorkflowSummary {
  /** the live definition a run follows; null while the workflow has never been published */
  definition: unknown;
  draft: { definition: unknown; triggerEvent: string; allowChained: boolean } | null;
}

export interface WorkflowVersionSummary {
  version: number;
  triggerEvent: string;
  allowChained: boolean;
  contentHash: string;
  publishedAt: Date;
  /** the Membership that published it, or null for a system publish; never a name */
  publishedBy: string | null;
}

export interface RunSummary {
  id: string;
  workflowId: string;
  workflowVersion: number;
  entityType: string;
  entityId: string;
  state: RunState;
  reason: string | null;
  stepIndex: number;
  origin: string;
  chainDepth: number;
  anchorValue: Date | null;
  deadline: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** M16-08a2: the Setup this run belongs to, by its id; null = the first Setup (a run made before 000084) or none */
  setupId: string | null;
}

export interface RunStepLine {
  stepId: string;
  outcomeCode: string;
  createdAt: Date;
}

const asDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));

const toSummary = (r: {
  id: string;
  name: string;
  status: WorkflowStatus;
  version: number;
  trigger_event: string;
  allow_chained: boolean;
  pause_reason: string | null;
  created_at: Date | string;
  draft_trigger_event: string | null;
  draft_updated_at: Date | string | null;
  system_type: string | null;
}): WorkflowSummary => ({
  id: r.id,
  name: r.name,
  status: r.status,
  version: r.version,
  triggerEvent: r.trigger_event,
  allowChained: r.allow_chained,
  pauseReason: r.pause_reason,
  createdAt: asDate(r.created_at),
  hasDraft: r.draft_trigger_event !== null,
  draftUpdatedAt: r.draft_updated_at === null ? null : asDate(r.draft_updated_at),
  systemType: r.system_type,
});

const SUMMARY_COLUMNS = [
  'id',
  'name',
  'status',
  'version',
  'trigger_event',
  'allow_chained',
  'pause_reason',
  'created_at',
  'draft_trigger_event',
  'draft_updated_at',
  'system_type',
] as const;

/** A page of this tenant's workflows in id order, newest id last (uuidv7, so id order is creation order). */
export async function listWorkflows(
  tx: TenantTx,
  q: { after?: string; limit: number; status?: WorkflowStatus },
): Promise<WorkflowSummary[]> {
  let query = tx.db
    .selectFrom('platform.workflow')
    .select([...SUMMARY_COLUMNS])
    .orderBy('id')
    .limit(q.limit);
  if (q.after) query = query.where('id', '>', q.after);
  if (q.status) query = query.where('status', '=', q.status);
  return (await query.execute()).map((r) => toSummary(r as Parameters<typeof toSummary>[0]));
}

export async function getWorkflow(tx: TenantTx, id: string): Promise<WorkflowDetail | undefined> {
  const r = await tx.db
    .selectFrom('platform.workflow')
    .select([...SUMMARY_COLUMNS, 'definition', 'draft_definition', 'draft_allow_chained'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!r) return undefined;
  const row = r as Parameters<typeof toSummary>[0] & {
    definition: unknown;
    draft_definition: unknown;
    draft_allow_chained: boolean | null;
  };
  return {
    ...toSummary(row),
    // version 0 means nothing was ever published: the live columns hold the placeholder a draft was created with
    definition: row.version === 0 ? null : row.definition,
    draft:
      row.draft_definition === null || r.draft_trigger_event === null
        ? null
        : {
            definition: row.draft_definition,
            triggerEvent: r.draft_trigger_event,
            allowChained: row.draft_allow_chained === true,
          },
  };
}

/** Every published version of one workflow, newest first. The definitions are not here: read one version for that. */
export async function listWorkflowVersions(
  tx: TenantTx,
  workflowId: string,
): Promise<WorkflowVersionSummary[]> {
  const rows = await tx.db
    .selectFrom('platform.workflow_version')
    .select(['version', 'trigger_event', 'allow_chained', 'content_hash', 'published_at', 'published_by'])
    .where('workflow_id', '=', workflowId)
    .orderBy('version', 'desc')
    .execute();
  return rows.map((r) => ({
    version: r.version,
    triggerEvent: r.trigger_event,
    allowChained: r.allow_chained,
    contentHash: r.content_hash,
    publishedAt: asDate(r.published_at as Date | string),
    publishedBy: r.published_by,
  }));
}

export async function getWorkflowVersion(
  tx: TenantTx,
  workflowId: string,
  version: number,
): Promise<(WorkflowVersionSummary & { definition: unknown }) | undefined> {
  const r = await tx.db
    .selectFrom('platform.workflow_version')
    .select([
      'version',
      'trigger_event',
      'allow_chained',
      'content_hash',
      'published_at',
      'published_by',
      'definition',
    ])
    .where('workflow_id', '=', workflowId)
    .where('version', '=', version)
    .executeTakeFirst();
  if (!r) return undefined;
  return {
    version: r.version,
    triggerEvent: r.trigger_event,
    allowChained: r.allow_chained,
    contentHash: r.content_hash,
    publishedAt: asDate(r.published_at as Date | string),
    publishedBy: r.published_by,
    definition: r.definition,
  };
}

/**
 * A page of runs, newest first (`created_at desc, id desc`), filtered by workflow, record or state. The cursor is the
 * last row's id: ids are uuidv7, so id order is creation order and one column is enough to page on.
 */
type RunQuery = ReturnType<typeof runSelect>;

const runSelect = (tx: TenantTx) =>
  tx.db
    .selectFrom('platform.workflow_run')
    .select([
      'id',
      'workflow_id',
      'workflow_version',
      'entity_type',
      'entity_id',
      'state',
      'reason',
      'step_index',
      'origin',
      'chain_depth',
      'anchor_value',
      'deadline',
      'created_at',
      'updated_at',
      'setup_id',
    ])
    // M15-DEL1 (PADR-107): a run of a deleted automation has no workflow id; it stays in the reports (by its name) only
    .where('workflow_id', 'is not', null);

async function runsWhere(tx: TenantTx, shape: (q: RunQuery) => RunQuery): Promise<RunSummary[]> {
  return (await shape(runSelect(tx)).execute()).map((r) => ({
    id: r.id,
    workflowId: r.workflow_id as string,
    workflowVersion: r.workflow_version,
    entityType: r.entity_type,
    entityId: r.entity_id,
    state: r.state,
    reason: r.reason,
    stepIndex: r.step_index,
    origin: r.origin,
    chainDepth: r.chain_depth,
    anchorValue: r.anchor_value === null ? null : asDate(r.anchor_value as Date | string),
    deadline: r.deadline === null ? null : asDate(r.deadline as Date | string),
    createdAt: asDate(r.created_at as Date | string),
    updatedAt: asDate(r.updated_at as Date | string),
    setupId: r.setup_id,
  }));
}

export async function listRuns(
  tx: TenantTx,
  q: {
    after?: string;
    limit: number;
    workflowId?: string;
    entityType?: string;
    entityId?: string;
    state?: RunState;
    /**
     * M16-08d B6: only the runs of this Setup, in the query (a page stays full). A run without a Setup id (made before Setups)
     * belongs to the first Setup, which an older automation was converted to (`setup_1`), so that id also takes those.
     */
    setupId?: string;
    /** only the runs this viewer may see (`visibleRunsOf`), filtered in the query so a page stays full */
    visible?: VisibleRuns;
  },
): Promise<RunSummary[]> {
  return runsWhere(tx, (base) => {
    let query = base.orderBy('id', 'desc').limit(q.limit);
    if (q.visible) query = query.where(isVisibleRun(q.visible));
    if (q.after) query = query.where('id', '<', q.after);
    if (q.workflowId) query = query.where('workflow_id', '=', q.workflowId);
    if (q.entityType) query = query.where('entity_type', '=', q.entityType);
    if (q.entityId) query = query.where('entity_id', '=', q.entityId);
    if (q.state) query = query.where('state', '=', q.state);
    if (q.setupId !== undefined)
      query = query.where(sql<boolean>`coalesce(setup_id, ${OLD_FORM_SETUP_ID}) = ${q.setupId}`);
    return query;
  });
}

export async function getRun(
  tx: TenantTx,
  id: string,
  visible?: VisibleRuns,
): Promise<RunSummary | undefined> {
  const [run] = await runsWhere(tx, (q) => {
    const one = q.where('id', '=', id).limit(1);
    return visible ? one.where(isVisibleRun(visible)) : one;
  });
  return run;
}

/** The run's history, oldest first: one line per (step, outcome), ids and codes only (`05d` 113-118). */
export async function listRunSteps(tx: TenantTx, runId: string): Promise<RunStepLine[]> {
  const rows = await tx.db
    .selectFrom('platform.workflow_run_step')
    .select(['step_id', 'outcome_code', 'created_at'])
    .where('run_id', '=', runId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return rows.map((r) => ({
    stepId: r.step_id,
    outcomeCode: r.outcome_code,
    createdAt: asDate(r.created_at as Date | string),
  }));
}

/**
 * How many runs of this workflow are in each state (the run-facts line of a workflow's page). With `visible`, only the runs
 * this viewer may see are counted (`visibleRunsOf`): a count that moves when a hidden field changes tells the same as the list.
 */
export async function runCountsOfWorkflow(
  tx: TenantTx,
  workflowId: string,
  visible?: VisibleRuns,
): Promise<Record<RunState, number>> {
  const shown = visible?.leftOut ? isVisibleRun(visible) : sql<boolean>`true`;
  const rows = await sql<{ state: RunState; n: number }>`
    select state, count(*)::int as n from platform.workflow_run
     where workflow_id = ${workflowId} and ${shown}
     group by state
  `.execute(tx.db);
  const out: Record<RunState, number> = {
    waiting: 0,
    completed: 0,
    exited: 0,
    dropped: 0,
    blocked: 0,
  };
  for (const r of rows.rows) out[r.state] = r.n;
  return out;
}

/** What a tenant may pick from (`05d` 81-83): the platform's catalogue, not tenant data, so it needs no transaction. */
export interface Catalogue {
  triggers: { name: string; module: string; eventType: string; entityType: string }[];
  actions: { name: string; module: string; kind: string; permissions: string[]; entityTypes: string[] }[];
  guards: string[];
}

export function catalogueOf(automation: AutomationRegistry): Catalogue {
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  const triggers = automation.triggers().map((t: TriggerDef) => ({
    name: t.name,
    module: t.module,
    eventType: t.eventType,
    entityType: t.entityType,
  }));
  const actions = automation.actions().map((a: ActionDef) => ({
    name: a.name,
    module: a.module,
    kind: a.kind,
    permissions: [...a.permissions],
    entityTypes: [...(a.entityTypes ?? [])],
  }));
  // the guards a STEP may name (the engine's own plus the registered ones), not the guards the actions declare
  // for themselves: a step named `record_state` was refused at publish as unknown, and `booking_active`,
  // `not_rebooked` and the Contact guards were missing from the list the builder's guard picker reads
  const guards = automation.guardNames();
  return { triggers: triggers.sort(byName), actions: actions.sort(byName), guards };
}

/**
 * The live automations a Membership published (M6-08). When that person is removed their workflows keep running —
 * the engine acts as the system, not as them — but the tenant's administrators have to know, because the publish
 * escalation rule is checked again at every resume and a workflow nobody present published can no longer be
 * resumed. Ids only: no name of the person, no name of the workflow.
 */
export async function liveWorkflowsPublishedBy(tx: TenantTx, membershipId: string): Promise<string[]> {
  const r = await sql<{ id: string }>`
    select distinct w.id
      from platform.workflow w
      join platform.workflow_version v on v.workflow_id = w.id and v.version = w.version
     where v.published_by = ${membershipId}
       and w.status in ('active', 'paused')
     order by w.id`.execute(tx.db);
  return r.rows.map((x) => x.id);
}

/** The action kind that names a field in its params (M16-08c): its steps are judged like a field condition. */
const SET_FIELD_KIND = 'change_field';

/** One field or fact a condition may name, as the editor lists it (M16-08b). */
export interface ConditionField {
  /** what a condition names: `<entity>.cf_<32 hex>` for a custom field, `<entity>.<name>` for a fact */
  id: string;
  entityType: string;
  type: string;
  /** the custom field's own label (the tenant's), or the fact's label */
  label: string;
  operators: readonly FieldOperator[];
  /**
   * for a choice: where its choices come from - a list route (`field_definition`, `inquiry_stages`, `memberships` ...)
   * or a fixed set of codes the editor words itself (`source_categories`, `customer_kinds`); else null
   */
  optionsFrom: string | null;
}

/**
 * The fields and facts a condition may name, for THIS viewer (M16-08b): of the record types the triggers are about,
 * the custom fields that are active, indexed and of the normal class (a sensitive or health field is never offered,
 * though today's conditions on one keep running), and the facts the modules' ports declare; each only when the viewer
 * can read it tenant-wide, through the one field-visibility point (`catalogueFor` / `canRead`). Tenant data: no-store.
 */
export async function conditionFieldsFor(
  tx: TenantTx,
  access: Access,
  automation: AutomationRegistry,
  entityType?: string,
): Promise<ConditionField[]> {
  const grants = await access.grants();
  const entities = [...new Set(automation.triggers().map((t) => t.entityType))]
    .filter((e) => entityType === undefined || e === entityType)
    .sort();
  const out: ConditionField[] = [];
  for (const entity of entities) {
    const port = automation.recordFacts(entity);
    const facts = port ? await port.facts(tx) : [];
    const catalogue = await catalogueFor(
      tx,
      access.catalogue,
      entity,
      facts.map((f) => f.field),
    );
    for (const f of facts) {
      if (!catalogue.canRead(grants, f.field.id)) continue;
      out.push({
        id: f.field.id,
        entityType: entity,
        type: f.field.type,
        label: f.field.label,
        operators: operatorsFor(f.field.type, f.field.classification, f.presenceOnly === true),
        optionsFrom: f.optionsFrom ?? null,
      });
    }
    for (const d of await listFieldDefinitions(tx, entity)) {
      if (d.status !== 'active' || d.classification !== 'normal' || (!d.filterable && !d.unique)) continue;
      const id = catalogueId(d);
      if (!catalogue.canRead(grants, id)) continue;
      out.push({
        id,
        entityType: entity,
        type: d.type,
        label: d.label,
        operators: operatorsFor(d.type, d.classification),
        optionsFrom: d.type === 'choice' ? 'field_definition' : null,
      });
    }
  }
  return out;
}

/** The choices of the builder's pickers (M16-08d, G6): the lists the facts name, and the options of choice fields. */
export interface WorkflowChoices {
  lists: { list: string; choices: FactChoice[] }[];
  fields: { field: string; choices: FactChoice[] }[];
}

/**
 * What the builder's pickers offer, for THIS caller (M16-08d, G6), without `members.manage` or `custom_fields.manage`:
 *  * the list of every choice fact a condition may name (`optionsFrom`: `inquiry_stages`, `memberships` ...), from the
 *    module's port, each only when the caller may read the fact through the one visibility point; a fixed set of codes
 *    (`source_categories`, `customer_kinds`) comes with its codes only (`label` null: the screen words them);
 *  * the options of the active choice fields of the record types the triggers are about, by `readableChoiceFields` (the
 *    one rule every picker shares): a field with a right of its own only for a caller who holds it.
 * `list` and `field` narrow it. A list or field that is not there, or not of an automation's record type, is
 * `unknown` (404); a list whose fact the caller may not read is `forbidden` (403); a field the caller may not read is
 * `unknown`, so the answer never says it is there. Never a value of a record; a person by id only
 * (the route adds the sign-in e-mail for a caller who holds `members.manage`).
 */
export async function workflowChoicesFor(
  tx: TenantTx,
  access: Access,
  automation: AutomationRegistry,
  q: { list?: string; field?: string },
): Promise<WorkflowChoices | 'unknown' | 'forbidden'> {
  const grants = await access.grants();
  const entities = [...new Set(automation.triggers().map((t) => t.entityType))].sort();
  const out: WorkflowChoices = { lists: [], fields: [] };
  const wantsLists = q.field === undefined && q.list !== 'field_definition';
  let named = false;
  if (wantsLists) {
    for (const entity of entities) {
      const port = automation.recordFacts(entity);
      const facts = port ? await port.facts(tx) : [];
      const listed = facts.filter(
        (f) => f.optionsFrom !== undefined && (q.list === undefined || f.optionsFrom === q.list),
      );
      if (!port || listed.length === 0) continue;
      const catalogue = await catalogueFor(
        tx,
        access.catalogue,
        entity,
        facts.map((f) => f.field),
      );
      for (const f of listed) {
        const list = f.optionsFrom as string;
        if (!f.options && !port.choices) continue;
        named = true;
        if (out.lists.some((l) => l.list === list) || !catalogue.canRead(grants, f.field.id)) continue;
        let choices: FactChoice[] = f.options
          ? f.options.map((code) => ({ id: code, label: null, retired: false }))
          : [...((await port.choices?.(tx, f.field.id)) ?? [])];
        // a Location's name only to a caller who may see that Location, as GET /v1/locations answers (audit, M16-08d)
        if (list === 'locations') {
          const visible = grants.locations('locations.view');
          choices =
            visible === 'none'
              ? []
              : visible === 'all'
                ? choices
                : choices.filter((c) => visible.locationIds.includes(c.id));
        }
        out.lists.push({ list, choices });
      }
    }
    if (q.list !== undefined) return out.lists.length > 0 ? out : named ? 'forbidden' : 'unknown';
  }
  if (q.list !== undefined && q.list !== 'field_definition') return out;
  let fieldEntities = entities;
  if (q.field !== undefined) {
    const ref = parseFieldRef(q.field);
    if (!ref || !entities.includes(ref.entityType)) return 'unknown';
    fieldEntities = [ref.entityType];
  }
  for (const entity of fieldEntities)
    for (const f of await readableChoiceFields(tx, access, entity, q.field))
      out.fields.push({ field: f.id, choices: f.options });
  if (q.field !== undefined && out.fields.length === 0) return 'unknown';
  return out;
}

/** One custom field an automation step may set (M16-08c), as the editor lists it. Never a value of a record. */
export interface ActionField {
  /** what a step names: `<entity>.cf_<32 hex>` */
  id: string;
  entityType: string;
  type: string;
  label: string;
  required: boolean;
  unique: boolean;
  /** for a choice: `field_definition` (its options are the field's own); else null */
  optionsFrom: string | null;
}

/**
 * The custom fields a "set a field" step may name, for THIS viewer (M16-08c): of the record types a registered
 * `change_field` action serves, the fields an automation may set (`settableProblem`), each only when the viewer can read
 * it tenant-wide through the one field-visibility point. The publish check applies the same rules to the publisher.
 */
export async function actionFieldsFor(
  tx: TenantTx,
  access: Access,
  automation: AutomationRegistry,
  entityType?: string,
): Promise<ActionField[]> {
  const grants = await access.grants();
  const entities = [
    ...new Set(
      automation
        .actions()
        .filter((a) => a.kind === 'change_field')
        .flatMap((a) => [...(a.entityTypes ?? [])]),
    ),
  ]
    .filter((e) => entityType === undefined || e === entityType)
    .sort();
  const out: ActionField[] = [];
  for (const entity of entities) {
    const catalogue = await catalogueFor(tx, access.catalogue, entity);
    for (const d of await listFieldDefinitions(tx, entity)) {
      if (settableProblem(d) !== null) continue;
      const id = catalogueId(d);
      if (!catalogue.canRead(grants, id)) continue;
      out.push({
        id,
        entityType: entity,
        type: d.type,
        label: d.label,
        required: d.required,
        unique: d.unique,
        optionsFrom: d.type === 'choice' ? 'field_definition' : null,
      });
    }
  }
  return out;
}

/**
 * The paths (`{{lead....}}`) a "set a field" step may copy, for THIS viewer (M16-08c part 2): of the record types a
 * registered `change_field` action serves, what each record type's paths port lists. Names and labels only, never a value.
 */
export async function actionPathsFor(
  tx: TenantTx,
  access: Access,
  automation: AutomationRegistry,
  entityType?: string,
): Promise<RecordPath[]> {
  const entities = [
    ...new Set(
      automation
        .actions()
        .filter((a) => a.kind === 'change_field')
        .flatMap((a) => [...(a.entityTypes ?? [])]),
    ),
  ]
    .filter((e) => entityType === undefined || e === entityType)
    .sort();
  const out: RecordPath[] = [];
  for (const entity of entities)
    out.push(...((await automation.recordPaths(entity)?.paths(tx, access)) ?? []));
  return out;
}

/**
 * The ids of the conditions of a definition that name a field or fact THIS viewer cannot read (M16-08b): the Setups
 * holding one have their runs left out for that viewer (`visibleRunsOf`), because a true or false on a field the viewer may not
 * see tells them its value. Read through the one field-visibility point; a field that is gone or archived counts as
 * not readable. M16-08c: a "set a field" step on such a field counts the same (its line says whether the lead already had
 * the value). The definition itself stays readable whole with `workflows.view`, as for conditions (08b): it holds a field
 * id and the step's own value, never a lead's.
 */
export async function hiddenConditionIds(
  tx: TenantTx,
  access: Access,
  automation: AutomationRegistry,
  definition: unknown,
  /** catalogues already built, by record type, so several definitions cost one catalogue each */
  catalogues: Map<string, FieldCatalogue> = new Map(),
  /**
   * M16-08e ("try it"): an archived field or fact the viewer holds the right of is not hidden. A condition on it answers
   * `blocked` before any value is read, as a run does. One that was never there stays hidden, so a try never confirms a name.
   */
  opts: { archivedReadable?: boolean } = {},
): Promise<Set<string>> {
  const hidden = new Set<string>();
  const grants = await access.grants();
  const readable = (catalogue: FieldCatalogue, ref: string): boolean =>
    opts.archivedReadable ? catalogue.permits(grants, ref) : catalogue.canRead(grants, ref);
  for (const raw of allStepsOf(definition)) {
    const c = raw as Partial<ConditionStep> & { fact?: unknown; field?: unknown };
    const act = raw as { type?: unknown; id?: unknown; action?: unknown; params?: { field?: unknown } };
    // M16-08c: a "set a field" step names a field too: its line (done, already so, does not fit) would tell the value
    if (act.type === 'action' && act.action === SET_FIELD_KIND && typeof act.id === 'string') {
      const field = act.params?.field;
      const entity = typeof field === 'string' ? parseFieldRef(field)?.entityType : undefined;
      if (typeof field !== 'string' || !entity) {
        hidden.add(act.id);
        continue;
      }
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
      if (!readable(catalogue, field)) hidden.add(act.id);
      continue;
    }
    if (c.type !== 'condition' || typeof c.id !== 'string') continue;
    let ref: string | undefined;
    let entity: string | undefined;
    if (c.kind === 'field' && typeof c.field === 'string') {
      ref = c.field;
      entity = parseFieldRef(c.field)?.entityType;
    } else if (c.kind === 'fact' && typeof c.fact === 'string') {
      ref = c.fact;
      entity = c.fact.split('.')[0];
    } else continue;
    if (!entity) {
      hidden.add(c.id);
      continue;
    }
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
    if (!readable(catalogue, ref)) hidden.add(c.id);
  }
  return hidden;
}

/**
 * Whether the definition starts only on changes of a field THIS viewer may not read (`triggerFilter.changedField`), through
 * the same field catalogue as the conditions; a filter that cannot be read as a field counts as hidden.
 */
async function triggerFilterHidden(
  tx: TenantTx,
  access: Access,
  automation: AutomationRegistry,
  definition: unknown,
  catalogues: Map<string, FieldCatalogue>,
): Promise<boolean> {
  if (typeof definition !== 'object' || definition === null || !('triggerFilter' in definition)) return false;
  const f = (definition as { triggerFilter?: unknown }).triggerFilter;
  if (f === undefined) return false;
  const field =
    typeof f === 'object' && f !== null ? (f as { changedField?: unknown }).changedField : undefined;
  const entity = typeof field === 'string' ? parseFieldRef(field)?.entityType : undefined;
  if (typeof field !== 'string' || !entity) return true;
  let catalogue = catalogues.get(entity);
  if (!catalogue) {
    const port = automation.recordFacts(entity);
    const facts = port ? await port.facts(tx) : [];
    catalogue = await catalogueFor(
      tx,
      access.catalogue,
      entity,
      facts.map((x) => x.field),
    );
    catalogues.set(entity, catalogue);
  }
  return !catalogue.canRead(await access.grants(), field);
}

/**
 * The runs of one automation THIS viewer may see (M16-08b, isolation review): the (version, Setup) pairs whose Setup
 * holds no condition on a field or fact the viewer cannot read. A run of any other pair is left out of the list and its
 * single read is 404, whatever its state: its state, steps, times and even its id (a uuidv7 carries the time) would tie
 * the condition's answer to one record. A version that cannot be read gives no pair, so its runs are left out too.
 * `setupIds[k]` null is a run made before Setups existed: it belongs to the first Setup.
 * Fixed cost: one query for the automation's versions and one field catalogue per record type.
 */
export interface VisibleRuns {
  versions: number[];
  setupIds: (string | null)[];
  /** a Setup or version was left out: only then can there be hidden runs */
  leftOut: boolean;
}

export async function visibleRunsOf(
  tx: TenantTx,
  access: Access,
  automation: AutomationRegistry,
  workflowId: string,
): Promise<VisibleRuns> {
  const rows = await tx.db
    .selectFrom('platform.workflow_version')
    .select(['version', 'definition'])
    .where('workflow_id', '=', workflowId)
    .orderBy('version')
    .execute();
  const out: VisibleRuns = { versions: [], setupIds: [], leftOut: false };
  const catalogues = new Map<string, FieldCatalogue>();
  for (const r of rows) {
    // M16-08c review: a "field changed" start filtered on a field this viewer may not read hides every run of the version
    // (that a run exists, and when, tells which lead's hidden field changed)
    if (await triggerFilterHidden(tx, access, automation, r.definition, catalogues)) {
      out.leftOut = true;
      continue;
    }
    const hidden = await hiddenConditionIds(tx, access, automation, r.definition, catalogues);
    const setups = setupsOf(r.definition);
    if (setups.length === 0) out.leftOut = true;
    setups.forEach((setup, k) => {
      // a condition, and (M16-08c) a "set a field" step, on a field this viewer may not read hides the Setup's runs
      const ids = [...setup.conditions, ...setup.steps]
        .filter(
          (x) =>
            x.type === 'condition' ||
            (x.type === 'action' && (x as { action?: unknown }).action === SET_FIELD_KIND),
        )
        .map((x) => x.id);
      if (ids.some((id) => id === undefined || hidden.has(id))) {
        out.leftOut = true;
        return;
      }
      out.versions.push(r.version);
      out.setupIds.push(setup.id);
      if (k === 0) {
        out.versions.push(r.version);
        out.setupIds.push(null);
      }
    });
  }
  return out;
}

/** The SQL test "this run is one the viewer may see" (`visibleRunsOf`), on `platform.workflow_run`. */
const isVisibleRun = (v: VisibleRuns) => sql<boolean>`exists (
  select 1 from unnest(${v.versions}::int[], ${v.setupIds}::text[]) as v(version, setup_id)
   where v.version = platform.workflow_run.workflow_version
     and v.setup_id is not distinct from platform.workflow_run.setup_id)`;

/** Whether the automation has runs this viewer may not see (the list says so, without a number). */
export async function hasHiddenRuns(tx: TenantTx, workflowId: string, v: VisibleRuns): Promise<boolean> {
  if (!v.leftOut) return false;
  const r = await tx.db
    .selectFrom('platform.workflow_run')
    .select('id')
    .where('workflow_id', '=', workflowId)
    .where((eb) => eb.not(isVisibleRun(v)))
    .limit(1)
    .executeTakeFirst();
  return r !== undefined;
}

/**
 * M16-08d B6: every automation that is not archived, with what it names (`usesOf`, the definition read through setups.ts): its
 * published version (active or paused; a never-published automation's definition counts as its draft) and its draft. Ordered
 * by name, then id. Read inside the caller's tenant transaction: another tenant's automations are not there.
 */
export async function workflowUses(
  tx: TenantTx,
  automation: AutomationRegistry,
): Promise<{ id: string; name: string; status: WorkflowStatus; published: Use[]; draft: Use[] }[]> {
  const rows = await tx.db
    .selectFrom('platform.workflow')
    .select(['id', 'name', 'status', 'definition', 'draft_definition'])
    .where('status', '<>', 'archived')
    .orderBy('name')
    .orderBy('id')
    .execute();
  return rows.map((r) => {
    const live = r.status === 'active' || r.status === 'paused';
    const draftDefinition = r.draft_definition ?? (live ? null : r.definition);
    return {
      id: r.id,
      name: r.name,
      status: r.status,
      published: live ? usesOf(r.definition, automation) : [],
      draft: draftDefinition === null ? [] : usesOf(draftDefinition, automation),
    };
  });
}

/**
 * M16-08f F5: the published automations (on, not paused) that start from `triggerEvent` and have a step of the action
 * `actionKind` in any Setup, by id. Read through `setupsOf` (the one definition reader), for the "may message twice" warning:
 * the caller decides who may see the ids. No name, no value.
 */
export async function liveWorkflowsWithAction(
  tx: TenantTx,
  triggerEvent: string,
  actionKind: string,
): Promise<string[]> {
  const rows = await tx.db
    .selectFrom('platform.workflow')
    .select(['id', 'definition'])
    .where('status', '=', 'active')
    .where('trigger_event', '=', triggerEvent)
    .where('system_type', 'is', null)
    .orderBy('id')
    .execute();
  return rows
    .filter((r) =>
      allStepsOf<{ type?: unknown; action?: unknown }>(r.definition).some(
        (s) => s.type === 'action' && s.action === actionKind,
      ),
    )
    .map((r) => r.id);
}
