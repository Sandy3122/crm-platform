// Workflows in the tenant export and its restore (M12-03; PADR-030, 021, 058 D): the workflows, their published versions,
// the run history, its steps and the action log. Definitions hold codes and ids only (engine.ts, validateDefinition).
//
// A restore puts history back as history. A run that was waiting when the export was made is stored as ended, with the
// reason `restored`, and no timer is queued for it: the visit may have changed since, and in a move the step may already
// have run in the old clinic. The report lists every one of these runs. A run that is still live in the tenant is never touched.
// M16-08a2 (export format 8): a run carries its Setup; a run stored as ended starts no later Setup, and the report says
// when Setups after it had not started yet. An older export has no Setup on its runs: each is the first Setup's.
import { sql, type TenantTx } from '../db/index.ts';
import { type ExportSource, tableSource } from '../export/core.ts';
import {
  byDue,
  type EndedRun,
  type LoadCtx,
  type RestoreAttention,
  type RestoreSink,
  sourceOf,
  tableSink,
} from '../restore/core.ts';
import { type Step, type StoredDefinition, SYNC_CANCEL_GRACE_MS } from './engine.ts';
import { allStepsOf, needsSetups, setupOfRun } from './setups.ts';

/**
 * The workflows of these that are not archived and name a role in a step of any Setup, live or draft, that is not in
 * this tenant (M16-08a1: every Setup, not only an old-form list). Two queries for the whole batch, whatever its size.
 */
async function workflowsWithMissingRole(tx: TenantTx, ids: string[]): Promise<string[]> {
  const rows = (
    await sql<{ id: string; definition: unknown; draft_definition: unknown }>`
      select id, definition, draft_definition from platform.workflow
       where id = any(${ids}::uuid[]) and status <> 'archived'
       order by id`.execute(tx.db)
  ).rows;
  // every `role_id` a step names; one that is not a string (a number, null) is no role here, as the jsonpath query had it
  const NOT_A_ROLE = '';
  const named = rows.map((w) => ({
    id: w.id,
    roles: [w.definition, w.draft_definition].flatMap((d) =>
      allStepsOf<{ params?: unknown }>(d)
        .map((s) => s.params)
        .filter(
          (p): p is Record<string, unknown> =>
            typeof p === 'object' && p !== null && Object.hasOwn(p, 'role_id'),
        )
        .map((p) => (typeof p.role_id === 'string' ? p.role_id : NOT_A_ROLE)),
    ),
  }));
  const all = [...new Set(named.flatMap((w) => w.roles))].filter((r) => r !== NOT_A_ROLE);
  const present = new Set(
    all.length === 0
      ? []
      : (
          await sql<{ id: string }>`
            select id::text as id from iam.role where id::text = any(${all}::text[])`.execute(tx.db)
        ).rows.map((r) => r.id),
  );
  return named.filter((w) => w.roles.some((r) => !present.has(r))).map((w) => w.id);
}

/**
 * M16-08c: the Inquiry module's answer to "which of these stage and lost-reason ids cannot be used here" (missing or
 * retired). Its tables are the module's own, so the composition root hands this in (`automationRestoreSinksWith`).
 */
export interface WorkflowTargetsPort {
  unusable(tx: TenantTx, ids: { stages: string[]; lostReasons: string[] }): Promise<Set<string>>;
}

/**
 * M16-08c: the workflows of these that are not archived and name, in a step of any Setup, live or draft, a target that is
 * not usable here: a person who is not an active staff Membership, a Location or custom field that is not there, and
 * (through the Inquiry module's port) a stage or lost reason that is missing or retired. After a move the ids of the source
 * are not the target's; such a step would block its run at every start, so the restore report lists them.
 */
async function workflowsWithMissingTarget(
  tx: TenantTx,
  workflowIds: string[],
  targets: WorkflowTargetsPort | undefined,
): Promise<string[]> {
  const rows = (
    await sql<{ id: string; definition: unknown; draft_definition: unknown }>`
      select id, definition, draft_definition from platform.workflow
       where id = any(${workflowIds}::uuid[]) and status <> 'archived'
       order by id`.execute(tx.db)
  ).rows;
  const FIELD = /^[a-z][a-z0-9_]*\.cf_([0-9a-f]{32})$/;
  const asUuid = (h: string) =>
    `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  const named = rows.map((w) => {
    const params = [w.definition, w.draft_definition].flatMap((d) =>
      allStepsOf<{ type?: unknown; params?: unknown }>(d)
        .filter((st) => st.type === 'action')
        .map((st) => st.params)
        .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null),
    );
    const pick = (k: string) => params.map((p) => p[k]).filter((v): v is string => typeof v === 'string');
    return {
      id: w.id,
      people: pick('membership_id'),
      locations: pick('location_id'),
      stages: pick('stage_id'),
      lostReasons: pick('lost_reason_id'),
      fields: pick('field')
        .map((f) => FIELD.exec(f)?.[1])
        .filter((h): h is string => h !== undefined)
        .map(asUuid),
    };
  });
  const all = (k: 'people' | 'locations' | 'stages' | 'lostReasons' | 'fields') => [
    ...new Set(named.flatMap((w) => w[k])),
  ];
  const ids = async (rows: Promise<{ rows: { id: string }[] }>) =>
    new Set((await rows).rows.map((r) => r.id));
  const people = await ids(
    sql<{ id: string }>`select id::text as id from iam.membership
      where id::text = any(${all('people')}::text[]) and status = 'active' and kind = 'staff'`.execute(tx.db),
  );
  const locations = await ids(
    sql<{ id: string }>`select id::text as id from platform.location
      where id::text = any(${all('locations')}::text[])`.execute(tx.db),
  );
  const fields = await ids(
    sql<{ id: string }>`select id::text as id from platform.field_definition
      where id::text = any(${all('fields')}::text[]) and status = 'active'`.execute(tx.db),
  );
  const unusable =
    targets && (all('stages').length > 0 || all('lostReasons').length > 0)
      ? await targets.unusable(tx, { stages: all('stages'), lostReasons: all('lostReasons') })
      : new Set<string>();
  return named
    .filter(
      (w) =>
        w.people.some((x) => !people.has(x)) ||
        w.locations.some((x) => !locations.has(x)) ||
        w.fields.some((x) => !fields.has(x)) ||
        [...w.stages, ...w.lostReasons].some((x) => unusable.has(x)),
    )
    .map((w) => w.id);
}

/** The end reason of a run that was waiting in the export. M12-02c: such a run does not count as a reminder done. */
export const RUN_RESTORED = 'restored';

export const automationExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'workflows',
    table: 'platform.workflow',
    columns: [
      'id',
      'name',
      'trigger_event',
      'definition',
      'allow_chained',
      'status',
      'pause_reason',
      'version',
      'draft_definition',
      'draft_trigger_event',
      'draft_allow_chained',
      'draft_updated_at',
      'system_type',
      'created_at',
    ],
  }),
  tableSource({
    entity: 'workflow_versions',
    table: 'platform.workflow_version',
    columns: [
      'id',
      'workflow_id',
      'version',
      'definition',
      'trigger_event',
      'allow_chained',
      'content_hash',
      'published_by',
      'published_at',
    ],
  }),
  tableSource({
    entity: 'workflow_runs',
    table: 'platform.workflow_run',
    columns: [
      'id',
      'workflow_id',
      'workflow_version',
      'entity_type',
      'entity_id',
      'trigger_event_id',
      'trigger_entity_version',
      'origin',
      'chain_depth',
      'state',
      'reason',
      'step_index',
      'grace_pending',
      'anchor_value',
      'deadline',
      'correlation_id',
      'created_at',
      'updated_at',
      // M16-08a2, format 8
      'setup_id',
      'next_setup_id',
      'setup_checked_at',
    ],
  }),
  tableSource({
    entity: 'workflow_run_steps',
    table: 'platform.workflow_run_step',
    columns: ['id', 'run_id', 'step_id', 'outcome_code', 'created_at'],
  }),
  tableSource({
    entity: 'workflow_actions',
    table: 'platform.workflow_action_log',
    columns: ['id', 'workflow_id', 'run_id', 'step_id', 'action', 'execution_key', 'created_at'],
  }),
];

const src = (entity: string) => sourceOf(automationExportSources, entity);
const idsOf = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.flatMap((r) => (typeof r.id === 'string' ? [r.id] : []));

/**
 * The workflows, with the state they had: an active one stays active, and starts runs only from events after the
 * reopening. A live workflow is never changed, so what the clinic changed after the export stays.
 *
 * A move: every new tenant is made with the starter drafts, under the same names as the source's. A draft of the new
 * tenant that was never published gives way to the moved workflow of that name (it takes its id and content); otherwise
 * the clinic's own workflow, with its versions and history, would be left out.
 */
function workflowSink(targets?: WorkflowTargetsPort): RestoreSink {
  // same name: the workflow that is live here stays
  const base = tableSink(src('workflows'), { stage: 1, skipAnyConflict: true });
  const columns = src('workflows').columns as readonly string[];
  const set = sql.join(columns.map((c) => sql`${sql.ref(c)} = ${sql.ref(`r.${c}`)}`));
  return {
    ...base,
    async load(tx, rows, ctx) {
      const gaveWay = ctx.move
        ? (
            await sql<{ id: string }>`
              update platform.workflow w set ${set}
                from jsonb_populate_recordset(null::platform.workflow, ${JSON.stringify(rows)}::jsonb) r
               where w.name = r.name and w.id <> r.id
                 and w.status = 'draft' and w.version = 0 and w.system_type is null
                 and not exists (select 1 from platform.workflow_version v where v.workflow_id = w.id)
                 and not exists (select 1 from platform.workflow o where o.id = r.id)
              returning w.id`.execute(tx.db)
          ).rows.map((r) => r.id)
        : [];
      const loaded = await base.load(tx, rows, ctx);
      // a step can name a role that is not here: on a move the source's "Tenant admin" role is the target's own role
      const ids = await workflowsWithMissingRole(tx, idsOf(rows));
      // M16-08c: a person, Location or field a lead action names that is not here (ids of the source after a move)
      const missing = await workflowsWithMissingTarget(tx, idsOf(rows), targets);
      return {
        ...loaded,
        inserted: loaded.inserted + gaveWay.length,
        present: loaded.present - gaveWay.length, // they have the id of the export's row by now
        ids: [...(loaded.ids ?? []), ...gaveWay],
        ...(ids.length > 0 || missing.length > 0
          ? {
              attention: {
                ...(ids.length > 0 ? { workflow_role_missing: { count: ids.length, ids } } : {}),
                ...(missing.length > 0
                  ? { workflow_target_missing: { count: missing.length, ids: missing } }
                  : {}),
              },
            }
          : {}),
      };
    },
  };
}

interface Pinned {
  steps: readonly Step[];
  syncGraceMs: number;
  triggerEvent: string;
}

/** The definition each run was bound to, from the export: its version's, or the live one when it is that version. */
function pinnedDefinitions(ctx: LoadCtx): (run: Record<string, unknown>) => Pinned | undefined {
  const byVersion = new Map<string, Record<string, unknown>>();
  for (const w of ctx.exportRows.get('workflows') ?? []) byVersion.set(`${w.id}:${w.version}`, w);
  for (const v of ctx.exportRows.get('workflow_versions') ?? [])
    byVersion.set(`${v.workflow_id}:${v.version}`, v);
  return (run) => {
    const row = byVersion.get(`${run.workflow_id}:${run.workflow_version}`);
    const definition = row?.definition as StoredDefinition | undefined;
    // the steps of the run's own Setup (M16-08a2), by the engine's rule: a run without a Setup is the first Setup's,
    // unless its version needs Setups (then nothing says which step it stood on)
    const setupId = typeof run.setup_id === 'string' ? run.setup_id : null;
    const setup =
      !definition || (setupId === null && needsSetups(definition))
        ? null
        : setupOfRun<Step>(definition, setupId);
    if (!row || !definition || setup === null) return undefined;
    return {
      steps: setup.steps,
      syncGraceMs: definition.syncGraceMs ?? 0,
      triggerEvent: String(row.trigger_event),
    };
  };
}

/** One ended run for the clinic's list: the step it stood on and when that was due, by the engine's own rules. */
function endedRun(
  run: Record<string, unknown>,
  pinned: Pinned | undefined,
  now: Date,
): Omit<EndedRun, 'recordMissing'> {
  const step = pinned?.steps[Number(run.step_index)];
  const after = (from: unknown, ms: number): Date => new Date(new Date(String(from)).getTime() + ms);
  let dueAt: Date | null = null;
  if (pinned && step) {
    if (run.grace_pending === true)
      dueAt = after(
        run.created_at,
        Math.max(pinned.syncGraceMs, pinned.triggerEvent === 'booking.cancelled' ? SYNC_CANCEL_GRACE_MS : 0),
      );
    else if (step.type === 'wait_anchor' || step.type === 'wait' || step.type === 'wait_event') {
      const ms =
        step.type === 'wait_anchor' ? step.offsetMs : step.type === 'wait' ? step.durationMs : step.timeoutMs;
      if (run.anchor_value) dueAt = after(run.anchor_value, ms); // else the run had only just reached it
    } else dueAt = after(run.updated_at, 0); // an action or a condition that was held: due when the run got there
  }
  return {
    runId: String(run.id),
    workflowId: String(run.workflow_id),
    recordType: String(run.entity_type),
    recordId: String(run.entity_id),
    setupId: typeof run.setup_id === 'string' ? run.setup_id : null,
    stepId: step?.id ?? null,
    dueAt,
    alreadyDue: dueAt !== null && dueAt <= now,
    laterSetupsNotStarted: typeof run.next_setup_id === 'string',
  };
}

/** Whether the record a run (`r`) is about is in this tenant. */
const RECORD_IS_HERE = sql<boolean>`case r.entity_type
  when 'booking' then exists (select 1 from platform.booking p where p.id = r.entity_id)
  when 'contact' then exists (select 1 from contact.contact p where p.id = r.entity_id)
  when 'inquiry' then exists (select 1 from inquiry.inquiry p where p.id = r.entity_id)
  when 'task' then exists (select 1 from task.task p where p.id = r.entity_id)
  else true end`;

/** The runs, after the records they are about. See the note at the top of the file for a run that was waiting. */
function runSink(): RestoreSink {
  const base = tableSink(src('workflow_runs'), {
    stage: 6,
    // one run for each event, and one waiting run for each record: the one that is here did, or does, that work
    skipAnyConflict: true,
    // a run about an erased person or their visit is not written back, and its steps and actions are left out with it
    erasedRefs: ['entity_id'],
    erasedVia: {
      column: 'entity_id',
      entity: 'booking_attendees',
      parentColumn: 'booking_id',
      personColumn: 'contact_id',
      when: 'all',
    },
    requires: [{ column: 'workflow_id', table: 'platform.workflow' }],
    where: RECORD_IS_HERE,
  });
  return {
    ...base,
    async load(tx, rows, ctx) {
      const waiting = rows.filter((r) => r.state === 'waiting');
      const loaded = await base.load(
        tx,
        rows.map((r) =>
          r.state === 'waiting'
            ? // ended, and its pass with it: no later Setup is started from it here (M16-08a2)
              {
                ...r,
                state: 'exited',
                reason: RUN_RESTORED,
                updated_at: ctx.now.toISOString(),
                next_setup_id: null,
              }
            : r,
        ),
        ctx,
      );
      if (waiting.length === 0) return loaded;
      // read back, not taken from this insert: a second run of a stopped load reports the same. A run that was left out
      // (its record or its workflow is not here) is listed too: its next step will not happen either. Not listed: a run the
      // live clinic has itself, by its id or for the same trigger. An erased person's run never gets here.
      const found = await sql<{ id: string; here: boolean }>`
        select r.id, ${RECORD_IS_HERE} as here
          from jsonb_populate_recordset(null::platform.workflow_run, ${JSON.stringify(waiting)}::jsonb) as r
          left join platform.workflow_run w on w.id = r.id
         where (w.state = 'exited' and w.reason = ${RUN_RESTORED})
            or (w.id is null and not exists (
                  select 1 from platform.workflow_run o
                   where o.workflow_id = r.workflow_id and o.workflow_version = r.workflow_version
                     and o.trigger_event_id = r.trigger_event_id
                     and coalesce(o.setup_id, 'setup_1') = coalesce(r.setup_id, 'setup_1')))`.execute(tx.db);
      const here = new Map(found.rows.map((r) => [r.id, r.here]));
      const definitionOf = pinnedDefinitions(ctx);
      const runs = waiting
        .filter((r) => here.has(String(r.id)))
        .map((r) => ({
          ...endedRun(r, definitionOf(r), ctx.now),
          recordMissing: here.get(String(r.id)) === false,
        }))
        .sort(byDue);
      const attention: Record<string, RestoreAttention> =
        runs.length === 0
          ? {}
          : {
              /** ids: the workflows of those runs */
              waiting_runs_ended: {
                count: runs.length,
                ids: [...new Set(runs.map((r) => r.workflowId))].sort(),
                runs,
              },
            };
      return { ...loaded, attention };
    },
  };
}

/**
 * The automation sinks, with the Inquiry module's port for the stage and lost-reason ids a step names (M16-08c). The
 * composition root (src/app/tenant-export.ts) passes it; without it those two are not checked.
 */
export const automationRestoreSinksWith = (targets?: WorkflowTargetsPort): readonly RestoreSink[] => [
  workflowSink(targets),
  tableSink(src('workflow_versions'), {
    stage: 2,
    // same number of the same workflow: runs here already follow the version that is live
    skipAnyConflict: true,
    requires: [{ column: 'workflow_id', table: 'platform.workflow' }],
    // never a version above the live one: the next publish would take that number, and runs would read the old text
    where: sql<boolean>`exists (select 1 from platform.workflow p where p.id = r.workflow_id and p.version >= r.version)`,
    clearOnMove: ['published_by'],
  }),
  runSink(),
  tableSink(src('workflow_run_steps'), {
    stage: 7,
    requires: [{ column: 'run_id', table: 'platform.workflow_run' }],
  }),
  tableSink(src('workflow_actions'), {
    stage: 7,
    // same execution key: that action is on record here already
    skipAnyConflict: true,
    requires: [{ column: 'run_id', table: 'platform.workflow_run' }],
  }),
];

export const automationRestoreSinks: readonly RestoreSink[] = automationRestoreSinksWith();
