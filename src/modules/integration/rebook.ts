// Cancel-and-recreate (PADR-046): the one rule both rebooking paths share. The sync links a rebooking by itself only
// when the cancelled attendee is linked to exactly one open Inquiry of the same Contact; a person who confirms a
// possible rebooking from the queue gets the same follow-up. One function, so the two paths cannot drift apart.
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { listInquiriesOfContact } from '../inquiry/index.ts';

/**
 * The one open Inquiry of `contactId` that the booking attendee is linked to, or null (no link, the Inquiry is closed,
 * or it belongs to another Contact). An attendee is linked to at most one Inquiry.
 */
export async function openInquiryOfAttendee(
  tx: TenantTx,
  attendeeId: string,
  contactId: string,
): Promise<string | null> {
  const linked = (
    await sql<{ inquiry_id: string }>`select inquiry_id from platform.rv_inquiry_attendee
                                       where booking_attendee_id = ${attendeeId}`.execute(tx.db)
  ).rows.map((r) => r.inquiry_id);
  if (linked.length === 0) return null;
  const open = (await listInquiriesOfContact(tx, contactId)).filter(
    (i) => i.outcome === 'open' && linked.includes(i.id),
  );
  return open.length === 1 ? (open[0] as { id: string }).id : null;
}

/** True when the attendee is already linked to an Inquiry (a second link would be refused). */
export async function attendeeIsLinked(tx: TenantTx, attendeeId: string): Promise<boolean> {
  const r = await sql<{ n: number }>`select count(*)::int as n from platform.rv_inquiry_attendee
                                      where booking_attendee_id = ${attendeeId}`.execute(tx.db);
  return (r.rows[0]?.n ?? 0) > 0;
}
