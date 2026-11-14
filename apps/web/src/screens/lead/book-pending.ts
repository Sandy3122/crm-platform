// A booking that was made from a Lead and whose link to the Lead is not done (M2-11, part B). It outlives the sheet:
// closing the sheet must not make the person forget the booking exists, or "Book appointment" would book it a second
// time. Kept in memory only, by Lead id, and forgotten with the rest of the client state on tenant switch, logout and
// an ended session (registerClearable). Holds ids and the words of a summary line, never a name.
import { registerClearable } from '@/api/clear';

export interface PendingBooking {
  id: string;
  /** the Lead's person on the booking, once it was read (so a Retry sends the link only) */
  attendeeId: string | null;
  /** service, day and time as text, for the line under the notice */
  summary: string[];
  /** the booking's local day (YYYY-MM-DD), for "Open in calendar" */
  date: string;
}

const pending = new Map<string, PendingBooking>();

registerClearable(() => pending.clear());

export const getPending = (leadId: string): PendingBooking | null => pending.get(leadId) ?? null;
export const setPending = (leadId: string, booking: PendingBooking): void => {
  pending.set(leadId, booking);
};
export const clearPending = (leadId: string): void => {
  pending.delete(leadId);
};
