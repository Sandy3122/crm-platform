// The pure parts of "Book appointment" from a Lead (M2-11, part B): the bodies sent, which person on the booking is
// the Lead's, and the words of every refusal that needs a record word. Relative imports only, so this runs in plain
// node (book-flow.test.ts). The form is book-form.tsx.
//
// The order of calls (one Idempotency-Key each): POST /v1/bookings, GET /v1/bookings/{id} (the 201 has no attendee
// ids), POST /v1/inquiries/{id}/attendee-links. No slot hold is used: a hold occupies the slot and the booking's own
// create would then answer slot_conflict.
import { isForbidden, isIpBlocked } from '../../api/errors';
import type { components } from '../../api/schema.gen';
import { lower, t } from '../../records/t';

type S = components['schemas'];

/** What the functions need of a refusal (an ApiError has both). */
export interface Refusal {
  status: number;
  code: string;
  /** the codes of the field errors (`slot_not_available`...), when the answer had any */
  fields?: readonly string[];
}

/** The longest overbook reason the API takes (BookingCreate.overbook.reason). */
export const REASON_MAX = 300;

export function bookingBody(input: {
  locationId: string;
  serviceId: string;
  resourceId: string;
  contactId: string;
  /** an instant with an offset */
  startsAt: string;
  /** set only after the API said the slot is taken or full and the person gave a reason */
  overbookReason?: string;
}): S['BookingCreate'] {
  return {
    location_id: input.locationId,
    service_id: input.serviceId,
    starts_at: input.startsAt,
    resource_ids: [input.resourceId],
    contact_ids: [input.contactId],
    ...(input.overbookReason === undefined ? {} : { overbook: { reason: input.overbookReason } }),
  };
}

/** The link between the Lead and the visit. `exact`: the Contact was named on the booking. */
export function linkBody(attendeeId: string): { booking_attendee_id: string; method: 'exact' } {
  return { booking_attendee_id: attendeeId, method: 'exact' };
}

/** The Lead's person on the booking: the first attendee that is not cancelled and is the Lead's Contact. */
export function attendeeFor(
  attendees: readonly { id: string; contact_id: string | null; status: string }[],
  contactId: string,
): string | null {
  return (
    attendees.find((a) => a.contact_id === contactId && a.status !== 'cancelled')?.id ??
    attendees.find((a) => a.contact_id === contactId)?.id ??
    null
  );
}

/** What is wrong with the overbook reason (trimmed, 1 to 300 characters), or null. */
export function reasonProblem(raw: string): 'required' | 'tooLong' | null {
  const length = [...raw.trim()].length;
  if (length === 0) return 'required';
  return length > REASON_MAX ? 'tooLong' : null;
}

/** A taken slot or a full session: the one refusal that offers an overbook (the API decides who may). */
export function offersOverbook(r: Refusal): boolean {
  return r.status === 409 && (r.code === 'slot_conflict' || r.code === 'capacity_full');
}

export interface BookWords {
  /** the tenant's words, as written in the catalogue ("Booking", "Contact", "Lead") */
  booking: string;
  bookings: string;
  contact: string;
  lead: string;
}

/**
 * The words when the Location's bookings are kept in another system (the availability call and the create both answer
 * 422 `field_owned_by_external_system`). No vendor is named: the API does not say which system it is.
 */
export const externalCreateWord = (w: BookWords): string =>
  t('leads.book.external', '{bookings} for this Location are made in another system. Book there.', {
    bookings: w.bookings,
  });

/** The one refusal whose outcome is unknown: no answer at all, a server failure, or "still running". */
export function isUnknownCreate(r: Refusal | null): boolean {
  return r === null || r.status >= 500 || (r.status === 409 && r.code === 'request_in_progress');
}

/** The time is not free any more: the one 400 after which the chosen time is dropped. */
export const slotGone = (r: Refusal): boolean =>
  r.status === 400 && !!r.fields?.includes('slot_not_available');

/** Words for a refused create that need a record word. null: the default words of api/errors.ts. */
export function bookRefusal(error: Refusal, w: BookWords, overbooking: boolean): string | null {
  if (error.code === 'field_owned_by_external_system') return externalCreateWord(w);
  if (isForbidden(error) && overbooking) {
    return t('leads.book.overbookForbidden', 'You are not allowed to overbook.');
  }
  if (offersOverbook(error) && !overbooking) {
    return error.code === 'capacity_full'
      ? t('leads.book.full', 'That time is full. Pick another time, or book over the limit and say why.')
      : t('leads.book.taken', 'That time is taken. Pick another time, or book over it and say why.');
  }
  if (error.status === 404) {
    return t(
      'leads.book.notFound',
      'Nothing was booked. Something here could not be found. Reload and check.',
    );
  }
  if (error.status === 409 && error.code === 'record_merged') {
    return t(
      'leads.book.merged',
      'Nothing was booked. This {contact} was merged into another one. Open that {contact} and book from there.',
      { contact: lower(w.contact) },
    );
  }
  if (error.status === 410) {
    return t('leads.book.erased', 'Nothing was booked. This {contact} was erased.', {
      contact: lower(w.contact),
    });
  }
  return null;
}

/** The line shown when the booking exists and the link to the Lead does not. */
export const notLinkedWord = (lead: string): string =>
  t('leads.book.notLinked', 'Booked, but not linked to this {lead} yet.', { lead: lower(lead) });

export type LinkOutcome = { kind: 'stands'; message: string } | { kind: 'retry' };

/**
 * A refused link. The booking stands in every case and is never cancelled. `stands`: repeating the call cannot help
 * (no permission, the person does not match, the visit belongs to another Lead, the Lead is gone); the words say so
 * and the sheet offers the calendar, not a Retry. `retry`: anything else (the server, the network): the person can
 * send the link again, and linking again answers 200 and changes nothing.
 */
export function linkOutcome(r: Refusal, w: BookWords): LinkOutcome {
  const lead = lower(w.lead);
  const stands = (message: string): LinkOutcome => ({ kind: 'stands', message });
  // the address refusal is not about this link: the words say the address, and that the booking was made
  if (isIpBlocked(r)) {
    return stands(
      t(
        'leads.book.linkIpBlocked',
        'Your address is not on this workspace’s allowed list, so the {booking} was made but not linked to this {lead}. Sign in from an allowed address or ask an administrator.',
        { booking: lower(w.booking), lead },
      ),
    );
  }
  if (r.status === 403) {
    return stands(
      t(
        'leads.book.linkForbidden',
        'You are not allowed to link {bookings} to this {lead}. The {booking} was made.',
        {
          bookings: lower(w.bookings),
          booking: lower(w.booking),
          lead,
        },
      ),
    );
  }
  if (r.status === 422 && r.code === 'attendee_contact_mismatch') {
    return stands(
      t('leads.book.mismatch', 'Booked, but not linked: this is not the person on this {lead}.', { lead }),
    );
  }
  if (r.status === 409 && r.code === 'attendee_already_linked') {
    return stands(
      t('leads.book.alreadyLinked', 'Booked, but not linked: already linked to another {lead}.', { lead }),
    );
  }
  if (r.status === 404 || r.status === 410 || (r.status === 409 && r.code === 'record_merged')) {
    return stands(
      t('leads.book.leadGone', 'Booked, but not linked: this {lead} was erased, merged or cannot be seen.', {
        lead,
      }),
    );
  }
  return { kind: 'retry' };
}
