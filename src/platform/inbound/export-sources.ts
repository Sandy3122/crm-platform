// Website forms, lead-form questions, field maps and the answers no map could place, in the tenant export and its restore
// (M12-05; PADR-029, 030). Set-up and history only: nothing here is an entry to process, so no Lead is made by a load.
//
// A Meta lead form belongs to a route (the Page of the clinic on this platform). The connection itself is made again by the
// clinic. So each route the rows name and that is not here gets a row that only holds the history: disconnected (the database
// never lets that change), so it receives nothing. It keeps the Page id: when the clinic connects the Page again, the connect
// finds the field maps of the earlier route by it (copyFieldMappingsFromEarlierRoute).
//
// An answer belongs to an inbox entry, and the raw entries are not exported. An answer that is loaded gets an empty entry that is
// already processed, under a name no lead or submission can have, so it hides none and is never processed.
import { createHash } from 'node:crypto';
import { sql, type TenantTx } from '../db/index.ts';
import { type ExportSource, tableSource } from '../export/core.ts';
import { isUuid } from '../ids.ts';
import { keepPageRoutesAsHistory } from '../leadads/connection.ts';
import { type RestoreSink, sourceOf, tableSink } from '../restore/core.ts';

export const formExportSources: readonly ExportSource[] = [
  // M12-06b: which Page is connected, without its token. Never loaded: the clinic connects the Page again
  tableSource({
    entity: 'meta_page_connections',
    table: 'inbound.meta_page_connection',
    columns: [
      'id',
      'page_id',
      'page_name',
      'default_location_id',
      'status',
      'connected_at',
      'removed_at',
      'created_at',
    ],
  }),
  tableSource({
    entity: 'lead_form_pages',
    table: 'inbound.route',
    columns: ['id', 'external_id', 'connected_at', 'disconnected_at'],
    where: sql<boolean>`t.system = 'meta_leadgen'`,
  }),
  tableSource({
    entity: 'hosted_forms',
    table: 'inbound.hosted_form',
    columns: [
      'id',
      'form_key',
      'allowed_origins',
      'rate_limit_per_minute',
      'rate_limit_per_source_per_minute',
      'status',
      'created_at',
    ],
  }),
  // M16-03a (format 9): the websites of the tracking script, with their public key, so the script on the site goes on working
  tableSource({
    entity: 'websites',
    table: 'inbound.website',
    columns: [
      'id',
      'name',
      'public_key',
      'allowed_origins',
      'consent_mode',
      'status',
      'last_seen_at',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  // M16-05a (format 10): the incoming webhooks, with their address. Never their secret, test, marks or salt: a loaded source is
  // paused and has no secret until somebody makes a new one
  tableSource({
    entity: 'lead_sources',
    table: 'inbound.lead_source',
    columns: [
      'id',
      'name',
      'public_id',
      'location_id',
      'source_category',
      'status',
      'id_path',
      'rate_limit_per_minute',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'form_questions',
    table: 'inbound.form_question',
    columns: [
      'id',
      'route_id',
      'form_id',
      'field_key',
      'label',
      'question_type',
      'first_seen_at',
      'last_seen_at',
    ],
  }),
  tableSource({
    entity: 'form_field_maps',
    table: 'inbound.form_field_map',
    columns: [
      'id',
      'route_id',
      'hosted_form_id',
      'lead_source_id',
      'form_id',
      'field_key',
      'kind',
      'target',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'unmapped_answers',
    table: 'inbound.unmapped_answer',
    columns: [
      'id',
      'route_id',
      'hosted_form_id',
      'lead_source_id',
      'form_id',
      'field_key',
      'reason',
      'raw_values',
      'inbox_id',
      'contact_id',
      'created_at',
    ],
    // an answer without a Contact holds no values (the table refuses them)
    where: sql<boolean>`(t.contact_id is null or exists (
      select 1 from contact.contact c where c.id = t.contact_id and c.status <> 'erased'))`,
  }),
];

const src = (entity: string) => sourceOf(formExportSources, entity);
const ROUTE = { column: 'route_id', table: 'inbound.route' };
const HOSTED = { column: 'hosted_form_id', table: 'inbound.hosted_form' };
const LEAD_SOURCE = { column: 'lead_source_id', table: 'inbound.lead_source' };
const NAME_A_ROUTE = ['form_questions', 'form_field_maps', 'unmapped_answers'];

/**
 * The id of the history route that stands for `routeId` in this tenant. A route id is unique over all tenants, so a moved clinic
 * cannot keep it. Always the same id for the same two, so a second run finds what the first one made; and in the time order of
 * the original ids, because "the newest earlier route" is asked by id.
 */
export function historyRouteId(tenantId: string, routeId: string): string {
  const h = createHash('sha256').update(`history-route:${tenantId}:${routeId}`).digest('hex');
  return `${routeId.slice(0, 13)}-7${h.slice(0, 3)}-8${h.slice(3, 6)}-${h.slice(6, 18)}`;
}

const routeIdsOf = (rows: readonly Record<string, unknown>[]): string[] => [
  ...new Set(rows.map((r) => r.route_id).filter(isUuid)),
];

const withHistoryRoutes: NonNullable<RestoreSink['before']> = async (db, c) => {
  const named = new Set(NAME_A_ROUTE.flatMap((e) => routeIdsOf(c.exportRows.get(e) ?? [])));
  const pages = (c.exportRows.get('lead_form_pages') ?? []).filter((p) => named.has(String(p.id)));
  await keepPageRoutesAsHistory(
    db,
    c.clock,
    c.tenantId,
    pages.map((p) => ({
      id: String(p.id),
      historyId: historyRouteId(c.tenantId, String(p.id)),
      pageId: String(p.external_id),
      connectedAt: new Date(String(p.connected_at)),
      endedAt: p.disconnected_at ? new Date(String(p.disconnected_at)) : null,
    })),
    c,
  );
};

/** The rows with the route that stands for theirs here; a route that is not here at all stays as it is (a missing reference). */
async function onRoutesHere(
  tx: TenantTx,
  rows: readonly Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const ids = routeIdsOf(rows);
  if (ids.length === 0) return [...rows];
  const tenant = await sql<{ id: string }>`select platform.current_tenant_id() as id`.execute(tx.db);
  const standIn = new Map(ids.map((id) => [id, historyRouteId(tenant.rows[0]?.id as string, id)]));
  const r = await sql<{ id: string }>`
    select id from inbound.route
     where system = 'meta_leadgen' and id = any(${[...ids, ...standIn.values()]}::uuid[])`.execute(tx.db);
  const here = new Set(r.rows.map((x) => x.id));
  return rows.map((row) => {
    const own = String(row.route_id);
    const other = standIn.get(own);
    return !here.has(own) && other && here.has(other) ? { ...row, route_id: other } : row;
  });
}

/**
 * A map or an answer of a lead source names it twice: `lead_source_id` (an id) and `form_id` (text, the same id). The database
 * compares the two, and an export file may hold its ids in capitals: only an id is read without regard to them.
 */
const sameSourceId = (row: Record<string, unknown>): Record<string, unknown> =>
  typeof row.lead_source_id === 'string' && typeof row.form_id === 'string'
    ? { ...row, form_id: row.form_id.toLowerCase() }
    : row;

function onHistoryRoutes(sink: RestoreSink): RestoreSink {
  return {
    ...sink,
    before: withHistoryRoutes,
    load: async (tx, rows, ctx) => sink.load(tx, (await onRoutesHere(tx, rows)).map(sameSourceId), ctx),
  };
}

const LOCATION = { column: 'location_id', table: 'platform.location' };

/**
 * A loaded lead source is `paused` and has no secret (secrets are never exported): its tool's deliveries are refused until
 * somebody makes a new secret and switches it on again. Its address and map stay. A removed one stays removed.
 */
function pausedSources(sink: RestoreSink): RestoreSink {
  return {
    ...sink,
    load: (tx, rows, ctx) =>
      sink.load(
        tx,
        rows.map((r) => ({ ...r, status: r.status === 'removed' ? 'removed' : 'paused' })),
        ctx,
      ),
  };
}

const LIVE_CONTACT = sql<boolean>`(r.contact_id is null or exists (
  select 1 from contact.contact p where p.id = r.contact_id and p.status <> 'erased'))`;

const answers = tableSink(src('unmapped_answers'), {
  stage: 4,
  erasedRefs: ['contact_id'],
  requires: [ROUTE, HOSTED, LEAD_SOURCE, { column: 'inbox_id', table: 'inbound.inbox' }],
  where: LIVE_CONTACT,
  // same field of the same entry: it is the same answer
  skipAnyConflict: true,
});

/**
 * The empty, processed entries the answers of this batch belong to; only for answers that will be loaded. An entry of a lead
 * source carries the outcome `created` (an unmapped answer is written when its lead is made): the database refuses a processed
 * `lead_webhook` entry without one.
 */
async function historyEntries(tx: TenantTx, rows: readonly Record<string, unknown>[]): Promise<void> {
  await sql`
    insert into inbound.inbox
      (id, route_id, hosted_form_id, lead_source_id, system, vendor_event_id, event_type, payload, received_at, processed,
       processed_at, source, lead_outcome)
    select distinct on (r.inbox_id) r.inbox_id, r.route_id, r.hosted_form_id, r.lead_source_id,
           case when r.lead_source_id is not null then 'lead_webhook'
                when r.hosted_form_id is null then 'meta_leadgen' else 'hosted_form' end,
           'history:' || r.inbox_id::text, 'history', '{}'::jsonb, r.created_at, true, r.created_at,
           case when r.hosted_form_id is null then 'webhook' else 'hosted_form' end,
           case when r.lead_source_id is not null then 'created' end
      from jsonb_populate_recordset(null::inbound.unmapped_answer, ${JSON.stringify(rows)}::jsonb) r
     where ${LIVE_CONTACT}
       and (r.route_id is null or exists (select 1 from inbound.route p where p.id = r.route_id))
       and (r.hosted_form_id is null or exists (select 1 from inbound.hosted_form p where p.id = r.hosted_form_id))
       and (r.lead_source_id is null or exists (select 1 from inbound.lead_source p where p.id = r.lead_source_id))
     order by r.inbox_id, r.created_at
    on conflict (tenant_id, id) do nothing`.execute(tx.db);
}

export const formRestoreSinks: readonly RestoreSink[] = [
  tableSink(src('hosted_forms'), { stage: 0, uniqueBy: ['form_key'] }),
  // a key the target holds already (with another id): that website stays, the exported one is left out; the move goes on
  tableSink(src('websites'), { stage: 0, skipAnyConflict: true }),
  // M16-05a: after the Locations (stage 0). An address the target holds already (with another id): that source stays, the
  // exported one is left out with its map; the move goes on
  pausedSources(tableSink(src('lead_sources'), { stage: 1, requires: [LOCATION], skipAnyConflict: true })),
  // same field of the same form: the question or map that is here is the newer one
  onHistoryRoutes(tableSink(src('form_questions'), { stage: 1, requires: [ROUTE], skipAnyConflict: true })),
  // stage 2: after the lead sources
  onHistoryRoutes(
    tableSink(src('form_field_maps'), {
      stage: 2,
      requires: [ROUTE, HOSTED, LEAD_SOURCE],
      skipAnyConflict: true,
    }),
  ),
  onHistoryRoutes({
    ...answers,
    async load(tx, rows, ctx) {
      if (rows.length > 0) await historyEntries(tx, rows);
      return answers.load(tx, rows, ctx);
    },
  }),
];
