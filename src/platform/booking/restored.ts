// Restored bookings that are still to come (M11-18; PADR-058 D 4). A restore writes no business event, so nothing arms
// a reminder for a booking it put back: the clinic gets these as a call list. Ids and start times only.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';

export interface RestoredBooking {
  bookingId: string;
  startsAt: Date;
}

/**
 * Every booking of the transaction's tenant that a restore put back, is not cancelled and has not started: the rows this
 * run inserted, the bookings that got an attendee back in this run, and those an earlier run put back (its change-feed
 * entry with origin `restore`: a run that stopped half way, or one whose output was lost, is simply run again). All of
 * them, however near or far: PADR-058 D 4 sets no window, and one left out in silence is a patient nobody calls.
 */
export async function restoredBookingsAhead(
  tx: TenantTx,
  clock: Clock,
  run: { bookingIds: readonly string[]; attendeeIds: readonly string[] },
): Promise<RestoredBooking[]> {
  const r = await sql<{ id: string; starts_at: Date }>`
    select b.id, b.starts_at
      from platform.booking b
     where b.status = 'booked' and b.starts_at >= ${clock.now()}
       and (b.id = any(${[...run.bookingIds]}::uuid[])
            or exists (select 1 from platform.booking_attendee a
                        where a.booking_id = b.id and a.id = any(${[...run.attendeeIds]}::uuid[]))
            or b.id in (select c.entity_id from platform.change_entry c
                         where c.entity_type = 'booking' and c.origin = 'restore'))
     order by b.starts_at, b.id`.execute(tx.db);
  return r.rows.map((x) => ({ bookingId: x.id, startsAt: new Date(x.starts_at) }));
}
