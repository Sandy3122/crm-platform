// The history around a Lead in the tenant export and its restore (M12-05; PADR-029, 030): where it came from, its links to
// visits, its referrer changes, and what bulk and inactivity changes did. M16-02 (format 7): the website visit that made the
// Lead (its touches and URL values) and the click ids and result seed on its identifier row. M16-03a (format 9): the other
// platforms' click ids a business keeps.
//
// Bulk and inactivity changes are history only. One that was still running in the export is stored as cancelled and listed: a
// load queues no work item, so nothing would ever go on with it, and no Lead changes its stage. A preview goes out only when a
// change used it; any other is a screen's working state that expires within the hour.
//
// The advert and lead ids (`first_touch_identifier`) hold no number and name only their Lead. So the person is found through
// it, for every row here: the export leaves out the ids of an erased person, and the load checks the ledger once more. A load
// makes no inbox entry for a Meta lead and no Lead: `meta_lead_id` comes with its Lead or not at all.
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import {
  type ErasedVia,
  type RestoreAttention,
  type RestoreSink,
  sourceOf,
  tableSink,
} from '../../platform/restore/index.ts';

const BY_INQUIRY = [{ column: 'inquiry_id', type: 'uuid' }] as const;
/** the row's Lead belongs to a person who is not erased (`alias` the row: `t` in the export, `r` in the load) */
const NOT_ERASED = (alias: 't' | 'r') => sql<boolean>`exists (
  select 1 from inquiry.inquiry i join contact.contact c on c.tenant_id = i.tenant_id and c.id = i.contact_id
   where i.id = ${sql.ref(`${alias}.inquiry_id`)} and c.status <> 'erased')`;

export const inquiryHistorySources: readonly ExportSource[] = [
  tableSource({
    entity: 'inquiry_first_touches',
    table: 'inquiry.first_touch',
    columns: [
      'inquiry_id',
      'provenance',
      'source_category',
      'source_id',
      'campaign_id',
      'adset_id',
      'ad_id',
      'form_id',
      'organic',
      'wa_source_type',
      'first_touch_at',
      'captured_at',
      // M16-08f F2a (format 16): how the request came in; an older export loads it as null (no automatic answer)
      'request_channel',
    ],
    key: BY_INQUIRY,
  }),
  tableSource({
    entity: 'inquiry_first_touch_identifiers',
    table: 'inquiry.first_touch_identifier',
    columns: [
      'inquiry_id',
      'ctwa_clid',
      'meta_lead_id',
      'wa_source_url',
      'wa_headline',
      'raw_source_value',
      // M16-02 (format 7): the click ids of the visit, the click time and the result seed; an older export loads them as null
      'gclid',
      'gbraid',
      'wbraid',
      'fbclid',
      'fbc',
      'fbp',
      'clicked_at',
      'result_seed',
      // M16-06a (format 12): the WhatsApp click time, the ad id and the ad type; an older export loads them as null (the
      // WhatsApp click id then ages from clicked_at, as before)
      'wa_clicked_at',
      'wa_ad_id',
      'wa_ad_type',
      // M16-08d B6 (format 17): the names of the click ids the Lead ever held; an older export loads it as null (no mark: the
      // age rule decides whether "no click id" may be answered), the triggers add the names of the ids it loads
      'had_click_ids',
    ],
    key: BY_INQUIRY,
    where: NOT_ERASED('t'),
  }),
  // M16-02 (format 7): the visit of a Lead. Pages and referrers have no query; erased people's are left out like their ids
  tableSource({
    entity: 'inquiry_touches',
    table: 'inquiry.touch',
    columns: ['inquiry_id', 'kind', 'visitor_id', 'page', 'referrer', 'touched_at', 'captured_at'],
    key: [...BY_INQUIRY, { column: 'kind', type: 'text' }],
    where: NOT_ERASED('t'),
  }),
  tableSource({
    entity: 'inquiry_touch_values',
    table: 'inquiry.touch_value',
    columns: ['inquiry_id', 'kind', 'name', 'value'],
    key: [...BY_INQUIRY, { column: 'kind', type: 'text' }, { column: 'name', type: 'text' }],
    where: NOT_ERASED('t'),
  }),
  // M16-03a (format 9): the other platforms' click ids a business keeps, with their click time (they age from it after a load)
  tableSource({
    entity: 'inquiry_other_click_ids',
    table: 'inquiry.touch_click_id',
    columns: ['inquiry_id', 'name', 'value', 'clicked_at'],
    key: [...BY_INQUIRY, { column: 'name', type: 'text' }],
    where: NOT_ERASED('t'),
  }),
  tableSource({
    entity: 'inquiry_attendee_links',
    table: 'inquiry.attendee_link',
    columns: ['id', 'inquiry_id', 'booking_attendee_id', 'method', 'linked_at'],
  }),
  tableSource({
    entity: 'inquiry_referrer_changes',
    table: 'inquiry.referrer_change',
    columns: [
      'id',
      'inquiry_id',
      'from_referrer_id',
      'to_referrer_id',
      'origin',
      'membership_id',
      'changed_at',
    ],
  }),
  tableSource({
    entity: 'inquiry_bulk_jobs',
    table: 'inquiry.bulk_job',
    columns: [
      'id',
      'state',
      'stage_id',
      'lost_reason_id',
      'ids',
      'planned',
      'changed',
      'skipped',
      'failed',
      'started_by',
      'started_at',
      'finished_at',
    ],
  }),
  tableSource({
    entity: 'inquiry_bulk_job_items',
    table: 'inquiry.bulk_job_item',
    columns: ['job_id', 'inquiry_id', 'outcome', 'code'],
    key: [
      { column: 'job_id', type: 'uuid' },
      { column: 'inquiry_id', type: 'uuid' },
    ],
  }),
  tableSource({
    entity: 'inquiry_inactivity_previews',
    table: 'inquiry.inactivity_preview',
    columns: ['id', 'days', 'base_version', 'as_of', 'cutoff', 'count', 'created_by', 'expires_at'],
    where: sql<boolean>`exists (select 1 from inquiry.inactivity_change k where k.preview_id = t.id)`,
  }),
  tableSource({
    entity: 'inquiry_inactivity_preview_items',
    table: 'inquiry.inactivity_preview_item',
    columns: ['preview_id', 'inquiry_id'],
    key: [
      { column: 'preview_id', type: 'uuid' },
      { column: 'inquiry_id', type: 'uuid' },
    ],
    where: sql<boolean>`exists (select 1 from inquiry.inactivity_change k where k.preview_id = t.preview_id)`,
  }),
  tableSource({
    entity: 'inquiry_inactivity_changes',
    table: 'inquiry.inactivity_change',
    columns: [
      'id',
      'preview_id',
      'version',
      'mode',
      'planned',
      'closed',
      'skipped',
      'state',
      'started_by',
      'started_at',
      'finished_at',
    ],
  }),
];

const src = (entity: string) => sourceOf(inquiryHistorySources, entity);
const LEAD = { column: 'inquiry_id', table: 'inquiry.inquiry' };
/** the person of the Lead a row names */
const LEAD_PERSON: ErasedVia = {
  column: 'inquiry_id',
  entity: 'inquiries',
  parentColumn: 'id',
  personColumn: 'contact_id',
  when: 'any',
};

/** Which of these ids are in `table` of the target. */
async function idsHere(tx: TenantTx, table: string, ids: readonly unknown[]): Promise<Set<unknown>> {
  if (ids.length === 0) return new Set();
  const r = await sql<{ id: string }>`
    select id from ${sql.table(table)} where id = any(${[...ids]}::uuid[])`.execute(tx.db);
  return new Set(r.rows.map((x) => x.id));
}

const touches = tableSink(src('inquiry_first_touches'), {
  stage: 5,
  requires: [LEAD],
  erasedVia: LEAD_PERSON,
});

const touchSink: RestoreSink = {
  ...touches,
  async load(tx, rows, ctx) {
    // without its first touch a Lead is not shown at all: a source that is not here (the target has its own under that key)
    // is cleared and listed, the category stays
    const here = await idsHere(
      tx,
      'inquiry.source',
      rows.flatMap((r) => r.source_id ?? []),
    );
    const lost = rows.filter((r) => r.source_id != null && !here.has(r.source_id));
    const loaded = await touches.load(
      tx,
      rows.map((r) => (lost.includes(r) ? { ...r, source_id: null } : r)),
      ctx,
    );
    // read back: only the Leads that stand here without it, also in a second run
    const r = await sql<{ id: string }>`
      select inquiry_id as id from inquiry.first_touch
       where source_id is null and inquiry_id = any(${lost.map((x) => x.inquiry_id)}::uuid[])
       order by 1`.execute(tx.db);
    const ids = r.rows.map((x) => x.id);
    return {
      ...loaded,
      ...(ids.length > 0 ? { attention: { lead_source_cleared: { count: ids.length, ids } } } : {}),
    };
  },
};

/** As it is stored: a change that was running ends here. */
const ended = (row: Record<string, unknown>, now: Date): Record<string, unknown> =>
  row.state === 'running' ? { ...row, state: 'cancelled', finished_at: now.toISOString() } : row;

/** Those of the batch that were running in the export and stand here as cancelled. */
async function endedHere(
  tx: TenantTx,
  table: string,
  code: string,
  rows: readonly Record<string, unknown>[],
): Promise<Record<string, RestoreAttention>> {
  const running = rows.filter((r) => r.state === 'running').map((r) => r.id);
  if (running.length === 0) return {};
  const r = await sql<{ id: string }>`
    select id from ${sql.table(table)} where state = 'cancelled' and id = any(${running}::uuid[]) order by id`.execute(
    tx.db,
  );
  const ids = r.rows.map((x) => x.id);
  return ids.length > 0 ? { [code]: { count: ids.length, ids } } : {};
}

/** `started_by` cannot be empty, and the ids of the old clinic's people do not travel: in a move a job was started by nobody. */
const NOBODY = '00000000-0000-0000-0000-000000000000';

const jobs = tableSink(src('inquiry_bulk_jobs'), {
  stage: 5,
  requires: [
    { column: 'stage_id', table: 'inquiry.stage' },
    { column: 'lost_reason_id', table: 'inquiry.lost_reason' },
  ],
});

const jobSink: RestoreSink = {
  ...jobs,
  async load(tx, rows, ctx) {
    const list = (r: Record<string, unknown>): unknown[] => (Array.isArray(r.ids) ? r.ids : []);
    // a Lead that did not come across (an erased person's among them) is not named by the list either. `planned`, `changed` and the
    // other counts stay: they say what the change did in its time, so they can be higher than the list is long
    const here = await idsHere(tx, 'inquiry.inquiry', rows.flatMap(list));
    const loaded = await jobs.load(
      tx,
      rows.map((r) => ({
        ...ended(r, ctx.now),
        ids: list(r).filter((id) => here.has(id)),
        ...(ctx.move ? { started_by: NOBODY } : {}),
      })),
      ctx,
    );
    return { ...loaded, attention: await endedHere(tx, 'inquiry.bulk_job', 'bulk_changes_ended', rows) };
  },
};

const changes = tableSink(src('inquiry_inactivity_changes'), {
  stage: 2,
  requires: [{ column: 'preview_id', table: 'inquiry.inactivity_preview' }],
  clearOnMove: ['started_by'],
});

const changeSink: RestoreSink = {
  ...changes,
  async load(tx, rows, ctx) {
    const loaded = await changes.load(
      tx,
      rows.map((r) => ended(r, ctx.now)),
      ctx,
    );
    return {
      ...loaded,
      attention: await endedHere(tx, 'inquiry.inactivity_change', 'inactivity_changes_ended', rows),
    };
  },
};

export const inquiryHistorySinks: readonly RestoreSink[] = [
  touchSink,
  tableSink(src('inquiry_first_touch_identifiers'), {
    stage: 5,
    erasedVia: LEAD_PERSON,
    where: NOT_ERASED('r'),
  }),
  // M16-02: a touch with its Lead, its values after it (stage 6: they name the touch); nothing here starts or sends anything
  tableSink(src('inquiry_touches'), {
    stage: 5,
    requires: [LEAD],
    erasedVia: LEAD_PERSON,
    where: NOT_ERASED('r'),
  }),
  tableSink(src('inquiry_touch_values'), {
    stage: 6,
    erasedVia: LEAD_PERSON,
    where: sql<boolean>`${NOT_ERASED('r')} and exists (
      select 1 from inquiry.touch x where x.inquiry_id = r.inquiry_id and x.kind = r.kind)`,
  }),
  tableSink(src('inquiry_other_click_ids'), {
    stage: 5,
    requires: [LEAD],
    erasedVia: LEAD_PERSON,
    where: NOT_ERASED('r'),
  }),
  // a visit that is linked to another Lead here keeps that link
  tableSink(src('inquiry_attendee_links'), {
    stage: 5,
    requires: [LEAD, { column: 'booking_attendee_id', table: 'platform.booking_attendee' }],
    erasedVia: LEAD_PERSON,
    skipAnyConflict: true,
  }),
  tableSink(src('inquiry_referrer_changes'), {
    stage: 5,
    requires: [
      LEAD,
      { column: 'from_referrer_id', table: 'inquiry.referrer' },
      { column: 'to_referrer_id', table: 'inquiry.referrer' },
    ],
    erasedVia: LEAD_PERSON,
    clearOnMove: ['membership_id'],
  }),
  jobSink,
  tableSink(src('inquiry_bulk_job_items'), {
    stage: 6,
    requires: [{ column: 'job_id', table: 'inquiry.bulk_job' }],
    erasedVia: LEAD_PERSON,
    // an id nobody knew was never a Lead: that line says so
    where: sql<boolean>`(r.outcome = 'not_found' or exists (select 1 from inquiry.inquiry i where i.id = r.inquiry_id))`,
  }),
  tableSink(src('inquiry_inactivity_previews'), { stage: 1, clearOnMove: ['created_by'] }),
  changeSink,
  tableSink(src('inquiry_inactivity_preview_items'), {
    stage: 5,
    requires: [{ column: 'preview_id', table: 'inquiry.inactivity_preview' }, LEAD],
    erasedVia: LEAD_PERSON,
  }),
];
