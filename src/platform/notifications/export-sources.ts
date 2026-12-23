// The standard messages (notification types) in the tenant export and its restore (M12-03; PADR-062, 030): each type's
// settings, its Locations, and the "patient got this twice" flags. Ids, codes and times only.
import { sql, type TenantTx } from '../db/index.ts';
import { type ExportSource, tableSource } from '../export/core.ts';
import { type RestoreAttention, type RestoreSink, sourceOf, tableSink } from '../restore/core.ts';

export const notificationExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'notification_types',
    table: 'platform.notification_type',
    columns: [
      'type_code',
      'enabled',
      'start_at',
      'old_sender_off_at',
      'old_sender_off_by',
      'template_name',
      'template_language',
      'offset_minutes',
      'workflow_id',
      'backfill_armed_at',
      'backfill_armed_runs',
      'switched_off_at',
      'version',
      'created_at',
      'updated_at',
    ],
    key: [{ column: 'type_code', type: 'text' }],
  }),
  tableSource({
    entity: 'notification_type_locations',
    table: 'platform.notification_type_location',
    columns: ['type_code', 'location_id'],
    key: [
      { column: 'type_code', type: 'text' },
      { column: 'location_id', type: 'uuid' },
    ],
  }),
  tableSource({
    entity: 'notification_duplicate_flags',
    table: 'platform.notification_duplicate_flag',
    columns: ['id', 'type_code', 'conversation_id', 'flagged_by', 'flagged_at'],
  }),
];

const src = (entity: string) => sourceOf(notificationExportSources, entity);
const TYPES = src('notification_types');
const LOCATIONS = src('notification_type_locations');

/**
 * A type and its Locations, in ONE transaction. No Location row means "every Location", so a type that is there without
 * its rows (a load that stopped in between) would send for Locations the clinic left out. A live type keeps its own
 * settings and its own list.
 *
 * The type comes back switched off, and is reported, when one of its Locations is not in the target or its workflow is not
 * active there. On a move, a type the new tenant only started to set up (never on, no workflow) gives way.
 *
 * On a move the one backfill counts as not done: the runs it armed are ended, so it must be possible to arm again.
 */
const CLEARED_ON_MOVE = ['old_sender_off_by', 'backfill_armed_at', 'backfill_armed_runs'];
function typeSink(): RestoreSink {
  const columns = TYPES.columns as readonly string[];
  const list = sql.join(columns.map((c) => sql.ref(c)));
  const set = sql.join(
    columns.filter((c) => c !== 'type_code').map((c) => sql`${sql.ref(c)} = ${sql.ref(`excluded.${c}`)}`),
  );
  return {
    entity: TYPES.entity,
    stage: 2,
    erasedRefs: [],
    columns,
    async load(tx, rows, ctx) {
      if (rows.length === 0) return { eligible: 0, inserted: 0, present: 0, changed: [] };
      const picked = rows.map((row) =>
        Object.fromEntries(
          columns.map((c) => [c, ctx.move && CLEARED_ON_MOVE.includes(c) ? null : (row[c] ?? null)]),
        ),
      );
      const locations = ctx.exportRows.get(LOCATIONS.entity) ?? [];
      const wanted = sql`jsonb_to_recordset(${JSON.stringify(locations)}::jsonb) as l(type_code text, location_id uuid)`;
      const r = await sql<{ eligible: number; present: number; written: string[] }>`
        with r as (
          select r.*,
                 r.enabled and (
                   exists (select 1 from ${wanted} where l.type_code = r.type_code
                              and not exists (select 1 from platform.location p where p.id = l.location_id))
                   or not exists (select 1 from platform.workflow w where w.id = r.workflow_id and w.status = 'active')
                 ) as off
            from jsonb_populate_recordset(null::platform.notification_type, ${JSON.stringify(picked)}::jsonb) as r
        ), ok as (
          select * from r
           where r.workflow_id is null or exists (select 1 from platform.workflow w where w.id = r.workflow_id)
        ), ins as (
          insert into platform.notification_type as t (${list})
          select ${sql.join(
            columns.map((c) =>
              c === 'enabled'
                ? sql`ok.enabled and not ok.off`
                : c === 'switched_off_at'
                  ? sql`case when ok.off then ${ctx.now}::timestamptz else ok.switched_off_at end`
                  : sql.ref(`ok.${c}`),
            ),
          )} from ok
          on conflict (tenant_id, type_code) do update set ${set}
            where ${ctx.move} and not t.enabled and t.workflow_id is null and t.created_at <> excluded.created_at
          returning t.type_code
        )
        select (select count(*) from ok)::int as eligible,
               (select count(*) from ok where ok.type_code not in (select type_code from ins)
                  and exists (select 1 from platform.notification_type h where h.type_code = ok.type_code))::int as present,
               array(select type_code from ins order by 1) as written`.execute(tx.db);
      const codes = r.rows[0]?.written ?? [];
      if (codes.length > 0) {
        await sql`delete from platform.notification_type_location where type_code = any(${codes}::text[])`.execute(
          tx.db,
        );
        await sql`
          insert into platform.notification_type_location (type_code, location_id)
          select l.type_code, l.location_id from ${wanted}
           where l.type_code = any(${codes}::text[])
             and exists (select 1 from platform.location p where p.id = l.location_id)`.execute(tx.db);
      }
      const attention = await typesToCheck(tx, picked);
      return {
        eligible: r.rows[0]?.eligible ?? 0,
        inserted: codes.length,
        present: r.rows[0]?.present ?? 0,
        changed: [],
        ids: codes,
        attention,
      };
    },
  };
}

/**
 * What a person must check, read back from the database, so that a second run after a stopped load says the same:
 *  - switched off by a load: on in the export, off here, and nobody changed it since (every switch raises the version);
 *  - on, but a connection it sends through has no template that may go out (or there is no connection yet, as after a move).
 */
async function typesToCheck(
  tx: TenantTx,
  rows: readonly Record<string, unknown>[],
): Promise<Record<string, RestoreAttention>> {
  const usable = sql`p.template_name = t.template_name and p.language = t.template_language
    and p.meta_status = 'APPROVED' and p.effective_category = 'transactional' and not p.awaiting_platform_category`;
  const r = await sql<{ off: string[]; bare: string[] }>`
    with t as (
      select t.*, r.enabled as was_on, r.version as was_version, r.updated_at as was_updated_at
        from platform.notification_type t
        join jsonb_populate_recordset(null::platform.notification_type, ${JSON.stringify(rows)}::jsonb) as r
          on r.type_code = t.type_code
    )
    select array(select t.type_code from t
                  where t.was_on and not t.enabled and t.version = t.was_version and t.updated_at = t.was_updated_at
                  order by 1) as off,
           array(select t.type_code from t
                  where t.enabled and (
                    not exists (select 1 from inbound.whatsapp_template p where ${usable})
                    or exists (
                      select 1 from inbound.connection_location c
                       where (not exists (select 1 from platform.notification_type_location l where l.type_code = t.type_code)
                              or exists (select 1 from platform.notification_type_location l
                                          where l.type_code = t.type_code and l.location_id = c.location_id))
                         and not exists (select 1 from inbound.whatsapp_template p
                                          where p.connection_id = c.connection_id and ${usable})))
                  order by 1) as bare`.execute(tx.db);
  const { off, bare } = r.rows[0] ?? { off: [], bare: [] };
  return {
    ...(off.length > 0 ? { notification_type_switched_off: { count: off.length, ids: off } } : {}),
    ...(bare.length > 0 ? { notification_type_without_template: { count: bare.length, ids: bare } } : {}),
  };
}

/** The Locations were written with their type; this only counts them. One the clinic took off its live type is left out. */
function typeLocationSink(): RestoreSink {
  return {
    entity: LOCATIONS.entity,
    stage: 3,
    erasedRefs: [],
    columns: LOCATIONS.columns as readonly string[],
    async load(tx, rows, ctx) {
      if (rows.length === 0) return { eligible: 0, inserted: 0, present: 0, changed: [] };
      const now = [...(ctx.inserted.get(TYPES.entity) ?? [])];
      const r = await sql<{ eligible: number; present: number; inserted: number }>`
        select count(*)::int as eligible, (count(*) filter (where l.type_code = any(${now}::text[])))::int as inserted,
               (count(*) filter (where l.type_code <> all(${now}::text[]) and exists (
                  select 1 from platform.notification_type_location h
                   where h.type_code = l.type_code and h.location_id = l.location_id)))::int as present
          from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as l(type_code text, location_id uuid)
         where exists (select 1 from platform.notification_type t where t.type_code = l.type_code)
           and exists (select 1 from platform.location p where p.id = l.location_id)`.execute(tx.db);
      const { eligible = 0, present = 0, inserted = 0 } = r.rows[0] ?? {};
      return { eligible, present, inserted, changed: [] };
    },
  };
}

export const notificationRestoreSinks: readonly RestoreSink[] = [
  typeSink(),
  typeLocationSink(),
  // a flag names a WhatsApp conversation. Until M12-04 loads those, a move counts the flags as missing a reference
  tableSink(src('notification_duplicate_flags'), {
    stage: 8,
    skipAnyConflict: true,
    requires: [{ column: 'conversation_id', table: 'inbound.whatsapp_conversation' }],
    clearOnMove: ['flagged_by'],
  }),
];
