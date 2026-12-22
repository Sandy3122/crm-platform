// The standard messages (notification types) in the tenant export and its restore (M12-03; PADR-062, 030): each type's
// settings, its Locations, and the "patient got this twice" flags. Ids, codes and times only.
import { sql } from '../db/index.ts';
import { type ExportSource, tableSource } from '../export/core.ts';
import { type RestoreSink, sourceOf, tableSink } from '../restore/core.ts';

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
 */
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
      if (rows.length === 0) return { eligible: 0, inserted: 0, changed: [] };
      const picked = rows.map((row) =>
        Object.fromEntries(
          columns.map((c) => [c, ctx.move && c === 'old_sender_off_by' ? null : (row[c] ?? null)]),
        ),
      );
      const locations = ctx.exportRows.get(LOCATIONS.entity) ?? [];
      const wanted = sql`jsonb_to_recordset(${JSON.stringify(locations)}::jsonb) as l(type_code text, location_id uuid)`;
      const r = await sql<{ eligible: number; written: { type_code: string; off: boolean }[] }>`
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
               coalesce((select jsonb_agg(jsonb_build_object('type_code', ins.type_code, 'off', ok.off))
                           from ins join ok on ok.type_code = ins.type_code), '[]'::jsonb) as written`.execute(
        tx.db,
      );
      const written = r.rows[0]?.written ?? [];
      const codes = written.map((w) => w.type_code);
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
      const off = written.filter((w) => w.off).map((w) => w.type_code);
      return {
        eligible: r.rows[0]?.eligible ?? 0,
        inserted: codes.length,
        changed: [],
        ids: codes,
        ...(off.length > 0
          ? { attention: { notification_type_switched_off: { count: off.length, ids: off } } }
          : {}),
      };
    },
  };
}

/** The Locations were written with their type; this only counts them for the report. */
function typeLocationSink(): RestoreSink {
  return {
    entity: LOCATIONS.entity,
    stage: 3,
    erasedRefs: [],
    columns: LOCATIONS.columns as readonly string[],
    async load(tx, rows, ctx) {
      if (rows.length === 0) return { eligible: 0, inserted: 0, changed: [] };
      const now = [...(ctx.inserted.get(TYPES.entity) ?? [])];
      const r = await sql<{ eligible: number; inserted: number }>`
        select count(*)::int as eligible, (count(*) filter (where l.type_code = any(${now}::text[])))::int as inserted
          from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as l(type_code text, location_id uuid)
         where exists (select 1 from platform.notification_type t where t.type_code = l.type_code)
           and exists (select 1 from platform.location p where p.id = l.location_id)`.execute(tx.db);
      return { eligible: r.rows[0]?.eligible ?? 0, inserted: r.rows[0]?.inserted ?? 0, changed: [] };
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
