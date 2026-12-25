// The Inquiry module's entity types in the tenant export (M11-11, PADR-030): the configuration (stages, lost reasons,
// sources), the referrers, the Inquiries and their stage history. M11-13: the inactivity rule's version and value of a Lead
// closed by inactivity go out too (numbers, no personal data): the table requires them for that outcome, so without them such
// a Lead could not be restored. M12-05: where each Lead came from, its links to visits, its referrer changes, and what bulk and
// inactivity changes did (export-history.ts). M16-03a: what the business keeps of a visit (tracking-export.ts). M16-09: which
// stages count as qualified (format 11; an older export has no such column and its stages load unmarked).
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import { type RestoreSink, sourceOf, tableSink } from '../../platform/restore/index.ts';
import { inquiryHistorySinks, inquiryHistorySources } from './export-history.ts';
import { trackingExportSources, trackingRestoreSinks } from './tracking-export.ts';

export const inquiryExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'inquiry_stages',
    table: 'inquiry.stage',
    columns: [
      'id',
      'key',
      'label',
      'category',
      'position',
      'is_initial',
      'is_inactivity_target',
      'counts_as_qualified',
      'retired_at',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'inquiry_lost_reasons',
    table: 'inquiry.lost_reason',
    columns: ['id', 'key', 'label', 'retired_at', 'version', 'created_at'],
  }),
  tableSource({
    entity: 'inquiry_sources',
    table: 'inquiry.source',
    columns: ['id', 'key', 'label', 'category', 'retired_at', 'version', 'created_at'],
  }),
  tableSource({
    entity: 'referrers',
    table: 'inquiry.referrer',
    columns: ['id', 'contact_id', 'company_id', 'status', 'version', 'created_at'],
  }),
  tableSource({
    entity: 'inquiries',
    table: 'inquiry.inquiry',
    columns: [
      'id',
      'contact_id',
      'location_id',
      'stage_id',
      'outcome',
      'closed_at',
      'outcome_reason',
      'outcome_rule_version',
      'outcome_rule_value',
      'lost_reason_id',
      'assignee_membership_id',
      'patient_kind',
      'referrer_id',
      'last_activity_at',
      'custom_values',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'inquiry_stage_changes',
    table: 'inquiry.stage_change',
    columns: [
      'id',
      'inquiry_id',
      'from_stage_id',
      'to_stage_id',
      'outcome',
      'outcome_reason',
      'lost_reason_id',
      'rule_version',
      'rule_value',
      'origin',
      'membership_id',
      'changed_at',
      'inactivity_change_id',
    ],
  }),
  ...inquiryHistorySources,
  // M16-03a (format 9): the URL values kept, their mappings, source rules and names seen
  ...trackingExportSources,
];

const src = (entity: string) => sourceOf(inquiryExportSources, entity);
const CONTACT = 'contact.contact';
const STAGE = 'inquiry.stage';
const LOST = 'inquiry.lost_reason';

/** The provenance of a first touch this load had to make up, because the export is older than format 4. */
export const FIRST_TOUCH_NOT_EXPORTED = 'imported:old_export';

const inquiries = tableSink(src('inquiries'), {
  stage: 4,
  erasedRefs: ['contact_id'],
  requires: [
    { column: 'contact_id', table: CONTACT },
    { column: 'location_id', table: 'platform.location' },
    { column: 'stage_id', table: STAGE },
    { column: 'lost_reason_id', table: LOST },
    { column: 'referrer_id', table: 'inquiry.referrer' },
  ],
  clearOnMove: ['assignee_membership_id'],
  feed: 'inquiry',
});

/**
 * A Lead without a first touch is not shown anywhere. An export older than format 4 does not hold them, so each Lead it brings
 * gets one that says "source unknown", and is listed. Never for a newer export: there the clinic's own row follows.
 */
async function firstTouchOfOldExport(tx: TenantTx, inserted: readonly string[]): Promise<void> {
  await sql`
    insert into inquiry.first_touch (inquiry_id, provenance, source_category, captured_at)
    select i.id, ${FIRST_TOUCH_NOT_EXPORTED}, 'unknown', i.created_at from inquiry.inquiry i
     where i.id = any(${inserted}::uuid[])
    on conflict (tenant_id, inquiry_id) do nothing`.execute(tx.db);
}

const inquirySink: RestoreSink = {
  ...inquiries,
  async load(tx, rows, ctx) {
    const loaded = await inquiries.load(tx, rows, ctx);
    if (ctx.exportRows.has('inquiry_first_touches')) return loaded;
    await firstTouchOfOldExport(tx, loaded.ids ?? []);
    // read back, so a second run after a stopped one names the same Leads
    const r = await sql<{ id: string }>`
      select inquiry_id as id from inquiry.first_touch
       where provenance = ${FIRST_TOUCH_NOT_EXPORTED} and inquiry_id = any(${rows.map((x) => x.id)}::uuid[])
       order by 1`.execute(tx.db);
    const ids = r.rows.map((x) => x.id);
    return ids.length > 0
      ? { ...loaded, attention: { lead_source_unknown: { count: ids.length, ids } } }
      : loaded;
  },
};

const stageChanges = tableSink(src('inquiry_stage_changes'), {
  stage: 5,
  requires: [
    { column: 'inquiry_id', table: 'inquiry.inquiry' },
    { column: 'from_stage_id', table: STAGE },
    { column: 'to_stage_id', table: STAGE },
    { column: 'lost_reason_id', table: LOST },
  ],
  clearOnMove: ['membership_id'],
});

const stageChangeSink: RestoreSink = {
  ...stageChanges,
  async load(tx, rows, ctx) {
    // the stage change is the record; which inactivity change made it is a detail that must not cost it
    const known = await sql<{ id: string }>`
      select id from inquiry.inactivity_change
       where id = any(${rows.flatMap((x) => x.inactivity_change_id ?? [])}::uuid[])`.execute(tx.db);
    const here = new Set(known.rows.map((x) => x.id));
    return stageChanges.load(
      tx,
      rows.map((x) => ({
        ...x,
        inactivity_change_id: here.has(String(x.inactivity_change_id)) ? x.inactivity_change_id : null,
      })),
      ctx,
    );
  },
};

const stages = tableSink(src('inquiry_stages'), { stage: 0, skipAnyConflict: true });

/**
 * M16-09: an export older than format 11 has no `counts_as_qualified`, and a restore writes null for a missing column, which the
 * NOT NULL column refuses: such a stage loads unmarked (the default), never fails. A newer export keeps its mark.
 */
const stageSink: RestoreSink = {
  ...stages,
  async load(tx, rows, ctx) {
    return stages.load(
      tx,
      rows.map((x) => ({ ...x, counts_as_qualified: x.counts_as_qualified === true })),
      ctx,
    );
  },
};

/**
 * The restore sinks of the same entity types (M11-13, PADR-030 related record set). The configuration has a natural key
 * (stage, lost reason and source keys; one initial stage): a clash with the target's own is left out like a role's, and
 * the Leads naming the left-out row wait as missing references. A Lead or referrer of an erased Contact is skipped
 * (PADR-029). On a move the source's Membership ids (assignee, who moved a stage) are not carried (M11-12 decision).
 */
export const inquiryRestoreSinks: readonly RestoreSink[] = [
  // same key, or a second initial stage: the clinic's set-up that is here stays (see above), for all three
  stageSink,
  tableSink(src('inquiry_lost_reasons'), { stage: 0, skipAnyConflict: true }),
  tableSink(src('inquiry_sources'), { stage: 0, skipAnyConflict: true }),
  tableSink(src('referrers'), {
    stage: 3,
    erasedRefs: ['contact_id'],
    requires: [
      { column: 'contact_id', table: CONTACT },
      { column: 'company_id', table: 'company.company' },
    ],
    feed: 'referrer',
  }),
  inquirySink,
  stageChangeSink,
  ...inquiryHistorySinks,
  ...trackingRestoreSinks,
];

/**
 * M16-08c: of these stage and lost-reason ids a workflow step names, the ones that cannot be used here (not there, or
 * retired), for the restore report (`automationRestoreSinksWith` in the platform). Ids only.
 */
export async function unusableWorkflowTargets(
  tx: TenantTx,
  ids: { stages: string[]; lostReasons: string[] },
): Promise<Set<string>> {
  const live = new Set<string>();
  if (ids.stages.length > 0)
    for (const r of await tx.db
      .selectFrom('inquiry.stage')
      .select('id')
      .where(sql<boolean>`id::text = any(${ids.stages}::text[])`)
      .where('retired_at', 'is', null)
      .execute())
      live.add(r.id);
  if (ids.lostReasons.length > 0)
    for (const r of await tx.db
      .selectFrom('inquiry.lost_reason')
      .select('id')
      .where(sql<boolean>`id::text = any(${ids.lostReasons}::text[])`)
      .where('retired_at', 'is', null)
      .execute())
      live.add(r.id);
  return new Set([...ids.stages, ...ids.lostReasons].filter((x) => !live.has(x)));
}
