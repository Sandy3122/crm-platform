// Workflows in the tenant export and its restore (M12-03; PADR-030, 021, 058 D): the workflows, their published versions,
// the run history, its steps and the action log. Definitions hold codes and ids only (engine.ts, validateDefinition).
//
// A restore puts history back as history. A run that was waiting when the export was made is stored as ended, with the
// reason `restored`, and no timer is queued for it: the visit may have changed since, and in a move the step may already
// have run in the old clinic. The report counts these runs. A run that is still live in the tenant is never touched.
import { sql } from '../db/index.ts';
import { type ExportSource, tableSource } from '../export/core.ts';
import { type RestoreAttention, type RestoreSink, sourceOf, tableSink } from '../restore/core.ts';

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
function workflowSink(): RestoreSink {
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
      const roles = await sql<{ id: string }>`
        select w.id from platform.workflow w
         where w.id = any(${idsOf(rows)}::uuid[]) and w.status <> 'archived'
           and exists (
             select 1 from (values (w.definition), (w.draft_definition)) d(def)
             cross join lateral jsonb_path_query(d.def, '$.steps[*].params.role_id') x(role)
             where not exists (select 1 from iam.role p where p.id::text = x.role #>> '{}'))
         order by w.id`.execute(tx.db);
      const ids = roles.rows.map((r) => r.id);
      return {
        ...loaded,
        inserted: loaded.inserted + gaveWay.length,
        ids: [...(loaded.ids ?? []), ...gaveWay],
        ...(ids.length > 0 ? { attention: { workflow_role_missing: { count: ids.length, ids } } } : {}),
      };
    },
  };
}

/** The runs, after the records they are about. See the note at the top of the file for a run that was waiting. */
function runSink(): RestoreSink {
  const base = tableSink(src('workflow_runs'), {
    stage: 6,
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
    where: sql<boolean>`case r.entity_type
      when 'booking' then exists (select 1 from platform.booking p where p.id = r.entity_id)
      when 'contact' then exists (select 1 from contact.contact p where p.id = r.entity_id)
      when 'inquiry' then exists (select 1 from inquiry.inquiry p where p.id = r.entity_id)
      when 'task' then exists (select 1 from task.task p where p.id = r.entity_id)
      else true end`,
  });
  return {
    ...base,
    async load(tx, rows, ctx) {
      const waiting = rows.filter((r) => r.state === 'waiting');
      const loaded = await base.load(
        tx,
        rows.map((r) =>
          r.state === 'waiting'
            ? { ...r, state: 'exited', reason: RUN_RESTORED, updated_at: ctx.now.toISOString() }
            : r,
        ),
        ctx,
      );
      if (waiting.length === 0) return loaded;
      // read back, not counted from this insert: a second run of a stopped load reports the same
      const ended = (
        await sql<{ workflow_id: string; n: number }>`
          select workflow_id, count(*)::int as n from platform.workflow_run
           where id = any(${idsOf(waiting)}::uuid[]) and state = 'exited' and reason = ${RUN_RESTORED}
           group by 1 order by 1`.execute(tx.db)
      ).rows;
      const attention: Record<string, RestoreAttention> =
        ended.length === 0
          ? {}
          : {
              /** ids: the workflows of those runs */
              waiting_runs_ended: {
                count: ended.reduce((sum, e) => sum + e.n, 0),
                ids: ended.map((e) => e.workflow_id),
              },
            };
      return { ...loaded, attention };
    },
  };
}

export const automationRestoreSinks: readonly RestoreSink[] = [
  workflowSink(),
  tableSink(src('workflow_versions'), {
    stage: 2,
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
    skipAnyConflict: true,
    requires: [{ column: 'run_id', table: 'platform.workflow_run' }],
  }),
];
