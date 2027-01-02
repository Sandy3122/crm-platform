// What points at each setting a business deletes, and what each of those IS (M15-DEL2; PADR-107 phase 2): stages, lost
// reasons, sources, Referrers, products and contact tags. Declared here, at the composition root, because the lists cross
// modules (leads, ad results, Deals, automations, saved views) and the platform may not import a module; the one helper that
// acts on them is src/platform/deletion and the three routes are src/platform/http/routes/setting-deletion.ts. A new table
// with a reference to one of these is added here, or the delete of an item it uses fails as 409 `in_use` (kind `other`);
// test/deletion-settings.test.ts compares these lists with the database's foreign keys.
//
// Classification (PADR-107 points 3 to 6):
//  * stage: leads and ad result rules move; a running bulk change and a published automation block; stage history, a
//    finished bulk change and ad results sent are history (they keep the name). The replacement is live and of the same
//    category, so a move never reopens or closes a lead. The initial stage and the inactivity target pass to it. Each moved
//    lead gets a stage history row with origin `settings_move` (stage-transition reports and ad results skip it).
//  * lost reason: leads move; stage history and a finished bulk change keep the name; a running bulk change blocks.
//  * source: the first touch is written once, so it is history (it keeps the source's name); nothing current moves but
//    drafts and saved views. (A form names a source category, never a source: there is no form default to hand over.)
//  * Referrer: leads (and the reporting copy) move, each with a referrer history row (origin `settings_move`); referrer
//    history keeps WHO it was (`contact:<id>` or `company:<id>`), never a name; frozen referral periods keep their ids
//    (no foreign key, platform.referral_adjustment). The Contact or Company behind it stays. A `referrer.deleted` feed entry.
//  * product: open and lost Deals move; a won Deal is history and keeps the product's name.
//  * contact tag: Contacts move as a merge does (the union, no duplicates; PADR-086 point 6).
// Every kind: draft automations and saved views that name the item are re-pointed; a published automation blocks.
//
// M15-DEL3 (phase 3): booking services, booking resources and resource types.
//  * service: a future booking blocks (only booking actions change a customer's time: they tell the customer); a past or
//    cancelled booking moves and keeps the old service's name (`booking.service_name`), as a past booking of a deleted
//    Location does; its eligibility rows go with it; a Unite visit type or fallback that names it blocks (`booking_system`:
//    change it on the Unite screen first, as a Location's Unite link). A `booking_service.deleted` feed entry.
//  * resource: every booking it was on blocks, past ones too, and so does every slot hold: their slot records
//    (platform.resource_occupancy) are the double-booking guard, which the application may never move or delete (proof A8).
//    A resource nobody ever booked is deleted with its working hours, breaks and time off; the services it may do pass to
//    the replacement (a removed eligibility row would let ANY resource do a service limited to it). A Unite doctor link
//    blocks. A resource fixed to one Location needs `scheduling.manage` there. A `bookable_resource.deleted` feed entry.
//  * resource type: its resources move to the replacement type, and so do the services limited to it (same reason). A
//    `resource_type.deleted` feed entry.
import { getContact, heldVisibleTo, mergeTagInto } from '../modules/contact/index.ts';
import { authorizeResourceDeletion } from '../modules/scheduling/index.ts';
import { sql } from '../platform/db/index.ts';
import {
  type DeletableKind,
  type DeletionCtx,
  type DeletionRef,
  defineDeletable,
} from '../platform/deletion/index.ts';
import type { FieldOwners } from '../platform/fields/deletion.ts';
import type { PipelineContext } from '../platform/http/auth.ts';
import type { SettingDeletionRoute } from '../platform/http/routes/setting-deletion.ts';
import { enqueueRollupRebuild } from '../platform/reporting/index.ts';

/** Draft automations and saved views name the item by id inside their text: re-pointed; a published automation blocks. */
export const NAMED_IN_TEXT: readonly DeletionRef[] = [
  {
    kind: 'draft_automations',
    table: 'platform.workflow',
    column: 'id',
    role: 'repoint',
    text: ['definition', 'draft_definition'],
    where: () => sql<boolean>`status = 'draft'`,
  },
  {
    kind: 'saved_views',
    table: 'platform.saved_view',
    column: 'id',
    role: 'repoint',
    text: ['filters'],
    versioned: true,
  },
  {
    kind: 'published_automations',
    table: 'platform.workflow',
    column: 'id',
    role: 'block',
    text: ['definition', 'draft_definition'],
    where: () => sql<boolean>`status in ('active', 'paused')`,
  },
];

const running = () => sql<boolean>`state = 'running'`;
const finished = () => sql<boolean>`state <> 'running'`;
const membershipOf = (c: DeletionCtx) => (c.actor.actorType === 'membership' ? c.actor.actorId : null);
const one = async <T>(q: Promise<{ rows: T[] }>) => (await q).rows[0];

// ---- stages ----------------------------------------------------------------------------------------------------------------

const qualifiedOf = (id: string) =>
  sql<boolean>`(select s.counts_as_qualified from inquiry.stage s where s.id = ${id})`;

export const STAGE_REFS: readonly DeletionRef[] = [
  {
    kind: 'leads',
    table: 'inquiry.inquiry',
    column: 'stage_id',
    role: 'move',
    versioned: true,
    feed: 'inquiry',
  },
  { kind: 'ad_result_rules', table: 'adresult.rule', column: 'stage_id', role: 'move', versioned: true },
  ...NAMED_IN_TEXT,
  {
    kind: 'running_bulk_changes',
    table: 'inquiry.bulk_job',
    column: 'stage_id',
    role: 'block',
    where: running,
  },
  // a row also keeps whether the stage counted as qualified, so past campaign figures stay true (rv_inquiry_qualified)
  {
    kind: 'stage_history',
    table: 'inquiry.stage_change',
    column: 'from_stage_id',
    role: 'history',
    label: 'from_stage_label',
    keep: [{ column: 'from_stage_qualified', value: qualifiedOf }],
  },
  {
    kind: 'stage_history',
    table: 'inquiry.stage_change',
    column: 'to_stage_id',
    role: 'history',
    label: 'to_stage_label',
    keep: [{ column: 'to_stage_qualified', value: qualifiedOf }],
  },
  {
    kind: 'bulk_changes',
    table: 'inquiry.bulk_job',
    column: 'stage_id',
    role: 'history',
    label: 'stage_label',
    where: finished,
  },
  {
    kind: 'ad_results',
    table: 'adresult.ad_result',
    column: 'stage_id',
    role: 'history',
    label: 'stage_label',
  },
];

export function stageDeletable(refs: readonly DeletionRef[] = STAGE_REFS): DeletableKind {
  return defineDeletable({
    name: 'inquiry_stage',
    table: 'inquiry.stage',
    nameColumn: 'label',
    refs,
    // the same pipeline (a business has one) and the same category, live: a move never reopens or closes a lead
    replacementOk: async (c, id, replacementId) => {
      const r = await one(
        sql<{ ok: boolean }>`
          select (b.category = a.category and b.retired_at is null) as ok
            from inquiry.stage a, inquiry.stage b where a.id = ${id} and b.id = ${replacementId}`.execute(
          c.tx.db,
        ),
      );
      return r?.ok === true;
    },
    roles: async (c, id) => {
      const s = await one(
        sql<{ is_initial: boolean; is_inactivity_target: boolean }>`
          select is_initial, is_inactivity_target from inquiry.stage where id = ${id}`.execute(c.tx.db),
      );
      return [
        ...(s?.is_initial ? [{ kind: 'initial_stage', count: 1, action: 'move' as const }] : []),
        ...(s?.is_inactivity_target
          ? [{ kind: 'inactivity_target', count: 1, action: 'move' as const }]
          : []),
      ];
    },
    // every moved lead's history says where it was and that a settings delete moved it (no event, no automation)
    beforeMove: async (c, id, replacementId) => {
      await sql`
        insert into inquiry.stage_change (inquiry_id, from_stage_id, to_stage_id, outcome, outcome_reason, lost_reason_id,
                                          origin, membership_id, changed_at)
        select i.id, i.stage_id, ${replacementId}, s.category, i.outcome_reason, i.lost_reason_id, 'settings_move',
               ${membershipOf(c)}, ${c.clock.now()}
          from inquiry.inquiry i join inquiry.stage s on s.id = ${replacementId}
         where i.stage_id = ${id}`.execute(c.tx.db);
    },
    // the roles pass to the replacement (the old one loses them first: one of each per business)
    afterMove: async (c, id, replacementId) => {
      const s = await one(
        sql<{ is_initial: boolean; is_inactivity_target: boolean }>`
          select is_initial, is_inactivity_target from inquiry.stage where id = ${id}`.execute(c.tx.db),
      );
      if (s?.is_initial || s?.is_inactivity_target) {
        await sql`update inquiry.stage set is_initial = false, is_inactivity_target = false where id = ${id}`.execute(
          c.tx.db,
        );
        await sql`
          update inquiry.stage
             set is_initial = is_initial or ${s.is_initial},
                 is_inactivity_target = is_inactivity_target or ${s.is_inactivity_target},
                 version = version + 1, updated_at = ${c.clock.now()}
           where id = ${replacementId}`.execute(c.tx.db);
      }
      await enqueueRollupRebuild(c.tx, c.registry, c.clock, 'all', c.correlationId);
    },
  });
}

// ---- lost reasons ----------------------------------------------------------------------------------------------------------

export const LOST_REASON_REFS: readonly DeletionRef[] = [
  {
    kind: 'leads',
    table: 'inquiry.inquiry',
    column: 'lost_reason_id',
    role: 'move',
    versioned: true,
    feed: 'inquiry',
  },
  ...NAMED_IN_TEXT,
  {
    kind: 'running_bulk_changes',
    table: 'inquiry.bulk_job',
    column: 'lost_reason_id',
    role: 'block',
    where: running,
  },
  {
    kind: 'stage_history',
    table: 'inquiry.stage_change',
    column: 'lost_reason_id',
    role: 'history',
    label: 'lost_reason_label',
  },
  {
    kind: 'bulk_changes',
    table: 'inquiry.bulk_job',
    column: 'lost_reason_id',
    role: 'history',
    label: 'lost_reason_label',
    where: finished,
  },
];

export function lostReasonDeletable(refs: readonly DeletionRef[] = LOST_REASON_REFS): DeletableKind {
  return defineDeletable({
    name: 'inquiry_lost_reason',
    table: 'inquiry.lost_reason',
    nameColumn: 'label',
    refs,
    replacementOk: async (c, _id, replacementId) =>
      (
        await one(
          sql<{ ok: boolean }>`
          select retired_at is null as ok from inquiry.lost_reason where id = ${replacementId}`.execute(
            c.tx.db,
          ),
        )
      )?.ok === true,
    afterMove: (c) => enqueueRollupRebuild(c.tx, c.registry, c.clock, 'all', c.correlationId),
  });
}

// ---- sources ---------------------------------------------------------------------------------------------------------------

export const SOURCE_REFS: readonly DeletionRef[] = [
  ...NAMED_IN_TEXT,
  // the first touch is written once (a guard trigger): history, by its own key
  {
    kind: 'first_touches',
    table: 'inquiry.first_touch',
    column: 'source_id',
    role: 'history',
    label: 'source_label',
    key: 'inquiry_id',
  },
];

export function sourceDeletable(refs: readonly DeletionRef[] = SOURCE_REFS): DeletableKind {
  return defineDeletable({
    name: 'inquiry_source',
    table: 'inquiry.source',
    nameColumn: 'label',
    refs,
    replacementOk: async (c, _id, replacementId) =>
      (
        await one(
          sql<{ ok: boolean }>`
          select retired_at is null as ok from inquiry.source where id = ${replacementId}`.execute(c.tx.db),
        )
      )?.ok === true,
  });
}

// ---- Referrers -------------------------------------------------------------------------------------------------------------

export const REFERRER_REFS: readonly DeletionRef[] = [
  {
    kind: 'leads',
    table: 'inquiry.inquiry',
    column: 'referrer_id',
    role: 'move',
    versioned: true,
    feed: 'inquiry',
  },
  // the reporting copy of a lead (000009): no updated_at
  {
    kind: 'leads',
    table: 'platform.inquiry',
    column: 'referrer_id',
    role: 'move',
    versioned: true,
    noUpdatedAt: true,
  },
  ...NAMED_IN_TEXT,
  // who it was, never a name: the name is read live from the Contact or Company (PADR-107 point 9)
  {
    kind: 'referrer_history',
    table: 'inquiry.referrer_change',
    column: 'from_referrer_id',
    role: 'history',
    label: 'from_referrer_party',
  },
  {
    kind: 'referrer_history',
    table: 'inquiry.referrer_change',
    column: 'to_referrer_id',
    role: 'history',
    label: 'to_referrer_party',
  },
];
// Not declared, on purpose (no foreign key; a frozen referral period keeps its ids and amounts, PADR-052):
// platform.referral_adjustment.referrer_id, platform.referral_close.

export function referrerDeletable(refs: readonly DeletionRef[] = REFERRER_REFS): DeletableKind {
  return defineDeletable({
    name: 'referrer',
    table: 'inquiry.referrer',
    // a Referrer has no name of its own; history keeps who it was (historyLabel), never a name
    nameColumn: 'id',
    refs,
    feed: 'referrer',
    historyLabel: async (c, id) => {
      const r = await one(
        sql<{ party: string }>`
          select case when contact_id is not null then 'contact:' || contact_id else 'company:' || company_id end as party
            from inquiry.referrer where id = ${id}`.execute(c.tx.db),
      );
      if (!r) throw new Error('referrer_gone');
      return r.party;
    },
    replacementOk: async (c, _id, replacementId) =>
      (
        await one(
          sql<{ ok: boolean }>`
          select status = 'active' as ok from inquiry.referrer where id = ${replacementId}`.execute(c.tx.db),
        )
      )?.ok === true,
    beforeMove: async (c, id, replacementId) => {
      await sql`
        insert into inquiry.referrer_change (inquiry_id, from_referrer_id, to_referrer_id, origin, membership_id, changed_at)
        select id, referrer_id, ${replacementId}, 'settings_move', ${membershipOf(c)}, ${c.clock.now()}
          from inquiry.inquiry where referrer_id = ${id}`.execute(c.tx.db);
    },
    afterMove: (c) => enqueueRollupRebuild(c.tx, c.registry, c.clock, 'all', c.correlationId),
  });
}

/** A person Referrer is seen as `GET /v1/referrers` shows it: the Contact active, in the caller's scope and not held. */
async function referrerVisible(p: PipelineContext, id: string): Promise<boolean> {
  const r = await p.tx.db
    .selectFrom('inquiry.referrer')
    .select(['contact_id'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!r) return false;
  if (r.contact_id === null) return true;
  const grants = await p.access.grants();
  const c = await getContact(p.tx, r.contact_id);
  return (
    c !== undefined &&
    c.status === 'active' &&
    grants.has('contacts.view', c.locationId ?? undefined) &&
    (await heldVisibleTo(p.tx, grants, c))
  );
}

// ---- products --------------------------------------------------------------------------------------------------------------

const won = () => sql<boolean>`outcome = 'won'`;
const notWon = () => sql<boolean>`outcome <> 'won'`;

export const PRODUCT_REFS: readonly DeletionRef[] = [
  {
    kind: 'deals',
    table: 'deal.deal',
    column: 'product_id',
    role: 'move',
    where: notWon,
    versioned: true,
    feed: 'deal',
  },
  ...NAMED_IN_TEXT,
  // a won Deal's product line is history: it keeps the product's name (PADR-107 point 5)
  {
    kind: 'won_deals',
    table: 'deal.deal',
    column: 'product_id',
    role: 'history',
    label: 'product_name',
    where: won,
  },
];

export function productDeletable(refs: readonly DeletionRef[] = PRODUCT_REFS): DeletableKind {
  return defineDeletable({
    name: 'product',
    table: 'deal.product',
    nameColumn: 'name',
    refs,
    replacementOk: async (c, _id, replacementId) =>
      (
        await one(
          sql<{ ok: boolean }>`select active as ok from deal.product where id = ${replacementId}`.execute(
            c.tx.db,
          ),
        )
      )?.ok === true,
  });
}

// ---- contact tags ----------------------------------------------------------------------------------------------------------

export const TAG_REFS: readonly DeletionRef[] = [
  {
    kind: 'contacts',
    table: 'contact.contact_tag',
    column: 'tag_id',
    role: 'move',
    // the union, as a merge does: a Contact that has both keeps one
    moveWith: (c, from, to) => mergeTagInto(c.tx, c.registry, c.clock, from, to, c.correlationId),
  },
  ...NAMED_IN_TEXT,
];

export function tagDeletable(refs: readonly DeletionRef[] = TAG_REFS): DeletableKind {
  return defineDeletable({
    name: 'contact_tag',
    table: 'contact.tag_definition',
    nameColumn: 'label',
    refs,
    replacementOk: async (c, _id, replacementId) =>
      (
        await one(
          sql<{ ok: boolean }>`
          select not retired as ok from contact.tag_definition where id = ${replacementId}`.execute(c.tx.db),
        )
      )?.ok === true,
  });
}

// ---- booking services, resources and resource types (M15-DEL3) ------------------------------------------------------------

const toCome = (now: Date) => sql<boolean>`status = 'booked' and starts_at >= ${now}`;
const pastOrCancelled = (now: Date) => sql<boolean>`not (status = 'booked' and starts_at >= ${now})`;
/** a booking resource row whose booking is still to come (or, `false`, past or cancelled) */
const onBookingToCome =
  (toComeOnly: boolean) =>
  (now: Date): ReturnType<typeof sql<boolean>> =>
    sql<boolean>`${toComeOnly ? sql`` : sql`not`} exists (
      select 1 from platform.booking b where b.id = booking_id and b.status = 'booked' and b.starts_at >= ${now})`;

/**
 * Moves the eligibility rows of a resource or a resource type to the replacement; a service that already names the
 * replacement keeps its one row (the other goes). Answers how many rows moved or went.
 */
const moveEligibility =
  (column: 'resource_id' | 'resource_type_id') =>
  async (c: DeletionCtx, from: string, to: string): Promise<number> => {
    const col = sql.ref(column);
    const gone = await sql`
      delete from platform.booking_service_eligibility e
       where e.${col} = ${from}
         and exists (select 1 from platform.booking_service_eligibility o
                      where o.service_id = e.service_id and o.${col} = ${to})`.execute(c.tx.db);
    const moved = await sql`
      update platform.booking_service_eligibility set ${col} = ${to} where ${col} = ${from}`.execute(c.tx.db);
    return Number(gone.numAffectedRows ?? 0n) + Number(moved.numAffectedRows ?? 0n);
  };

export const BOOKING_SERVICE_REFS: readonly DeletionRef[] = [
  { kind: 'future_bookings', table: 'platform.booking', column: 'service_id', role: 'block', where: toCome },
  // a past or cancelled booking moves and keeps the old service's name as what it was (PADR-107 point 5)
  {
    kind: 'past_bookings',
    table: 'platform.booking',
    column: 'service_id',
    role: 'move',
    where: pastOrCancelled,
    versioned: true,
    feed: 'booking',
    label: 'service_name',
  },
  ...NAMED_IN_TEXT,
  // the Unite mapping names the service: changed on the Unite screen first (PADR-107 point 6)
  { kind: 'booking_system', table: 'platform.unite_visit_type_map', column: 'service_id', role: 'block' },
  {
    kind: 'booking_system',
    table: 'platform.unite_connection',
    column: 'fallback_service_id',
    role: 'block',
  },
  // its own rows: which resources may do it
  { kind: 'settings', table: 'platform.booking_service_eligibility', column: 'service_id', role: 'remove' },
];

export function bookingServiceDeletable(refs: readonly DeletionRef[] = BOOKING_SERVICE_REFS): DeletableKind {
  return defineDeletable({
    name: 'booking_service',
    table: 'platform.booking_service',
    nameColumn: 'name',
    refs,
    feed: 'booking_service',
  });
}

export const BOOKABLE_RESOURCE_REFS: readonly DeletionRef[] = [
  // the slot records of its bookings and holds are never moved or deleted by the application (proof A8): they block
  {
    kind: 'future_bookings',
    table: 'platform.booking_resource',
    column: 'resource_id',
    role: 'block',
    where: onBookingToCome(true),
  },
  {
    kind: 'past_bookings',
    table: 'platform.booking_resource',
    column: 'resource_id',
    role: 'block',
    where: onBookingToCome(false),
  },
  { kind: 'slot_holds', table: 'platform.slot_reservation', column: 'resource_id', role: 'block' },
  { kind: 'booking_system', table: 'platform.unite_doctor_map', column: 'resource_id', role: 'block' },
  // the services it may do pass to the replacement
  {
    kind: 'service_eligibility',
    table: 'platform.booking_service_eligibility',
    column: 'resource_id',
    role: 'move',
    moveWith: moveEligibility('resource_id'),
  },
  ...NAMED_IN_TEXT,
  // its own rows
  { kind: 'settings', table: 'platform.resource_working_hours', column: 'resource_id', role: 'remove' },
  { kind: 'settings', table: 'platform.resource_break', column: 'resource_id', role: 'remove' },
  { kind: 'settings', table: 'platform.resource_time_off', column: 'resource_id', role: 'remove' },
  // derived from its bookings (none, or the delete is refused above) and rebuilt from them: it goes with it
  { kind: 'settings', table: 'iam.service_relationship', column: 'resource_id', role: 'remove' },
];
// Not declared, on purpose: platform.resource_occupancy. Every row hangs off a booking resource row or a slot hold of this
// resource (its own foreign keys), and both of those block above.

export function bookableResourceDeletable(
  refs: readonly DeletionRef[] = BOOKABLE_RESOURCE_REFS,
): DeletableKind {
  return defineDeletable({
    name: 'bookable_resource',
    table: 'platform.bookable_resource',
    nameColumn: 'name',
    refs,
    feed: 'bookable_resource',
  });
}

export const RESOURCE_TYPE_REFS: readonly DeletionRef[] = [
  {
    kind: 'booking_resources',
    table: 'platform.bookable_resource',
    column: 'resource_type_id',
    role: 'move',
    versioned: true,
    feed: 'bookable_resource',
  },
  {
    kind: 'service_eligibility',
    table: 'platform.booking_service_eligibility',
    column: 'resource_type_id',
    role: 'move',
    moveWith: moveEligibility('resource_type_id'),
  },
  ...NAMED_IN_TEXT,
];

export function resourceTypeDeletable(refs: readonly DeletionRef[] = RESOURCE_TYPE_REFS): DeletableKind {
  return defineDeletable({
    name: 'resource_type',
    table: 'platform.resource_type',
    nameColumn: 'name',
    refs,
    feed: 'resource_type',
  });
}

// ---- the routes ------------------------------------------------------------------------------------------------------------

/** Each kind with its collection path and its existing manage permission (PADR-107 point 11: none is added). */
export function settingDeletionRoutes(): SettingDeletionRoute[] {
  return [
    { base: '/v1/inquiry-stages', permission: 'inquiry_settings.manage', kind: stageDeletable() },
    { base: '/v1/inquiry-lost-reasons', permission: 'inquiry_settings.manage', kind: lostReasonDeletable() },
    { base: '/v1/inquiry-sources', permission: 'inquiry_settings.manage', kind: sourceDeletable() },
    {
      base: '/v1/referrers',
      permission: 'inquiry_settings.manage',
      kind: referrerDeletable(),
      visible: referrerVisible,
    },
    { base: '/v1/products', permission: 'deals.manage', kind: productDeletable() },
    { base: '/v1/contact-tags', permission: 'contacts.manage', kind: tagDeletable() },
    { base: '/v1/scheduling/services', permission: 'scheduling.manage', kind: bookingServiceDeletable() },
    {
      base: '/v1/scheduling/resources',
      permission: 'scheduling.manage',
      kind: bookableResourceDeletable(),
      authorize: authorizeResourceDeletion,
    },
    { base: '/v1/scheduling/resource-types', permission: 'scheduling.manage', kind: resourceTypeDeletable() },
  ];
}

/** Which table holds the custom values of each record type (a custom field's delete moves or counts them, PADR-107 point 7). */
export const FIELD_OWNERS: FieldOwners = {
  contact: { table: 'contact.contact', feed: 'contact' },
  company: { table: 'company.company', feed: 'company' },
  inquiry: { table: 'inquiry.inquiry', feed: 'inquiry' },
  deal: { table: 'deal.deal', feed: 'deal' },
};
