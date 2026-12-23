// The platform's own entity types the restore loads (M11-12 part 1, M11-13 part 2): configuration by stable id
// (PADR-030: "configuration and resources are referenced by stable ID"), booking setup, bookings and their attendees,
// role assignments (in place only, never giving back access taken away), the bookings' Unite links and the audit history (append-only). Built from the export sources, so the columns
// are the exported ones. Never loaded (platformNotRestored): Memberships (the identity link never leaves, so a person is
// invited again), service clients (their keys never leave) and WhatsApp connections (their secrets never leave): both
// are connected again.
import { audit } from '../audit/index.ts';
import { sql } from '../db/index.ts';
import { platformExportSources } from '../export/sources.ts';
import { isUuid } from '../ids.ts';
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
    // an audit row about a record erased since the export (its entity) is not written back (PADR-029: erasure wins)
    erasedRefs: ['entity_id'],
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

/**
 * Role assignments, in place only (M11-13; isolation review of M11-13, finding 2). A restore must never give back access
 * that was taken away after the export, so an exported assignment is written back only when ALL of these hold:
 *  - it names a Membership (a service client's roles are its keys' powers: never restored, listed for review);
 *  - that Membership is a staff Membership and active now (a removed member gets nothing);
 *  - it has no live role assignment now (any live one means its roles were set since: they win);
 *  - no audit row about it was written after the export (an audit row about the Membership that the export does not
 *    hold: removed, reactivated, invite accepted or roles changed since; time-free, so the clocks cannot disagree);
 *  - the grant has not expired.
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
      if (rows.length === 0) return { eligible: 0, inserted: 0, changed: [] };
      const picked = rows.map((row) => Object.fromEntries(columns.map((c) => [c, row[c] ?? null])));
      // the audit rows about Memberships the export holds: any other one about a Membership was written after it
      const exportedAudit = (ctx.exportRows.get('audit_entries') ?? [])
        .filter((a) => a.entity_type === 'membership' && typeof a.id === 'string' && isUuid(a.id))
        .map((a) => a.id as string);
      const r = await sql<{
        eligible: number;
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
        changed: [],
        ids: inserted.map((g) => g.id),
        held,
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
const bookingExternalLinkSink = tableSink(src('booking_external_links'), {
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

export const platformRestoreSinks: readonly RestoreSink[] = [
  tableSink(src('locations'), { stage: 0, uniqueBy: ['name'] }),
  tableSink(src('custom_field_definitions'), { stage: 0, uniqueBy: ['entity_type', 'key'] }),
  // a role whose name (or the one system role, "Tenant admin") already exists in the target stays the target's own; the
  // source role's permissions then have no role and are counted as missing references, never attached to another role
  tableSink(src('roles'), { stage: 0, skipAnyConflict: true }),
  // a role's permissions go only into a role THIS restore inserted (M11-13 review): a role that exists in the target
  // keeps exactly its live permissions, so a permission taken away since the export never comes back
  tableSink(src('role_permissions'), {
    stage: 1,
    requires: [{ column: 'role_id', table: 'iam.role' }],
    onlyInto: { column: 'role_id', entity: 'roles' },
  }),
  // M11-13: a role assignment names a Membership or a service client of the tenant: in place only (on a move the
  // source's people are invited again in the new tenant, and their roles assigned there); see roleAssignmentSink
  roleAssignmentSink(),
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
  auditSink(),
];

/** The platform's exported entity types no restore loads, and why (see NotRestoredReason). */
export const platformNotRestored: Readonly<Record<string, NotRestoredReason>> = {
  memberships: 'invite_again',
  service_clients: 'reconnect',
  whatsapp_connections: 'reconnect',
  // M12-05: the clinic connects its Page again; the forms load onto a route that only holds the history
  lead_form_pages: 'reconnect',
  // their keys and full addresses never leave: added again under a client of the target
  webhook_endpoints: 'reconnect',
  webhook_subscriptions: 'reconnect',
};
