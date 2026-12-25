// The platform's own entity types the restore loads (M11-12 part 1, M11-13 part 2): configuration by stable id
// (PADR-030: "configuration and resources are referenced by stable ID"), booking setup, bookings and their attendees,
// role assignments (in place only, never giving back access taken away), the bookings' Unite links and the audit history (append-only). Built from the export sources, so the columns
// are the exported ones. Never loaded (platformNotRestored): Memberships (the identity link never leaves, so a person is
// invited again), service clients (their keys never leave) and WhatsApp connections (their secrets never leave): both
// are connected again.
import { audit } from '../audit/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { platformExportSources } from '../export/sources.ts';
import { MAX_OPTIONS } from '../fields/index.ts';
import { isUuid } from '../ids.ts';
import { findPack, getLocationLocale, insertSeededLocale } from '../locale/index.ts';
import { PROGRAM_ROLE_NAMES } from '../policy/index.ts';
import { noteWasOnUnite } from '../tenancy/unite-locations.ts';
import { bookingDetailSinks, listingLostTypes, listingWithoutSlot } from './booking-sinks.ts';
import {
  type LoadCtx,
  type NotRestoredReason,
  type RestoreSink,
  type RoleToCheck,
  sourceOf,
  tableSink,
} from './core.ts';
import { settingsSinks } from './settings-sinks.ts';

const src = (entity: string) => sourceOf(platformExportSources, entity);
const LOCATION = 'platform.location';
const MEMBERSHIP = 'iam.membership';

/**
 * M12-02c: without a settings row (language, holidays, business hours) no message about a visit can be sent. An export of format 1 to 4 does not hold
 * it, so a Location this load brings starts with the pack of its country, as a new one does (src/platform/tenancy/locations.ts). When the export
 * holds the clinic's own row, nothing is written here: `location_locales` loads it, and what the clinic chose wins (M12-06a).
 */
function locationSink(): RestoreSink {
  const base = tableSink(src('locations'), { stage: 0, uniqueBy: ['name'] });
  const among = async (tx: TenantTx, ids: string[]) =>
    ids.length === 0
      ? []
      : tx.db.selectFrom(LOCATION).select(['id', 'country_code']).where('id', 'in', ids).execute();
  return {
    ...base,
    async load(tx, rows, ctx) {
      const ids = rows.map((r) => String(r.id));
      const before = new Set((await among(tx, ids)).map((l) => l.id));
      const result = await base.load(tx, rows, ctx);
      const own = new Set((ctx.exportRows.get('location_locales') ?? []).map((l) => String(l.location_id)));
      for (const l of await among(tx, ids)) {
        const pack = before.has(l.id) || own.has(l.id) ? undefined : findPack(l.country_code);
        // settings that outlived their Location stay as they are
        if (pack && !(await getLocationLocale(tx.db, l.id)))
          await insertSeededLocale(tx.db, l.id, pack, { now: () => ctx.now });
      }
      return result;
    },
  };
}

/**
 * M16-08c: a ready-made field has the same id in every business (inquiry's "Working source"), so the new target of a move
 * already has it. On a move, a definition here with the id of an exported one: nobody changed it (version 1), it takes the
 * exported definition; the business changed it, its changes stay (name, order, retired options) and it gets the exported
 * options it lacks, with their ids, labels and retired mark, as far as MAX_OPTIONS allows. So a moved value names an option
 * that exists; one the limit left out is counted for the check list (`field_options_left_out`, field ids), the value stays
 * and nothing fails. Nothing is merged by label. The fixed columns (type, classification, right, uniqueness) are the same
 * for a ready-made field everywhere and are never rewritten. In place, the business keeps its own.
 */
function fieldDefinitionSink(): RestoreSink {
  const base = tableSink(src('custom_field_definitions'), { stage: 0, uniqueBy: ['entity_type', 'key'] });
  return {
    ...base,
    async load(tx, rows, ctx) {
      const result = await base.load(tx, rows, ctx);
      if (!ctx.move || rows.length === 0) return result;
      await sql`
          update platform.field_definition d
             set label = r.label, required = r.required, options = r.options, filterable = r.filterable,
                 searchable = r.searchable, status = r.status, version = r.version, updated_at = r.updated_at
            from jsonb_populate_recordset(null::platform.field_definition, ${JSON.stringify(rows)}::jsonb) r
           where d.id = r.id and d.entity_type = r.entity_type and d.key = r.key and d.field_type = r.field_type
             and d.classification = r.classification and d.permission = r.permission and d.version = 1
             and (d.label, d.required, d.options, d.filterable, d.searchable, d.status, d.version)
                 is distinct from (r.label, r.required, r.options, r.filterable, r.searchable, r.status, r.version)`.execute(
        tx.db,
      );
      const exported = new Map(rows.map((r) => [String(r.id), r]));
      const ids = [...exported.keys()].filter(isUuid);
      if (ids.length === 0) return result;
      const here = await tx.db
        .selectFrom('platform.field_definition')
        .select(['id', 'entity_type', 'key', 'field_type', 'options', 'version'])
        .where('id', 'in', ids)
        .where('version', '>', 1)
        .execute();
      const leftOut: string[] = [];
      let notAdded = 0;
      for (const d of here) {
        const r = exported.get(d.id);
        if (!r || r.entity_type !== d.entity_type || r.key !== d.key || r.field_type !== d.field_type)
          continue;
        const own = d.options as { id: string }[];
        const has = new Set(own.map((o) => o.id));
        const theirs = Array.isArray(r.options) ? (r.options as { id: string }[]) : [];
        const missing = theirs.filter((o) => !has.has(o.id));
        if (missing.length === 0) continue;
        const room = Math.max(0, MAX_OPTIONS - own.length);
        if (missing.length > room) {
          leftOut.push(d.id);
          notAdded += missing.length - room;
        }
        if (room === 0) continue;
        await tx.db
          .updateTable('platform.field_definition')
          .set({
            options: JSON.stringify([...own, ...missing.slice(0, room)]) as never,
            version: d.version + 1,
            updated_at: ctx.now,
          })
          .where('id', '=', d.id)
          .execute();
      }
      if (leftOut.length === 0) return result;
      return {
        ...result,
        attention: { ...result.attention, field_options_left_out: { count: notAdded, ids: leftOut } },
      };
    },
  };
}

/**
 * The audit history (PADR-030; M11-13): append-only. Rows are only ever inserted by this path, never updated or deleted.
 * In place a row keeps its id (one already there is left alone). On a move the audit table's key is the row id ALONE
 * (one key across tenants), so a row cannot keep its id in a second tenant: it gets an id derived from the target tenant
 * and the original id (md5 of both, as a uuid), the same on every run, so a second move inserts nothing. Every other
 * column is written as exported: the history says what happened in the source, ids and codes only.
 */
function auditSink(): RestoreSink {
  const source = src('audit_entries');
  const columns = source.columns as readonly string[];
  const list = sql.join(columns.map((c) => sql.ref(c)));
  const rest = sql.join(columns.filter((c) => c !== 'id').map((c) => sql.ref(`r.${c}`)));
  const movedId = sql`md5(platform.current_tenant_id()::text || ':' || r.id::text)::uuid`;
  return {
    entity: source.entity,
    stage: 9,
    // an audit row about a record erased since the export (its entity) is not written back (PADR-029: erasure wins)
    erasedRefs: ['entity_id'],
    columns,
    holds: async (tx, rows) =>
      (
        await sql`
          select 1 from unnest(${rows.map((r) => r.id)}::uuid[]) r(id)
           where exists (select 1 from platform.audit_log h where h.id = ${movedId}) limit 1`.execute(tx.db)
      ).rows.length > 0,
    async load(tx, rows, ctx) {
      if (rows.length === 0) return { eligible: 0, inserted: 0, present: 0, changed: [] };
      const picked = rows.map((row) => Object.fromEntries(columns.map((c) => [c, row[c] ?? null])));
      const id = ctx.move ? movedId : sql`r.id`;
      const r = await sql<{ eligible: number; present: number; inserted: number }>`
        with r as (
          select * from jsonb_populate_recordset(null::platform.audit_log, ${JSON.stringify(picked)}::jsonb)
        ), ins as (
          insert into platform.audit_log (${list})
          select ${id}, ${rest} from r
          on conflict (id) do nothing
          returning 1
        )
        select (select count(*) from r)::int as eligible,
               (select count(*) from r where exists (select 1 from platform.audit_log h where h.id = ${id}))::int as present,
               (select count(*) from ins)::int as inserted`.execute(tx.db);
      const { eligible = 0, present = 0, inserted = 0 } = r.rows[0] ?? {};
      return { eligible, present, inserted, changed: [] };
    },
  };
}

/**
 * Role assignments, in place only (M11-13; isolation review of M11-13, finding 2). A restore must never give back access
 * that was taken away after the export, so an exported assignment is written back only when ALL of these hold:
 *  - it names a Membership (a service client's roles are its keys' powers: never restored, listed for review);
 *  - that Membership is a staff Membership and active now (a removed member gets nothing);
 *  - it has no live role assignment now (any live one means its roles were set since: they win);
 *  - no audit row about it was written after the export (an audit row about the Membership that the export does not
 *    hold: removed, reactivated, invite accepted or roles changed since; time-free, so the clocks cannot disagree);
 *  - the grant has not expired;
 *  - its role is not one made for programs (M12-25): such a role is not given to a person, here as in roles.ts.
 * Every other row of a live reference is listed in the report for an administrator (`heldForReview`, ids only). It only
 * ever ADDS a grant to a member who has none, so the last-admin rule (someone keeps roles.manage and members.manage) and
 * the mirror rule (nobody takes away what they could not give) cannot be crossed: nothing is taken away. One audit row
 * per grant restored (`access.role_restored`, ids and codes only).
 */
function roleAssignmentSink(): RestoreSink {
  const source = src('role_assignments');
  const columns = source.columns as readonly string[];
  const list = sql.join(columns.map((c) => sql.ref(c)));
  const fromR = sql.join(columns.map((c) => sql.ref(`r.${c}`)));
  return {
    entity: source.entity,
    stage: 1,
    erasedRefs: [],
    inPlaceOnly: true,
    columns,
    async load(tx, rows, ctx) {
      if (rows.length === 0) return { eligible: 0, inserted: 0, present: 0, changed: [] };
      const picked = rows.map((row) => Object.fromEntries(columns.map((c) => [c, row[c] ?? null])));
      // the audit rows about Memberships the export holds: any other one about a Membership was written after it
      const exportedAudit = (ctx.exportRows.get('audit_entries') ?? [])
        .filter((a) => a.entity_type === 'membership' && typeof a.id === 'string' && isUuid(a.id))
        .map((a) => a.id as string);
      const r = await sql<{
        eligible: number;
        present: number;
        inserted: {
          id: string;
          membership_id: string;
          role_id: string;
          scope_type: string;
          location_id: string | null;
        }[];
        held: string[];
      }>`
        with r as (
          select ${fromR} from jsonb_populate_recordset(null::iam.role_assignment, ${JSON.stringify(picked)}::jsonb) as r
        ), ok as (
          select * from r
          where exists (select 1 from iam.role p where p.id = r.role_id)
            and (r.membership_id is null or exists (select 1 from iam.membership p where p.id = r.membership_id))
            and (r.service_client_id is null or exists (select 1 from iam.service_client p where p.id = r.service_client_id))
            and (r.location_id is null or exists (select 1 from platform.location p where p.id = r.location_id))
        ), present as (
          select ok.id from ok where exists (select 1 from iam.role_assignment a where a.id = ok.id)
        ), grantable as (
          select ok.* from ok
          join iam.membership m on m.id = ok.membership_id
          where m.kind = 'staff' and m.status = 'active'
            and (ok.expires_at is null or ok.expires_at > ${ctx.now})
            and not exists (select 1 from present p where p.id = ok.id)
            and not exists (
              select 1 from iam.role p
              where p.id = ok.role_id and not p.is_system and p.name = any(${[...PROGRAM_ROLE_NAMES]}::text[]))
            and not exists (
              select 1 from iam.role_assignment a
              where a.membership_id = ok.membership_id and (a.expires_at is null or a.expires_at > ${ctx.now}))
            and not exists (
              select 1 from platform.audit_log l
              where l.entity_type = 'membership' and l.entity_id = ok.membership_id
                and l.id <> all(${exportedAudit}::uuid[]))
        ), ins as (
          insert into iam.role_assignment (${list})
          select ${list} from grantable
          on conflict (tenant_id, id) do nothing
          returning id, membership_id, role_id, scope_type, location_id
        )
        select (select count(*) from ok)::int as eligible,
               (select count(*) from present)::int as present,
               coalesce((select jsonb_agg(to_jsonb(ins)) from ins), '[]'::jsonb) as inserted,
               coalesce((select array_agg(ok.id::text order by ok.id) from ok
                          where ok.id not in (select id from present) and ok.id not in (select id from grantable)),
                        '{}') as held`.execute(tx.db);
      const row = r.rows[0];
      const inserted = row?.inserted ?? [];
      for (const g of inserted)
        await audit(tx, {
          actorType: 'system',
          actorId: null,
          action: 'access.role_restored',
          entityType: 'membership',
          entityId: g.membership_id,
          correlationId: ctx.correlationId,
          data: {
            assignment_id: g.id,
            role_id: g.role_id,
            scope_type: g.scope_type,
            ...(g.location_id ? { location_id: g.location_id } : {}),
          },
        });
      const held = row?.held ?? [];
      return {
        eligible: (row?.eligible ?? 0) - held.length,
        inserted: inserted.length,
        present: row?.present ?? 0,
        changed: [],
        ids: inserted.map((g) => g.id),
        held,
      };
    },
  };
}

interface PermissionChange {
  role_id: string;
  permission: string;
  /** some change since the export took it away */
  taken: boolean;
  /** the last change since the export took it away */
  last_taken: boolean;
}

/**
 * The changes of these roles' permissions that the export does not hold, so they were made after it (by audit id: no clock
 * is compared). A move writes the export's audit rows under a derived id (auditSink), so those are not new either.
 */
async function permissionChangesSince(
  tx: TenantTx,
  roleIds: readonly string[],
  ctx: LoadCtx,
): Promise<Map<string, PermissionChange>> {
  const exported = (ctx.exportRows.get('audit_entries') ?? [])
    .filter((a) => a.action === 'role_permission.changed' && typeof a.id === 'string' && isUuid(a.id))
    .map((a) => a.id as string);
  const idHere = ctx.move
    ? sql`md5(platform.current_tenant_id()::text || ':' || e.id::text)::uuid`
    : sql`e.id`;
  const r = await sql<PermissionChange>`
    select l.entity_id::text as role_id, l.data ->> 'permission' as permission,
           bool_or(l.data ->> 'granted' = 'false') as taken,
           (array_agg(l.data ->> 'granted' order by l.at desc, l.id desc))[1] = 'false' as last_taken
      from platform.audit_log l
     where l.entity_type = 'role' and l.action = 'role_permission.changed'
       and l.entity_id = any(${[...new Set(roleIds)]}::uuid[])
       and not exists (select 1 from unnest(${exported}::uuid[]) as e(id) where l.id = ${idHere})
     group by 1, 2`.execute(tx.db);
  return new Map(r.rows.map((c) => [`${c.role_id} ${c.permission}`, c]));
}

/**
 * A role's permissions (M11-13 review, M12-02h). Nobody's access is ever widened without a person:
 *  - they are written only with a role THIS run inserts, in its transaction, so a role is there with its permissions or not
 *    at all. A role that was in the target keeps exactly its live permissions;
 *  - a permission taken away since the export does not come back, not even with a role that was lost afterwards;
 *  - what a role lacks and no change since the export explains is listed by role, for a person to check: a load that stopped
 *    before M12-02h, lost rows, or a change by hand in the database. Nothing can tell these apart.
 */
function rolePermissionSink(): RestoreSink {
  const base = tableSink(src('role_permissions'), {
    stage: 1,
    requires: [{ column: 'role_id', table: 'iam.role' }],
    onlyInto: { column: 'role_id', entity: 'roles' },
  });
  const keyOf = (row: Record<string, unknown>) => `${row.role_id} ${row.permission}`;
  return {
    ...base,
    async loadInto(tx, roleIds, ctx) {
      const since = await permissionChangesSince(tx, roleIds, ctx);
      const mayReturn = (ctx.exportRows.get(base.entity) ?? []).filter(
        (row) => !since.get(keyOf(row))?.taken,
      );
      await base.loadInto?.(tx, roleIds, {
        ...ctx,
        exportRows: new Map(ctx.exportRows).set(base.entity, mayReturn),
      });
    },
    async load(tx, rows, ctx) {
      const loaded = await base.load(tx, rows, ctx);
      if (loaded.eligible === loaded.inserted + loaded.present) return loaded;
      const lacking = await sql<{ role_id: string; name: string; permission: string }>`
        select o.id::text as role_id, o.name, r.permission
          from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as r(role_id uuid, permission text)
          join iam.role o on o.id = r.role_id
         where not exists (select 1 from iam.role_permission p where p.role_id = r.role_id and p.permission = r.permission)
         order by o.name, r.permission`.execute(tx.db);
      const since = await permissionChangesSince(
        tx,
        lacking.rows.map((l) => l.role_id),
        ctx,
      );
      const ours = new Set(ctx.inserted.get('roles') ?? []);
      const roles = new Map<string, RoleToCheck>();
      for (const l of lacking.rows) {
        // a live role whose permission the clinic took away and left so: its own choice, nothing to check
        if (!ours.has(l.role_id) && since.get(keyOf({ ...l }))?.last_taken) continue;
        const role = roles.get(l.role_id) ?? { roleId: l.role_id, name: l.name, permissions: [] };
        role.permissions.push(l.permission);
        roles.set(l.role_id, role);
      }
      const list = [...roles.values()];
      if (list.length === 0) return loaded;
      return {
        ...loaded,
        attention: {
          role_permissions_left_out: {
            count: list.reduce((n, x) => n + x.permissions.length, 0),
            ids: list.map((x) => x.roleId),
            roles: list,
          },
        },
      };
    },
  };
}

/**
 * A booking's link to its Unite appointment (M11-13; isolation review of M11-13, finding 1). Restored with the booking,
 * in place and on a move, so the next scheduled Unite poll finds the appointment already linked and changes nothing:
 * without it the poll would load the same appointment again as a NEW booking, with its confirmations and reminders. It
 * needs the booking and the Unite connection in the target: on a move the connection is not there (connections are
 * connected again), so the links are counted as missing references. A link that collides with a live one under any key
 * (the appointment is linked to another booking now) is left as it is.
 */
const externalLinkWriter = tableSink(src('booking_external_links'), {
  // after the attendees (stage 3): a link loads only when its booking has an attendee in the target
  stage: 4,
  skipAnyConflict: true,
  requires: [
    { column: 'booking_id', table: 'platform.booking' },
    { column: 'unite_connection_id', table: 'platform.unite_connection' },
  ],
  // re-audit of M11-13: a link whose booking has an erased attendee never comes back. Its fingerprint hashes the
  // person's Unite PIN (the erasure overwrote it), and without the attendee the poll's change path would fail on every
  // run and stop the Location syncing
  erasedVia: {
    column: 'booking_id',
    entity: 'booking_attendees',
    parentColumn: 'booking_id',
    personColumn: 'contact_id',
    when: 'any',
  },
  requiresRow: { column: 'booking_id', table: 'platform.booking_attendee', refColumn: 'booking_id' },
});
const bookingExternalLinkSink: RestoreSink = {
  ...externalLinkWriter,
  async load(tx, rows, ctx) {
    // in place: a link whose connection is lost is not loaded, and then nothing else says that Unite runs the Location. An
    // export made before M12-06b names the Locations nowhere but here
    if (!ctx.move && rows.length > 0) {
      const of = JSON.stringify(rows.map((r) => ({ b: r.booking_id, c: r.unite_connection_id })));
      const lost = await sql<{ id: string }>`
        select distinct k.location_id as id from jsonb_to_recordset(${of}::jsonb) as x(b uuid, c uuid)
          join platform.booking k on k.id = x.b
         where not exists (select 1 from platform.unite_connection u where u.id = x.c)`.execute(tx.db);
      await noteWasOnUnite(
        tx,
        lost.rows.map((l) => l.id),
        ctx.correlationId,
      );
    }
    return externalLinkWriter.load(tx, rows, ctx);
  },
};

export const platformRestoreSinks: readonly RestoreSink[] = [
  locationSink(),
  fieldDefinitionSink(),
  // a role whose name (or the one system role, "Tenant admin") already exists in the target stays the target's own; the
  // source role's permissions then have no role and are counted as missing references, never attached to another role
  tableSink(src('roles'), { stage: 0, skipAnyConflict: true }),
  rolePermissionSink(),
  // M11-13: a role assignment names a Membership or a service client of the tenant: in place only (on a move the
  // source's people are invited again in the new tenant, and their roles assigned there); see roleAssignmentSink
  roleAssignmentSink(),
  // booking setup: configuration with a natural key (a service's name; a Resource's name in its Location), so a clash
  // with the target's own is left out like a role's
  tableSink(src('booking_services'), { stage: 0, skipAnyConflict: true, feed: 'booking_service' }),
  listingLostTypes(
    tableSink(src('bookable_resources'), {
      stage: 1,
      skipAnyConflict: true,
      requires: [
        { column: 'location_id', table: LOCATION },
        { column: 'resource_type_id', table: 'platform.resource_type' },
        { column: 'membership_id', table: MEMBERSHIP },
      ],
      // the doctor's Membership of the source tenant means nothing in the new one: linked again there
      clearOnMove: ['membership_id'],
      feed: 'bookable_resource',
    }),
  ),
  listingWithoutSlot(
    tableSink(src('bookings'), {
      stage: 2,
      requires: [
        { column: 'location_id', table: LOCATION },
        { column: 'service_id', table: 'platform.booking_service' },
      ],
      selfRef: 'rebooked_booking_id',
      feed: 'booking',
      // re-audit of M11-13: a booking whose exported attendees are ALL erased people has nothing left to restore (its
      // attendee rows stay out): it stays out too and the people are counted (a group booking with others comes back)
      erasedVia: {
        column: 'id',
        entity: 'booking_attendees',
        parentColumn: 'booking_id',
        personColumn: 'contact_id',
        when: 'all',
      },
    }),
  ),
  tableSink(src('booking_attendees'), {
    stage: 3,
    erasedRefs: ['contact_id'],
    requires: [
      { column: 'booking_id', table: 'platform.booking' },
      { column: 'contact_id', table: 'contact.contact' },
    ],
    selfRef: 'rebooked_attendee_id',
  }),
  bookingExternalLinkSink,
  ...bookingDetailSinks,
  ...settingsSinks,
  auditSink(),
];

/** The platform's exported entity types no restore loads, and why (see NotRestoredReason). */
export const platformNotRestored: Readonly<Record<string, NotRestoredReason>> = {
  memberships: 'invite_again',
  service_clients: 'reconnect',
  whatsapp_connections: 'reconnect',
  // M12-05: the clinic connects its Page again; the forms load onto a route that only holds the history
  lead_form_pages: 'reconnect',
  meta_page_connections: 'reconnect',
  // their keys and full addresses never leave: added again under a client of the target
  webhook_endpoints: 'reconnect',
  webhook_subscriptions: 'reconnect',
  // M12-06a: an old grant or approval must never open anything again
  emergency_access_grants: 'history_only',
  operator_access_requests: 'history_only',
};
