// The words of the Calendar. The record word for a booking comes from the core catalogue (nav/entities.ts, read through
// labels.ts) so a tenant's own word reaches the Calendar like every other record word. Other words go through t() with
// `calendar.*` ids.
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';

export const bookingWord = (): string => entityLabel('booking', 'one');
export const bookingsWord = (): string => entityLabel('booking', 'many');

/** "No bookings on this day" / "No bookings this week", with the tenant's word for a booking. */
export const emptyDayWord = (): string =>
  t('calendar.empty.day', 'No {things} on this day', { things: lower(bookingsWord()) });
export const emptyWeekWord = (): string =>
  t('calendar.empty.week', 'No {things} this week', { things: lower(bookingsWord()) });

/** The Location's outside system may have new bookings that the CRM holds back (`new_bookings_held`, M12-02f). */
export const newHeldWord = (): string =>
  t('calendar.newHeld', 'New {things} may be missing here. Check Unite before you say that a time is free.', {
    things: lower(bookingsWord()),
  });

function closureWord(category: string): string {
  switch (category) {
    case 'holiday':
      return t('calendar.closure.holiday', 'Holiday');
    case 'maintenance':
      return t('calendar.closure.maintenance', 'Maintenance');
    case 'training':
      return t('calendar.closure.training', 'Training');
    default:
      return category; // a code added later: shown as it is, never hidden
  }
}

/**
 * The label of a closed day: the closure's category in words ("Closed: Holiday"), plain "Closed" for the category
 * `other`, and "Not open" for a weekday the Location has no opening hours on (no closure behind it).
 */
export function closedLabel(closure: { category: string } | undefined): string {
  if (!closure) return t('calendar.closed.notOpen', 'Not open');
  if (closure.category === 'other') return t('calendar.closed', 'Closed');
  return t('calendar.closed.reason', 'Closed: {reason}', { reason: closureWord(closure.category) });
}

/**
 * The status of a person on a booking (the API's enum) in words. A person taken off a booking that is still booked is
 * "Removed" (what the Remove button did); "Cancelled" is the word once the booking itself is cancelled.
 */
export function attendeeStatusWord(status: string, bookingCancelled = false): string {
  switch (status) {
    case 'booked':
      return t('calendar.attendee.booked', 'Booked');
    case 'confirmed':
      return t('calendar.attendee.confirmed', 'Confirmed');
    case 'attended':
      return t('calendar.attendee.attended', 'Attended');
    case 'no_show':
      return t('calendar.attendee.noShow', 'No-show');
    case 'cancelled':
      return bookingCancelled
        ? t('calendar.attendee.cancelled', 'Cancelled')
        : t('calendar.attendee.removed', 'Removed');
    default:
      return status;
  }
}

export const ATTENDEE_ORDER = ['booked', 'confirmed', 'attended', 'no_show', 'cancelled'] as const;

export const cancelledWord = (): string => t('calendar.cancelled', 'Cancelled');
export const unknownServiceWord = (): string => t('calendar.service.unknown', 'Unknown service');
