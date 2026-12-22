// The bookings still to come, for the call list of a restore or move (M11-18). Of PADR-058 D 4 only the call list exists:
// setting a skipped reminder up again (at most once per booking, while its time is still ahead) is NOT built. A restore
// writes no business event, so a booking it put back has no reminder. Ids and start times only.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';

export interface BookingToCall {
  bookingId: string;
  startsAt: Date;
  /** this run put the booking or one of its attendees back: it has no reminder. False: it may or may not have one. */
  putBack: boolean;
}

/**
 * EVERY booking of the transaction's tenant that is not cancelled and has not started, however far ahead. On purpose not
 * only the ones this run put back: a run cannot prove what an earlier run (stopped half way, or from another export) put
 * back, and a booking left out in silence is a patient nobody calls. `putBack` says what this run itself knows.
 */
export async function bookingsToCall(
  tx: TenantTx,
  clock: Clock,
  run: { bookingIds: readonly string[]; attendeeIds: readonly string[] },
): Promise<BookingToCall[]> {
  const r = await sql<{ id: string; starts_at: Date; put_back: boolean }>`
    select b.id, b.starts_at,
           (b.id = any(${[...run.bookingIds]}::uuid[])
            or exists (select 1 from platform.booking_attendee a
                        where a.booking_id = b.id and a.id = any(${[...run.attendeeIds]}::uuid[]))) as put_back
      from platform.booking b
     where b.status = 'booked' and b.starts_at >= ${clock.now()}
     order by b.starts_at, b.id`.execute(tx.db);
  return r.rows.map((x) => ({ bookingId: x.id, startsAt: new Date(x.starts_at), putBack: x.put_back }));
}
