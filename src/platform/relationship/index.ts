// Service relationship projection (M2-08; PADR-033, 040): "this doctor (a Resource) treats this Contact". Owned by
// Identity & Access, DERIVED from bookings, rebuilt on demand and after a restore (the table is never a source of truth).
//
// Rule for source `booking_derived`, per (Resource, Contact):
//  - it exists while the Contact has history with the Resource that counts: an attendee still booked or confirmed on a
//    booking that is not cancelled, or an attendee who attended (the visit happened, also when the booking was
//    cancelled later). No-show and cancelled attendees count for nothing: with no other history the row goes.
//  - valid_from is the creation of the first booking that counts;
//  - valid_until is the greater of the END of the latest counting booking (future or current) and the LAST attended_at
//    plus RELATIONSHIP_MONTHS. Access compares `valid_until > clock.now()` at access time: there is no expiry job, and
//    valid_from is information only (never compared: bookings are created at database time, not clock time).
//  - Contacts in the erasure ledger get no row; a merged-away Contact's attendee rows moved to the survivor.
// `staff_assigned` rows share the shape and the read; no route writes them yet, and the projector never touches them.
//
// ONE derivation SQL serves the incremental refresh (one booking, or some Contacts) and the full rebuild, so "rebuild
// equals incremental" holds by construction. A refresh takes a transaction lock per Contact (in id order) before it
// reads, so two bookings of one Contact written at once cannot overwrite each other's result with a stale one.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Grants } from '../policy/index.ts';

/**
 * N of PADR-033: how many months after the last attended visit the relationship lasts. PADR-033 wants a platform-bounded,
 * versioned TENANT PARAMETER; until the owner schedules that, this constant is the one value and `relationshipMonths`
 * is the one seam where the parameter registry plugs in (it would read the tenant's current value there).
 */
export const RELATIONSHIP_MONTHS = 12;
export const relationshipMonths = (_tx: TenantTx): number => RELATIONSHIP_MONTHS;

export type RelationshipSource = 'booking_derived' | 'staff_assigned';

type Target =
  | { kind: 'booking'; bookingId: string }
  | { kind: 'contacts'; contactIds: string[] }
  | { kind: 'all' };

/** The (Resource, Contact) pairs a change can have affected. */
function pairsFor(t: Target) {
  const attendeePairs = (where: ReturnType<typeof sql>) => sql`
    select br.resource_id, a.contact_id
      from platform.booking_attendee a
      join platform.booking_resource br on br.tenant_id = a.tenant_id and br.booking_id = a.booking_id
     where ${where}`;
  switch (t.kind) {
    case 'booking':
      return attendeePairs(sql`a.booking_id = ${t.bookingId}`);
    case 'contacts':
      return sql`
        ${attendeePairs(sql`a.contact_id = any(${t.contactIds}::uuid[])`)}
        union
        select resource_id, contact_id from iam.service_relationship
         where source = 'booking_derived' and contact_id = any(${t.contactIds}::uuid[])`;
    case 'all':
      return sql`
        ${attendeePairs(sql`true`)}
        union
        select resource_id, contact_id from iam.service_relationship where source = 'booking_derived'`;
  }
}

async function project(tx: TenantTx, target: Target, months: number): Promise<void> {
  const pairs = pairsFor(target);
  // The rebuild takes every pair, so it reads each visit once. Through the pairs it would read all visits of a doctor for every
  // patient of that doctor, and a restore of 60,000 visits ran into the statement limit (M12-06a)
  const visits =
    target.kind === 'all'
      ? sql`platform.booking_resource br
      join platform.booking_attendee a on a.tenant_id = br.tenant_id and a.booking_id = br.booking_id`
      : sql`(${pairs}) p
      join platform.booking_resource br on br.tenant_id = platform.current_tenant_id() and br.resource_id = p.resource_id
      join platform.booking_attendee a on a.tenant_id = br.tenant_id and a.booking_id = br.booking_id
                                      and a.contact_id = p.contact_id`;
  // the derivation: one row per pair that has history that counts
  const derived = sql`
    select br.resource_id, a.contact_id,
           min(b.created_at) as valid_from,
           greatest(
             max(b.ends_at) filter (where b.status <> 'cancelled' and a.status in ('booked', 'confirmed')),
             (max(a.attended_at) filter (where a.status = 'attended') at time zone 'UTC'
                + make_interval(months => ${months}::int)) at time zone 'UTC'
           ) as valid_until
      from ${visits}
      join platform.booking b on b.tenant_id = br.tenant_id and b.id = br.booking_id
     where (a.status = 'attended' or (b.status <> 'cancelled' and a.status in ('booked', 'confirmed')))
       and not exists (select 1 from platform.erasure_ledger l
                        where l.entity_type = 'contact' and (l.record_id = a.contact_id or a.contact_id = any(l.related_ids)))
     group by br.resource_id, a.contact_id`;
  // pairs that no longer have history lose their row
  await sql`
    with pairs as (${pairs}), derived as (${derived})
    delete from iam.service_relationship r
     where r.source = 'booking_derived'
       and (r.resource_id, r.contact_id) in (select resource_id, contact_id from pairs)
       and not exists (select 1 from derived d where d.resource_id = r.resource_id and d.contact_id = r.contact_id)`.execute(
    tx.db,
  );
  await sql`
    with derived as (${derived})
    insert into iam.service_relationship (resource_id, contact_id, source, valid_from, valid_until)
    select resource_id, contact_id, 'booking_derived', valid_from, valid_until from derived
    on conflict (tenant_id, resource_id, contact_id, source)
    do update set valid_from = excluded.valid_from, valid_until = excluded.valid_until`.execute(tx.db);
}

async function lockContacts(tx: TenantTx, contactIds: string[]): Promise<void> {
  for (const id of [...new Set(contactIds)].sort()) {
    await sql`select pg_advisory_xact_lock(hashtextextended('service-relationship:' || platform.current_tenant_id()::text || ':' || ${id}, 0))`.execute(
      tx.db,
    );
  }
}

/**
 * Recomputes the relationships a booking write can have changed: every Resource of the booking with every attendee of
 * it. Call it INSIDE the booking write's transaction, after the write. `clock` is part of the signature so the rule
 * can use business time later; today the rule needs none (the validity is compared at access time).
 */
export async function refreshServiceRelationships(
  tx: TenantTx,
  _clock: Clock,
  target: { bookingId: string } | { contactIds: string[] },
): Promise<void> {
  const months = relationshipMonths(tx);
  if ('bookingId' in target) {
    const who = await tx.db
      .selectFrom('platform.booking_attendee')
      .select('contact_id')
      .where('booking_id', '=', target.bookingId)
      .execute();
    if (who.length === 0) return; // no attendee, no relationship to keep or change
    await lockContacts(
      tx,
      who.map((w) => w.contact_id),
    );
    await project(tx, { kind: 'booking', bookingId: target.bookingId }, months);
    return;
  }
  if (target.contactIds.length === 0) return;
  await lockContacts(tx, target.contactIds);
  await project(tx, { kind: 'contacts', contactIds: target.contactIds }, months);
}

/** Rebuilds every `booking_derived` relationship of the tenant from the bookings (on demand, after a restore). */
export async function rebuildServiceRelationships(tx: TenantTx, _clock: Clock): Promise<void> {
  await project(tx, { kind: 'all' }, relationshipMonths(tx));
}

/** Contact erasure: removes every relationship (all sources) of the given Contacts. Returns how many rows went. */
export async function deleteServiceRelationshipsOfContacts(
  tx: TenantTx,
  contactIds: string[],
): Promise<number> {
  if (contactIds.length === 0) return 0;
  // the same per-Contact lock a refresh takes: a refresh in flight finishes first, a later one sees the ledger entry
  await lockContacts(tx, contactIds);
  const r = await tx.db
    .deleteFrom('iam.service_relationship')
    .where('contact_id', 'in', contactIds)
    .returning('id')
    .execute();
  return r.length;
}

// ---- reading -------------------------------------------------------------------------------------------------------

/**
 * The Contact ids a Membership treats at `now`: through the Resources linked to that Membership, valid_until in the
 * future (or open ended). A Membership with no linked Resource has an EMPTY result: fail closed, nobody is told why.
 * Returned as a query so a list, a detail check or a search puts it INSIDE its own statement.
 */
export function treatedContactIds(tx: TenantTx, membershipId: string, now: Date) {
  return tx.db
    .selectFrom('iam.service_relationship as r')
    .innerJoin('platform.bookable_resource as res', (j) =>
      j.onRef('res.id', '=', 'r.resource_id').onRef('res.tenant_id', '=', 'r.tenant_id'),
    )
    .select('r.contact_id')
    .where('res.membership_id', '=', membershipId)
    .where((eb) => eb.or([eb('r.valid_until', 'is', null), eb('r.valid_until', '>', now)]));
}

/** Does this Membership treat this Contact right now? */
export async function treats(
  tx: TenantTx,
  membershipId: string,
  contactId: string,
  now: Date,
): Promise<boolean> {
  const row = await treatedContactIds(tx, membershipId, now)
    .where('r.contact_id', '=', contactId)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/** Which of these Contacts does the Membership treat right now? (One query for a page.) */
export async function treatedAmong(
  tx: TenantTx,
  membershipId: string,
  contactIds: string[],
  now: Date,
): Promise<string[]> {
  if (contactIds.length === 0) return [];
  // one array parameter, not one per id: a page or a candidate set of more than 65,535 ids must not fail the statement
  const rows = await treatedContactIds(tx, membershipId, now)
    .where(sql<boolean>`r.contact_id = any(${contactIds}::uuid[])`)
    .execute();
  return rows.map((r) => r.contact_id);
}

/**
 * The treating scope of a caller for one permission: the Membership whose Resources decide, or null. Only a staff
 * Membership can treat (a service client has no Resource); a caller without a treating grant of the permission gets null.
 */
export function treatingScopeOf(
  grants: Grants,
  principal: { kind: 'membership' | 'service_client'; id: string },
  permission: string,
): { membershipId: string } | null {
  return principal.kind === 'membership' && grants.hasTreating(permission)
    ? { membershipId: principal.id }
    : null;
}
