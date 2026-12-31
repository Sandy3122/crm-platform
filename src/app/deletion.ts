// What points at a Location, and what each of those IS when the Location is deleted (M15-DEL1; PADR-107). Declared here, at
// the composition root, because the list crosses modules (Contacts, Leads, Deals, tasks, conversations, ad results) and the
// platform may not import a module; the one helper that acts on it is src/platform/deletion. A new table with a reference to
// platform.location is added here, or the delete of a Location using it fails as 409 `in_use` (kind `other`); a test compares
// this list with the database's foreign keys (test/deletion-locations.test.ts).
import { sql } from '../platform/db/index.ts';
import { type DeletableKind, type DeletionRef, defineDeletable } from '../platform/deletion/index.ts';
import { ProblemError } from '../platform/http/problems.ts';
import { enqueueRollupRebuild } from '../platform/reporting/index.ts';
import { replaceSearchLocation } from '../platform/search/index.ts';

const stillToCome = (now: Date) => sql<boolean>`status = 'booked' and starts_at >= ${now}`;
const pastOrCancelled = (now: Date) => sql<boolean>`not (status = 'booked' and starts_at >= ${now})`;

export const LOCATION_REFS: readonly DeletionRef[] = [
  // ---- current records: "move and delete" moves them ------------------------------------------------------------------
  {
    kind: 'contacts',
    table: 'contact.contact',
    column: 'location_id',
    role: 'move',
    versioned: true,
    feed: 'contact',
  },
  {
    kind: 'leads',
    table: 'inquiry.inquiry',
    column: 'location_id',
    role: 'move',
    versioned: true,
    feed: 'inquiry',
  },
  // the reporting copy of a lead (000009): no updated_at
  {
    kind: 'leads',
    table: 'platform.inquiry',
    column: 'location_id',
    role: 'move',
    versioned: true,
    noUpdatedAt: true,
  },
  { kind: 'deals', table: 'deal.deal', column: 'location_id', role: 'move', versioned: true, feed: 'deal' },
  { kind: 'tasks', table: 'task.task', column: 'location_id', role: 'move', versioned: true, feed: 'task' },
  {
    kind: 'conversations',
    table: 'conversation.conversation',
    column: 'location_id',
    role: 'move',
    versioned: true,
    feed: 'conversation',
  },
  {
    kind: 'lead_sources',
    table: 'inbound.lead_source',
    column: 'location_id',
    role: 'move',
    versioned: true,
  },
  {
    kind: 'facebook_pages',
    table: 'inbound.meta_page_connection',
    column: 'default_location_id',
    role: 'move',
  },
  { kind: 'facebook_pages', table: 'inbound.meta_page_request', column: 'default_location_id', role: 'move' },
  { kind: 'ad_result_rules', table: 'adresult.rule', column: 'location_id', role: 'move', versioned: true },
  {
    kind: 'booking_resources',
    table: 'platform.bookable_resource',
    column: 'location_id',
    role: 'move',
    versioned: true,
    feed: 'bookable_resource',
  },
  {
    kind: 'booking_resources',
    table: 'platform.resource_working_hours',
    column: 'location_id',
    role: 'move',
  },
  // a past (or cancelled) booking moves and keeps the old Location's name as its label (PADR-107 point 5)
  {
    kind: 'past_bookings',
    table: 'platform.booking',
    column: 'location_id',
    role: 'move',
    where: pastOrCancelled,
    versioned: true,
    feed: 'booking',
    label: 'location_name',
  },
  // a draft automation that names the Location is re-pointed; a published one blocks (below)
  {
    kind: 'draft_automations',
    table: 'platform.workflow',
    column: 'id',
    role: 'repoint',
    text: ['definition', 'draft_definition'],
    where: () => sql<boolean>`status = 'draft'`,
  },
  // a saved view's filters and a form's answer-to-Location map are re-pointed (a view that kept the old id would find nothing)
  {
    kind: 'saved_views',
    table: 'platform.saved_view',
    column: 'id',
    role: 'repoint',
    text: ['filters'],
    versioned: true,
  },
  {
    kind: 'form_field_maps',
    table: 'inbound.form_field_map',
    column: 'id',
    role: 'repoint',
    text: ['target'],
  },
  // ---- never moved: they block, each with its own kind ------------------------------------------------------------------
  {
    kind: 'future_bookings',
    table: 'platform.booking',
    column: 'location_id',
    role: 'block',
    where: stillToCome,
  },
  {
    kind: 'published_automations',
    table: 'platform.workflow',
    column: 'id',
    role: 'block',
    text: ['definition', 'draft_definition'],
    where: () => sql<boolean>`status in ('active', 'paused')`,
  },
  {
    kind: 'booking_system',
    table: 'platform.location_booking_connection',
    column: 'location_id',
    role: 'block',
  },
  { kind: 'booking_system', table: 'platform.unite_window_state', column: 'location_id', role: 'block' },
  { kind: 'booking_system', table: 'platform.sync_attention_item', column: 'location_id', role: 'block' },
  { kind: 'whatsapp_channel', table: 'inbound.connection_location', column: 'location_id', role: 'block' },
  // ---- the Location's own rows: they go with it ---------------------------------------------------------------------------
  // access rights held only at this Location: listed first, removed with it (re-granted at the replacement on request)
  {
    kind: 'location_access',
    table: 'iam.role_assignment',
    column: 'location_id',
    role: 'remove',
    listed: true,
  },
  { kind: 'settings', table: 'platform.location_locale', column: 'location_id', role: 'remove' },
  { kind: 'settings', table: 'platform.location_opening_hours', column: 'location_id', role: 'remove' },
  { kind: 'settings', table: 'platform.location_closure', column: 'location_id', role: 'remove' },
  { kind: 'settings', table: 'platform.location_booking_rule', column: 'location_id', role: 'remove' },
  { kind: 'settings', table: 'platform.notification_type_location', column: 'location_id', role: 'remove' },
  { kind: 'settings', table: 'inbound.contact_time_window', column: 'location_id', role: 'remove' },
  { kind: 'settings', table: 'adresult.location_switch', column: 'location_id', role: 'remove' },
  // the report figures of the Location: worked out again from the moved records (a rebuild is queued after a move)
  { kind: 'settings', table: 'platform.rollup_dirty', column: 'location_id', role: 'remove' },
  { kind: 'settings', table: 'platform.rollup', column: 'location_id', role: 'remove' },
  // ---- history: never moved, keeps the name -------------------------------------------------------------------------------
  {
    kind: 'sent_messages',
    table: 'inbound.message_attempt',
    column: 'location_id',
    role: 'history',
    label: 'location_name',
  },
];
// Not declared, on purpose (no foreign key; they keep the old id as a past fact): platform.referral_adjustment (a closed
// month's referral figures), platform.work_item.deliver_location_id (a queued delivery), iam.operator_access_request.

/** The Location kind with its own refusals and follow-ups. */
export function locationDeletable(refs: readonly DeletionRef[] = LOCATION_REFS): DeletableKind {
  return defineDeletable({
    name: 'location',
    table: 'platform.location',
    nameColumn: 'name',
    refs,
    // the same per-tenant lock createLocation takes, so an add and a delete cannot pass each other on the count
    beforeDelete: async (c) => {
      await sql`select pg_advisory_xact_lock(hashtextextended('locations:' || platform.current_tenant_id()::text, 0))`.execute(
        c.tx.db,
      );
      const r = await sql<{ n: number }>`select count(*)::int as n from platform.location`.execute(c.tx.db);
      if ((r.rows[0]?.n ?? 0) <= 1) throw new ProblemError('last_location');
    },
    // a booking resource of the same name at the replacement would clash with a moved one: change one name first
    replacementOk: async (c, id, replacementId) => {
      const clash = await sql<{ n: number }>`
        select count(*)::int as n from platform.bookable_resource a
          join platform.bookable_resource b on b.name = a.name and b.location_id = ${replacementId}
         where a.location_id = ${id}`.execute(c.tx.db);
      const n = clash.rows[0]?.n ?? 0;
      if (n > 0)
        throw new ProblemError('in_use', {
          usage: [{ kind: 'booking_resource_same_name', count: n, action: 'block' }],
        });
      return true;
    },
    afterMove: async (c, id, replacementId) => {
      await replaceSearchLocation(c.tx, c.clock, id, replacementId);
      await enqueueRollupRebuild(c.tx, c.registry, c.clock, 'all', c.correlationId);
    },
  });
}
