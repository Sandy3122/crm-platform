// The call list of a restore or move in plain words (M11-18; PADR-058 D 4), for the operator's screen and the ticket. The
// final list, with a reason per reminder, is that of set-up-reminders (reminder-lines.ts).
// Booking ids and start times only: never a name, a number or a contact id. The whole list, never cut.
import type { BookingToCall } from '../booking/index.ts';

/** The lines the operator command prints; `null` is a dry run (nothing was loaded, so there is no list yet). */
export function callListLines(list: readonly BookingToCall[] | null): string[] {
  if (list === null)
    return [
      'Reminders: a load sets none up again. After it run read-unite, then set-up-reminders: the clinic does not open before.',
    ];
  if (list.length === 0)
    return ['Reminders: the clinic has no booking still to come, so there is nobody to call.'];
  const putBack = list.filter((b) => b.putBack).length;
  return [
    'WARNING: REMINDERS ARE NOT SET UP YET. Run set-up-reminders after read-unite: it sets up what it can and prints the list of patients to call.',
    `The clinic has ${list.length} booking(s) still to come. This run put back ${putBack} of them, marked PUT BACK: those patients get no automatic reminder until then.`,
    'The others may include bookings an earlier run put back, and bookings whose reminders are fine: this tool cannot tell them apart.',
    'Every booking still to come, booking id and start time (UTC):',
    ...list.map((b) => `  ${b.bookingId}  ${b.startsAt.toISOString()}${b.putBack ? '  PUT BACK' : ''}`),
    `End of the call list: ${list.length} booking(s), ${putBack} put back by this run.`,
  ];
}
