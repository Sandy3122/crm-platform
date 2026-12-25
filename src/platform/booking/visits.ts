// M16-11b part 2 (plan 4.4, 4.5): the visits behind seats, read only, for a reader that knows seats by their links (the ad-result
// module gets them from the Inquiry module). A visit from an outside system is dated by its start, not by the sync (external.ts),
// so a late sync can bring old visits: the reader decides what is too old.
import type { TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';

export interface SeatVisit {
  attendeeId: string;
  bookingId: string;
  /** the seat is still held: neither the visit nor the seat is cancelled */
  active: boolean;
  attended: boolean;
  attendedAt: Date | null;
  startsAt: Date;
}

/** The visit of each of these seats, by seat id; a seat the business does not have is left out. */
export async function visitsOfSeats(tx: TenantTx, attendeeIds: readonly string[]): Promise<SeatVisit[]> {
  const ids = attendeeIds.filter(isUuid);
  if (ids.length === 0) return [];
  const rows = await tx.db
    .selectFrom('platform.booking_attendee as a')
    .innerJoin('platform.booking as b', (j) =>
      j.onRef('b.tenant_id', '=', 'a.tenant_id').onRef('b.id', '=', 'a.booking_id'),
    )
    .select([
      'a.id',
      'a.booking_id',
      'a.status',
      'a.attended_at',
      'b.status as booking_status',
      'b.starts_at',
    ])
    .where('a.id', 'in', ids)
    .orderBy('a.id')
    .execute();
  return rows.map((r) => ({
    attendeeId: r.id,
    bookingId: r.booking_id,
    active: r.booking_status !== 'cancelled' && r.status !== 'cancelled',
    attended: r.status === 'attended',
    attendedAt: r.attended_at === null ? null : new Date(r.attended_at),
    startsAt: new Date(r.starts_at),
  }));
}

/** The seats of a visit, by id. */
export async function seatsOfBooking(tx: TenantTx, bookingId: string): Promise<string[]> {
  if (!isUuid(bookingId)) return [];
  const rows = await tx.db
    .selectFrom('platform.booking_attendee')
    .select('id')
    .where('booking_id', '=', bookingId)
    .orderBy('id')
    .execute();
  return rows.map((r) => r.id);
}
