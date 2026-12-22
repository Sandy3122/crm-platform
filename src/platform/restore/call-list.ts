// The call list of a restore or move in plain words (M11-18; PADR-058 D 4), for the operator's screen and the ticket.
// Booking ids and start times only: never a name, a number or a contact id. The whole list, never cut.
import type { RestoredBooking } from '../booking/index.ts';

/** The lines the operator command prints; `null` is a dry run (nothing was loaded, so there is no list yet). */
export function callListLines(list: readonly RestoredBooking[] | null): string[] {
  if (list === null)
    return [
      'Reminders: a restore does not set them up again. The run with --confirm prints the bookings to call.',
    ];
  if (list.length === 0)
    return ['Reminders: no restored booking is still to come, so there is nobody to call.'];
  return [
    'WARNING: REMINDERS WERE NOT SET UP AGAIN.',
    `${list.length} restored booking(s) are still to come and these patients will not get an automatic reminder.`,
    'The clinic must check each booking by hand and call the patient. Booking id and start time (UTC):',
    ...list.map((b) => `  ${b.bookingId}  ${b.startsAt.toISOString()}`),
    `End of the call list: ${list.length} booking(s).`,
  ];
}
