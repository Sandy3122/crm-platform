// Booking system of record per Location (PADR-061, 006, 015): exactly one of (a) the Location's one external
// booking connection, or (b) Scheduling, the default when no connection exists. Switching is a planned
// migration with a cutover date, never a toggle while live bookings exist in both. Scheduling actions, the
// adapter, attendance actions and the assistant all branch on this one answer.
import { ProblemError } from '../http/problems.ts';

export type BookingSource = { kind: 'scheduling' } | { kind: 'external'; connectionId: string };

/** `connectionIds` are the active booking connections of ONE Location (PADR-015 allows at most one). */
export function bookingSourceFor(connectionIds: string[]): BookingSource {
  if (connectionIds.length > 1) throw new Error('a Location can have at most one booking connection');
  const [only] = connectionIds;
  return only ? { kind: 'external', connectionId: only } : { kind: 'scheduling' };
}

/** A switch is allowed only as a planned cutover: no live bookings in the system being left. */
export function assertCanSwitch(
  from: BookingSource,
  to: BookingSource,
  liveBookingsInFrom: number,
  cutoverSet: boolean,
): void {
  if (
    from.kind === to.kind &&
    (from.kind === 'scheduling' ||
      (to.kind === 'external' && from.kind === 'external' && from.connectionId === to.connectionId))
  )
    return;
  if (!cutoverSet || liveBookingsInFrom > 0)
    throw new Error(
      'switching the booking system needs a cutover date and no live bookings in the old system',
    );
}

/** Fields owned by the external system cannot be changed from Scheduling actions: 422. */
export function assertFieldWritable(source: BookingSource, fieldOwnedByExternal: boolean): void {
  if (source.kind === 'external' && fieldOwnedByExternal)
    throw new ProblemError('field_owned_by_external_system');
}

/** Revenue is hidden for Scheduling Locations (no invoices there). */
export const showsRevenue = (source: BookingSource): boolean => source.kind === 'external';
