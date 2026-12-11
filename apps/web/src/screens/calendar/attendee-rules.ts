// What can be done to a person on a booking, and the words for it (M2-12). Plain node: relative imports only, so the
// rules are unit tested (attendee-rules.test.ts). The record word ("booking") is passed in by the caller, because the
// tenant can rename it (words.ts); the API's own codes for a refusal are listed in api/errors.ts.
import { type ApiError, isForbidden } from '../../api/errors';
import { lower, t } from '../../records/t';

export type AttendeeStatus = 'booked' | 'confirmed' | 'attended' | 'no_show' | 'cancelled';
export type AttendeeAction = 'confirm' | 'attended' | 'no_show' | 'cancel';

/** The status a person has once the action went through (the row looks for it to move focus). */
export const RESULT_STATUS: Record<AttendeeAction, AttendeeStatus> = {
  confirm: 'confirmed',
  attended: 'attended',
  no_show: 'no_show',
  cancel: 'cancelled',
};

/**
 * Which actions a person in this status is offered, in the order they are shown. Marked, no-show and removed people have
 * none. `sole`: they are the only person not removed, and the API refuses to remove the last one (the way out is to
 * cancel the booking), so Remove is not offered when it can only fail.
 */
export function actionsFor(status: string, sole = false): AttendeeAction[] {
  switch (status) {
    case 'booked':
      return sole ? ['confirm', 'attended', 'no_show'] : ['confirm', 'attended', 'no_show', 'cancel'];
    case 'confirmed':
      return sole ? ['attended', 'no_show'] : ['attended', 'no_show', 'cancel'];
    default:
      return [];
  }
}

/** The button: it names what happens. */
export function actionLabel(action: AttendeeAction): string {
  switch (action) {
    case 'confirm':
      return t('calendar.people.confirm', 'Confirm');
    case 'attended':
      return t('calendar.people.attended', 'Mark attended');
    case 'no_show':
      return t('calendar.people.noShow', 'Mark no-show');
    case 'cancel':
      return t('calendar.people.remove', 'Remove');
  }
}

/** What a screen reader hears after it went through. */
export function actionDone(action: AttendeeAction, name: string, booking: string): string {
  switch (action) {
    case 'confirm':
      return t('calendar.people.done.confirm', '{name} confirmed', { name });
    case 'attended':
      return t('calendar.people.done.attended', '{name} marked attended', { name });
    case 'no_show':
      return t('calendar.people.done.noShow', '{name} marked no-show', { name });
    case 'cancel':
      return t('calendar.people.done.remove', '{name} removed from the {booking}', {
        name,
        booking: lower(booking),
      });
  }
}

const hasField = (error: ApiError, code: string) => error.fieldErrors.some((f) => f.code === code);

/** The person is the last one on the booking: the way out is to cancel the booking (an inline path, not a dead end). */
export const isLastAttendee = (error: ApiError | null): boolean =>
  !!error && error.status === 400 && hasField(error, 'last_attendee');

/** The booking is full: the only way to add the person is the over-capacity prompt, which is offered after this answer and not before. */
export const isCapacityFull = (error: ApiError | null): boolean =>
  !!error && error.status === 409 && error.code === 'capacity_full';

/**
 * The words for a refusal of these routes that the default words (api/errors.ts) do not have or get wrong here.
 * null: use the default. `overbook` is true when the request carried the over-capacity reason (only then is a 403
 * about that permission).
 */
export function attendeeRefusal(error: ApiError, ctx: { overbook: boolean; booking: string }): string | null {
  const booking = lower(ctx.booking);
  if (isForbidden(error) && ctx.overbook) {
    return t('calendar.people.noOverbook', 'You are not allowed to overbook.');
  }
  if (error.code === 'booking_cancelled') {
    return t(
      'calendar.people.cancelledBooking',
      'This {booking} was cancelled, so its people cannot be changed.',
      {
        booking,
      },
    );
  }
  if (isLastAttendee(error)) {
    return t(
      'calendar.people.lastPerson',
      'This is the last person on the {booking}, so they cannot be removed.',
      {
        booking,
      },
    );
  }
  if (error.status === 400 && hasField(error, 'not_allowed_now')) {
    return t('calendar.people.notAllowed', 'That cannot be done now. The list shows the latest state.');
  }
  if (error.status === 400 && hasField(error, 'duplicate')) {
    return t('calendar.people.duplicate', 'This person is already on the {booking}.', { booking });
  }
  return null;
}

/** The word for a status as a count line ("Attended 2"); the same words as a person's row (words.ts). */
type StatusWord = (status: string, bookingCancelled: boolean) => string;

/**
 * The Attendance line of the booking sheet. Each status is counted ("Booked 1 · Attended 2"). When everyone still on the
 * booking has the same status and there is more than one of them, the count says so plainly ("Attended 3 of 3"), so a
 * booking whose people are all marked attended reads as such even though the booking's own status stays "Booked".
 * People taken off the booking (status cancelled) are counted on their own and never in the "of".
 */
export function attendanceLine(
  statuses: readonly string[],
  order: readonly string[],
  wordOf: StatusWord,
  bookingCancelled: boolean,
): string {
  const active = statuses.filter((s) => s !== 'cancelled').length;
  return order
    .map((s) => ({ s, n: statuses.filter((x) => x === s).length }))
    .filter((c) => c.n > 0)
    .map((c) => {
      const word = wordOf(c.s, bookingCancelled);
      return c.s !== 'cancelled' && c.n > 1 && c.n === active
        ? t('calendar.sheet.attendance.all', '{status} {count} of {total}', {
            status: word,
            count: c.n,
            total: active,
          })
        : `${word} ${c.n}`;
    })
    .join(' · ');
}
