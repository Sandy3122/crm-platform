// A person resolves an item of the Unite attention queue (M3-13; PADR-046). What each resolution does:
//  - `dismissed`: fits every open item. A person looked; nothing changes but the item.
//  - `confirmed_gone`: fits `missing` and `needs_attention`. The person confirms the appointment is gone in Unite: the
//    CRM booking is cancelled (reason `cancelled_in_external_system`, a `booking.cancelled` event of the caller's
//    origin) when it is still booked; the appointment's other open missing / needs-attention item ends with it.
//  - `linked`: fits `possible_rebooking` (`related_booking_id` the cancelled booking, `booking_id` the new one). The
//    two are linked (`linkRebooking`); when the cancelled attendee is linked to exactly one open Inquiry of the same
//    Contact (the rule the sync applies, src/modules/integration/rebook.ts), the new attendee is linked to it,
//    `staff_confirmed`.
// A resolution that does not fit the kind: 400 `bad_request`, errors[] code `resolution_not_allowed`. Unknown,
// malformed, already resolved and other tenants' ids answer null (the route's 404). Everything runs in the caller's
// transaction: the booking change, its feed entry and audit row, and the item's own feed entry and audit row commit
// together or not at all. The booking is locked before the item is updated, the order the sync takes them in.
import { cancelBooking, linkRebooking } from '../../platform/booking/commands.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { type InquiryCtx, linkAttendee } from '../inquiry/index.ts';
import { recordBookingWrite } from '../scheduling/index.ts';
import { type AttentionKind, type AttentionRecord, getAttention, resolveAttentionItem } from './attention.ts';
import { attendeeIsLinked, openInquiryOfAttendee } from './rebook.ts';

export type StaffResolution = 'dismissed' | 'confirmed_gone' | 'linked';

/** The kinds each resolution fits; `dismissed` fits all. */
const FITS: Record<StaffResolution, readonly AttentionKind[] | 'all'> = {
  dismissed: 'all',
  confirmed_gone: ['missing', 'needs_attention'],
  linked: ['possible_rebooking'],
};
const GONE_KINDS: AttentionKind[] = ['missing', 'needs_attention'];
/** The reason the sync writes on a booking cancelled in Unite (platform/booking/external.ts is the sync's door only). */
const EXTERNAL_CANCEL_REASON = 'cancelled_in_external_system';

export interface StaffResolveCtx {
  tx: TenantTx;
  clock: Clock;
  registry: WorkRegistry;
  bus: EventBus;
  actor: { actorType: 'membership' | 'service_client'; actorId: string; correlationId: string };
  origin: 'user' | 'integration';
}

const notAllowed = (): never => {
  throw new ProblemError('bad_request', {
    errors: [{ field: 'resolution', code: 'resolution_not_allowed' }],
  });
};

export async function resolveAttentionByStaff(
  c: StaffResolveCtx,
  id: string,
  resolution: StaffResolution,
): Promise<AttentionRecord | null> {
  const item = await getAttention(c.tx, id);
  if (item?.state !== 'open') return null;
  const fits = FITS[resolution];
  if (fits !== 'all' && !fits.includes(item.kind)) notAllowed();

  const deps = { clock: c.clock, registry: c.registry };
  const events = { bus: c.bus, origin: c.origin, correlationId: c.actor.correlationId };
  const by = {
    membershipId: c.actor.actorId,
    correlationId: c.actor.correlationId,
    actorType: c.actor.actorType,
  };
  const bookingWrite = (bookingId: string, action: string) =>
    recordBookingWrite(c.tx, deps, { actor: c.actor, origin: c.origin, bookingId, action, op: 'updated' });

  if (resolution === 'confirmed_gone' && item.bookingId !== null) {
    const b = await c.tx.db
      .selectFrom('platform.booking')
      .select('status')
      .where('id', '=', item.bookingId)
      .executeTakeFirst();
    if (b?.status === 'booked') {
      await cancelBooking(
        c.tx,
        { clock: c.clock, events },
        { bookingId: item.bookingId, reason: EXTERNAL_CANCEL_REASON },
      );
      await bookingWrite(item.bookingId, 'booking.cancelled');
    }
  }

  if (resolution === 'linked') {
    const cancelledId = item.relatedBookingId;
    const newId = item.bookingId;
    if (cancelledId === null || newId === null) return notAllowed();
    await linkRebooking(
      c.tx,
      { clock: c.clock, events },
      { cancelledBookingId: cancelledId, newBookingId: newId },
    );
    await bookingWrite(cancelledId, 'booking.rebooked');
    await followInquiry(c, cancelledId, newId);
  }

  const done = await resolveAttentionItem(c.tx, deps, item.id, by, resolution);
  // resolved meanwhile (a poll saw the appointment again): the whole change rolls back and the caller gets the 404
  if (!done) throw new ProblemError('not_found');

  if (resolution === 'confirmed_gone') {
    const siblings = await c.tx.db
      .selectFrom('platform.sync_attention_item')
      .select('id')
      .where('unite_connection_id', '=', item.connectionId)
      .where('appointment_id', '=', item.appointmentId)
      .where('kind', 'in', GONE_KINDS)
      .where('state', '=', 'open')
      .execute();
    for (const s of siblings) await resolveAttentionItem(c.tx, deps, s.id, by, resolution);
  }
  return done;
}

/**
 * The Inquiry follows the rebooking: for each attendee of the cancelled booking whose Contact also attends the new one
 * and is linked to exactly one open Inquiry, the new attendee is linked to that Inquiry (never a second link).
 */
async function followInquiry(c: StaffResolveCtx, cancelledId: string, newId: string): Promise<void> {
  const attendees = await c.tx.db
    .selectFrom('platform.booking_attendee')
    .select(['id', 'booking_id', 'contact_id'])
    .where('booking_id', 'in', [cancelledId, newId])
    .orderBy('id')
    .execute();
  const ictx: InquiryCtx = {
    tx: c.tx,
    clock: c.clock,
    registry: c.registry,
    actor: c.actor,
    origin: c.origin,
    bus: c.bus,
  };
  for (const old of attendees.filter((a) => a.booking_id === cancelledId)) {
    const next = attendees.find((a) => a.booking_id === newId && a.contact_id === old.contact_id);
    if (!next) continue;
    const inquiryId = await openInquiryOfAttendee(c.tx, old.id, old.contact_id);
    if (inquiryId === null || (await attendeeIsLinked(c.tx, next.id))) continue;
    await linkAttendee(ictx, inquiryId, { bookingAttendeeId: next.id, method: 'staff_confirmed' });
  }
}
