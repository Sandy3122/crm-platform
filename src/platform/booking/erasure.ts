// Contact erasure and the free text of bookings (M2 audit F2). Staff type three texts about visits: the attendee's
// overbook reason (about that person), and the booking's cancel reason and slot overbook reason (about the booking).
//  - the erased person's own attendee reason is always replaced by the marker;
//  - the booking's two texts are replaced only when EVERY attendee row of the booking (any status) is an erased
//    Contact, counting Contacts erased earlier: while someone else is still on the booking the text stays;
//  - a booking with no attendee rows names no Contact and is left alone.
// Only the text changes (flags, statuses and versions stay), so the table CHECKs hold. Callers take this BEFORE the
// service-relationship lock of the same Contacts (see the lock order below). Runs in the erasure's tenant
// transaction; no log lines, and the counts go into the one audit row of the erasure hooks.
import { sql, type TenantTx } from '../db/index.ts';
import { scrubOccupancyReasons } from './occupancy.ts';

export const ERASED_TEXT = 'erased';

/** Which of these Contact ids are erased. Supplied by the composition root (the Contact module owns the status). */
export type ErasedAmong = (contactIds: string[]) => Promise<Set<string>>;

export async function scrubBookingTextOfContacts(
  tx: TenantTx,
  contactIds: string[],
  erasedAmong: ErasedAmong,
): Promise<Record<string, number>> {
  if (contactIds.length === 0) return {};
  // Lock order (migration-reviewer finding): the booking commands lock the Booking, then its rows, then the
  // per-Contact relationship lock. Erasure holds the Contact row already; it locks the person's Bookings here, in id
  // order, BEFORE any booking row and before the relationship lock (the composition root calls this hook first), so
  // the two orders agree. It also serialises two erasures of people on one booking: the second waits, then reads the
  // attendees again (READ COMMITTED) and sees the first one's erased Contact.
  await sql`
    select id from platform.booking
    where id in (select booking_id from platform.booking_attendee where contact_id = any(${contactIds}::uuid[]))
    order by id for update`.execute(tx.db);
  const seats = await sql`
    update platform.booking_attendee set overbook_reason = ${ERASED_TEXT}
    where contact_id = any(${contactIds}::uuid[]) and overbook_reason is not null
      and overbook_reason <> ${ERASED_TEXT}`.execute(tx.db);

  const rows = await tx.db
    .selectFrom('platform.booking_attendee as a')
    .innerJoin('platform.booking_attendee as o', 'o.booking_id', 'a.booking_id')
    .select(['a.booking_id', 'o.contact_id'])
    .where('a.contact_id', 'in', contactIds)
    .execute();
  const erasing = new Set(contactIds);
  const others = [...new Set(rows.map((r) => r.contact_id).filter((id) => !erasing.has(id)))];
  const erased = others.length > 0 ? await erasedAmong(others) : new Set<string>();
  const kept = new Set<string>();
  for (const r of rows) if (!erasing.has(r.contact_id) && !erased.has(r.contact_id)) kept.add(r.booking_id);
  const bookingIds = [...new Set(rows.map((r) => r.booking_id))].filter((id) => !kept.has(id));

  let cancelled = 0;
  if (bookingIds.length > 0) {
    const r = await sql`
      update platform.booking set cancel_reason = ${ERASED_TEXT}
      where id = any(${bookingIds}::uuid[]) and cancel_reason is not null
        and cancel_reason <> ${ERASED_TEXT}`.execute(tx.db);
    cancelled = Number(r.numAffectedRows ?? 0);
  }
  // The external link's fingerprint hashes the person's Unite PIN with data that stays in clear on the same row (the
  // time, the doctor, the status): with the PIN as the only unknown it could be guessed back. It is overwritten with a
  // constant, and the raw visit type goes with it; the poll then skips these links (their Contact is erased).
  const links = await sql`
    update platform.booking_external_link set fingerprint = ${ERASED_TEXT}, visit_type_raw = null
    where booking_id in (select booking_id from platform.booking_attendee where contact_id = any(${contactIds}::uuid[]))
      and (fingerprint <> ${ERASED_TEXT} or visit_type_raw is not null)`.execute(tx.db);
  // the same hash sits on the write records of these bookings (the fresh read before a write): overwritten the same way
  const ops = await sql`
    update platform.external_operation set fresh_fingerprint = ${ERASED_TEXT}
    where booking_id in (select booking_id from platform.booking_attendee where contact_id = any(${contactIds}::uuid[]))
      and fresh_fingerprint is distinct from ${ERASED_TEXT}`.execute(tx.db);
  return {
    external_operation_fingerprints: Number(ops.numAffectedRows ?? 0),
    external_link_fingerprints: Number(links.numAffectedRows ?? 0),
    booking_seat_reasons: Number(seats.numAffectedRows ?? 0),
    booking_cancel_reasons: cancelled,
    booking_slot_reasons: await scrubOccupancyReasons(tx, bookingIds, ERASED_TEXT),
  };
}
