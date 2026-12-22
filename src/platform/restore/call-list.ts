// The call list of a restore or move in plain words (M11-18; PADR-058 D 4), for the operator's screen and the ticket.
// Booking ids and start times only: never a name, a number or a contact id. The whole list, never cut.
import type { BookingToCall } from '../booking/index.ts';

/** The lines the operator command prints; `null` is a dry run (nothing was loaded, so there is no list yet). */
export function callListLines(list: readonly BookingToCall[] | null): string[] {
  if (list === null)
    return [
      'Reminders: a restore does not set them up again. The run with --confirm prints the bookings to check.',
    ];
  if (list.length === 0)
    return ['Reminders: the clinic has no booking still to come, so there is nobody to call.'];
  const putBack = list.filter((b) => b.putBack).length;
  return [
    'WARNING: REMINDERS WERE NOT SET UP AGAIN FOR RESTORED BOOKINGS.',
    `The clinic has ${list.length} booking(s) still to come. This run put back ${putBack} of them, marked PUT BACK: those patients get no automatic reminder.`,
    'The others may include bookings an earlier run put back, and bookings whose reminders are fine: this tool cannot tell them apart.',
    'The clinic must check every booking below by hand and call the patient where needed. Booking id and start time (UTC):',
    ...list.map((b) => `  ${b.bookingId}  ${b.startsAt.toISOString()}${b.putBack ? '  PUT BACK' : ''}`),
    `End of the call list: ${list.length} booking(s), ${putBack} put back by this run.`,
  ];
}
