// The words for a refused move (M2-11) that need a record word, which the tenant can rename: the caller passes the
// words in (`bookingWord()` and `bookingsWord()` of words.ts), so this runs in plain node and is unit tested
// (refusal.test.ts). Every other refusal (slot_conflict, slot_not_available, overbooked_cannot_move, 403, 404...) has
// its words in api/errors.ts. null: use those.
//
// `field_owned_by_external_system` is deliberately NOT worded here: the API does not say which outside system owns the
// Location (Unite for the first customer, nothing of the kind for others), and a vendor name must not be written into a
// platform string. The generic text of api/errors.ts applies (no vendor name).
import type { ApiError } from '../../api/errors';
import { lower, t } from '../../records/t';

export function moveRefusal(error: ApiError, words: { booking: string; bookings: string }): string | null {
  switch (error.code) {
    case 'booking_cancelled':
      return t('calendar.refusal.cancelled', 'This {booking} was cancelled, so it cannot be moved.', {
        booking: lower(words.booking),
      });
    default:
      return null;
  }
}
