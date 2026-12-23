// Service relationship projection (M2-08; PADR-033, 040): "this doctor (a Resource) treats this Contact". Owned by
// Identity & Access, DERIVED from bookings, rebuilt at the end of a restore or move (the table is never a source of truth).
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
// ONE derivation SQL serves the incremental refresh (one booking, or some Contacts) and the full rebuild; they differ only
// in which visits they read and in how they ask who is erased (scopeOf; a test compares the two answers). A refresh takes a transaction lock per Contact (in id order) before it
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
  // one batch of the full rebuild: every person with after < id <= upTo
  | { kind: 'people'; after: string | null; upTo: string };

type Refresh = Exclude<Target, { kind: 'people' }>;

/** The (Resource, Contact) pairs a change can have affected. */
function pairsFor(t: Refresh) {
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
  }
}

/**
 * Which visits a target reads, which rows of the projection can lose their history, and how it asks who is erased. The question
 * is the same ("is this person an entry, or in the list of an entry"), its cost is not (M12-06a-F1): asked per visit it is the
 * faster way for the few visits of a refresh (7 against 19 ms with 5,000 erased people), but for a whole business the database
 * can then only compare every visit with every entry, so the rebuild reads the erased people as one list.
 */
function scopeOf(t: Target) {
  if (t.kind === 'people') {
    const inBatch = (id: ReturnType<typeof sql>) =>
      t.after === null
        ? sql`${id} <= ${t.upTo}::uuid`
        : sql`${id} > ${t.after}::uuid and ${id} <= ${t.upTo}::uuid`;
    // Straight from the visits, never through the pairs: that would read all visits of a doctor for every patient of that doctor,
    // and a restore of 60,000 visits ran into the statement limit (M12-06a). A visit has no person column, so with nested loops off
    // each batch reads all visits of the business and keeps those of its people: the total grows with batches times visits
    return {
      visits: sql`platform.booking_resource br
      join platform.booking_attendee a on a.tenant_id = br.tenant_id and a.booking_id = br.booking_id
                                      and ${inBatch(sql`a.contact_id`)}`,
      rows: inBatch(sql`r.contact_id`),
      erased: sql`exists (
        select 1 from (
          select record_id as contact_id from platform.erasure_ledger where entity_type = 'contact'
          union
          select unnest(related_ids) from platform.erasure_ledger where entity_type = 'contact'
        ) e where e.contact_id = a.contact_id)`,
    };
  }
  const pairs = pairsFor(t);
  return {
    visits: sql`(${pairs}) p
      join platform.booking_resource br on br.tenant_id = platform.current_tenant_id() and br.resource_id = p.resource_id
      join platform.booking_attendee a on a.tenant_id = br.tenant_id and a.booking_id = br.booking_id
                                      and a.contact_id = p.contact_id`,
    rows: sql`(r.resource_id, r.contact_id) in (select resource_id, contact_id from (${pairs}) pairs)`,
    erased: sql`exists (select 1 from platform.erasure_ledger l
                        where l.entity_type = 'contact' and (l.record_id = a.contact_id or a.contact_id = any(l.related_ids)))`,
  };
}

async function project(tx: TenantTx, target: Target, months: number): Promise<void> {
  const { visits, rows, erased } = scopeOf(target);
  // the derivation: one row per pair that has history that counts
  const derivation = sql`
    derived as (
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
       and not ${erased}
     group by br.resource_id, a.contact_id)`;
  // pairs that no longer have history lose their row
  await sql`
    with ${derivation}
    delete from iam.service_relationship r
     where r.source = 'booking_derived'
       and ${rows}
       and not exists (select 1 from derived d where d.resource_id = r.resource_id and d.contact_id = r.contact_id)`.execute(
    tx.db,
  );
  // only what is new or different is written: a second rebuild of the same bookings changes no row
  await sql`
    with ${derivation}
    insert into iam.service_relationship as r (resource_id, contact_id, source, valid_from, valid_until)
    select resource_id, contact_id, 'booking_derived', valid_from, valid_until from derived
    on conflict (tenant_id, resource_id, contact_id, source)
    do update set valid_from = excluded.valid_from, valid_until = excluded.valid_until
    where (r.valid_from, r.valid_until) is distinct from (excluded.valid_from, excluded.valid_until)`.execute(
    tx.db,
  );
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

/**
 * How many people one batch of the full rebuild takes. Batches keep each STATEMENT short, not the whole: every batch reads all
 * visits once per statement. Measured with 250,000 visits (50 batches): 6.4 seconds in all, slowest statement 0.11 seconds; one
 * pass would write its first load in one statement of 5.6 seconds, over the limit of 5. A restore stops at 500,000 rows, far
 * below a million visits. Before a business with more than that is moved this has to be measured again (TASKS-M12, M12-06a-F1).
 */
export const RELATIONSHIP_REBUILD_BATCH = 5000;

/**
 * Rebuilds every `booking_derived` relationship of the tenant from the bookings. Only at the end of a restore or move, inside
 * its one transaction and under its maintenance check: it takes no lock per Contact, so a booking written beside it could be
 * overwritten with an older answer. All batches are one transaction: nobody sees a part of it.
 *
 * Nested loops are off for these statements, and that is the repair, not a precaution (M12-06a-F1): the rows were loaded a
 * moment ago, so the database has no statistics of them, expects one row and compares every relationship with every visit
 * (5,000 visits: 16 seconds instead of 0.02). It is put back here, also after an error, so nothing later in
 * the transaction runs with it; after an error of the database only a rollback is possible, and that puts it back too.
 */
export async function rebuildServiceRelationships(
  tx: TenantTx,
  _clock: Clock,
  batch: number = RELATIONSHIP_REBUILD_BATCH,
): Promise<void> {
  if (!Number.isSafeInteger(batch) || batch < 1) throw new Error('a batch takes at least one person');
  const nestedLoops = (value: string) =>
    sql`select pg_catalog.set_config('enable_nestloop', ${value}, true)`.execute(tx.db);
  const { rows } = await sql<{ value: string }>`
    select pg_catalog.current_setting('enable_nestloop') as value`.execute(tx.db);
  const before = rows[0]?.value ?? 'on';
  await nestedLoops('off');
  try {
    const months = relationshipMonths(tx);
    let after: string | null = null;
    for (;;) {
      const upTo = await lastOfNextBatch(tx, after, batch);
      if (upTo === null) break;
      await project(tx, { kind: 'people', after, upTo }, months);
      after = upTo;
    }
  } catch (e) {
    // refused when the database has already given up the transaction: the first error is the one to report
    await nestedLoops(before).catch(() => undefined);
    throw e;
  }
  await nestedLoops(before);
}

/** The last id of the next `batch` people, in id order, with a visit or a derived relationship; null when none is left. */
async function lastOfNextBatch(tx: TenantTx, after: string | null, batch: number): Promise<string | null> {
  const next = after === null ? sql`true` : sql`contact_id > ${after}::uuid`;
  const { rows } = await sql<{ contact_id: string }>`
    select contact_id from (
      select contact_id from (
        (select distinct contact_id from platform.booking_attendee where ${next} order by contact_id limit ${batch}::int)
        union
        (select distinct contact_id from iam.service_relationship
          where source = 'booking_derived' and ${next} order by contact_id limit ${batch}::int)
      ) people order by contact_id limit ${batch}::int
    ) page order by contact_id desc limit 1`.execute(tx.db);
  return rows[0]?.contact_id ?? null;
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
