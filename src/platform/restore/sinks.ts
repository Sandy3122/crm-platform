// The platform's own entity types the restore loads (M11-12 part 1, M11-13 part 2): configuration by stable id
// (PADR-030: "configuration and resources are referenced by stable ID"), booking setup, bookings and their attendees,
// role assignments (in place only) and the audit history (append-only). Built from the export sources, so the columns
// are the exported ones. Never loaded (platformNotRestored): Memberships (the identity link never leaves, so a person is
// invited again), service clients (their keys never leave) and WhatsApp connections (their secrets never leave): both
// are connected again.
import { sql } from '../db/index.ts';
import { platformExportSources } from '../export/sources.ts';
import { type NotRestoredReason, type RestoreSink, sourceOf, tableSink } from './core.ts';

const src = (entity: string) => sourceOf(platformExportSources, entity);
const LOCATION = 'platform.location';
const MEMBERSHIP = 'iam.membership';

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
  return {
    entity: source.entity,
    stage: 9,
    erasedRefs: [],
    columns,
    async load(tx, rows, ctx) {
      if (rows.length === 0) return { eligible: 0, inserted: 0, changed: [] };
      const picked = rows.map((row) => Object.fromEntries(columns.map((c) => [c, row[c] ?? null])));
      const id = ctx.move
        ? sql`md5(platform.current_tenant_id()::text || ':' || r.id::text)::uuid`
        : sql`r.id`;
      const r = await sql<{ eligible: number; inserted: number }>`
        with r as (
          select * from jsonb_populate_recordset(null::platform.audit_log, ${JSON.stringify(picked)}::jsonb)
        ), ins as (
          insert into platform.audit_log (${list})
          select ${id}, ${rest} from r
          on conflict (id) do nothing
          returning 1
        )
        select (select count(*) from r)::int as eligible, (select count(*) from ins)::int as inserted`.execute(
        tx.db,
      );
      return { eligible: r.rows[0]?.eligible ?? 0, inserted: r.rows[0]?.inserted ?? 0, changed: [] };
    },
  };
}

export const platformRestoreSinks: readonly RestoreSink[] = [
  tableSink(src('locations'), { stage: 0 }),
  tableSink(src('custom_field_definitions'), { stage: 0 }),
  // a role whose name (or the one system role, "Tenant admin") already exists in the target stays the target's own; the
  // source role's permissions then have no role and are counted as missing references, never attached to another role
  tableSink(src('roles'), { stage: 0, skipAnyConflict: true }),
  tableSink(src('role_permissions'), { stage: 1, requires: [{ column: 'role_id', table: 'iam.role' }] }),
  // M11-13: a role assignment names a Membership or a service client of the tenant: in place only (on a move the
  // source's people are invited again in the new tenant, and their roles assigned there)
  tableSink(src('role_assignments'), {
    stage: 1,
    inPlaceOnly: true,
    requires: [
      { column: 'role_id', table: 'iam.role' },
      { column: 'membership_id', table: MEMBERSHIP },
      { column: 'service_client_id', table: 'iam.service_client' },
      { column: 'location_id', table: LOCATION },
    ],
  }),
  // booking setup: configuration with a natural key (a service's name; a Resource's name in its Location), so a clash
  // with the target's own is left out like a role's
  tableSink(src('booking_services'), { stage: 0, skipAnyConflict: true, feed: 'booking_service' }),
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
  tableSink(src('bookings'), {
    stage: 2,
    requires: [
      { column: 'location_id', table: LOCATION },
      { column: 'service_id', table: 'platform.booking_service' },
    ],
    selfRef: 'rebooked_booking_id',
    feed: 'booking',
  }),
  tableSink(src('booking_attendees'), {
    stage: 3,
    erasedRefs: ['contact_id'],
    requires: [
      { column: 'booking_id', table: 'platform.booking' },
      { column: 'contact_id', table: 'contact.contact' },
    ],
    selfRef: 'rebooked_attendee_id',
  }),
  auditSink(),
];

/** The platform's exported entity types no restore loads, and why (see NotRestoredReason). */
export const platformNotRestored: Readonly<Record<string, NotRestoredReason>> = {
  memberships: 'invite_again',
  service_clients: 'reconnect',
  whatsapp_connections: 'reconnect',
};
