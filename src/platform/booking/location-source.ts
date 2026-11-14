// The production answer to "who owns this Location's bookings?" (PADR-061, 05e:172): the Location's one active
// external booking connection, or Scheduling when it has none. Reads platform.location_booking_connection inside the
// caller's tenant transaction; another tenant's Location has no visible rows, so it reads as Scheduling (the caller
// has already established that the Location is theirs).
import { sql, type TenantTx } from '../db/index.ts';
import { assertFieldWritable, type BookingSource, bookingSourceFor } from './source.ts';

export async function bookingSourceOfLocation(tx: TenantTx, locationId: string): Promise<BookingSource> {
  const rows = await tx.db
    .selectFrom('platform.location_booking_connection')
    .select('id')
    .where('location_id', '=', locationId)
    .where('state', '=', 'active')
    .execute();
  return bookingSourceFor(rows.map((r) => r.id));
}

/** Scheduling configuration of a Location is owned by the external system on such a Location: 422. */
export async function assertSchedulingOwns(tx: TenantTx, locationId: string): Promise<void> {
  // The Location row is held FOR SHARE until the caller's transaction ends: a binding of this Location to an external
  // system (which locks the row FOR UPDATE and counts the live bookings) waits for a booking that has already passed
  // this check, and a booking that starts after the binding sees it. Without the lock a booking could commit
  // just after the bind counted zero, leaving a Scheduling booking with occupancy at an external Location.
  await sql`select id from platform.location where id = ${locationId} for share`.execute(tx.db);
  assertFieldWritable(await bookingSourceOfLocation(tx, locationId), true);
}

/**
 * Live bookings of a Location at `now` (PADR-061: a switch of booking system is a planned cutover, never while live
 * bookings exist in the system being left): status booked and ending after `now`. `linkedTo` counts only the bookings
 * that came from that external connection (the ones the external system owns); without it, the Scheduling ones (no
 * external link).
 */
export async function countLiveBookings(
  tx: TenantTx,
  locationId: string,
  now: Date,
  linkedTo?: string,
): Promise<number> {
  let q = tx.db
    .selectFrom('platform.booking as b')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('b.location_id', '=', locationId)
    .where('b.status', '=', 'booked')
    .where('b.ends_at', '>', now);
  if (linkedTo)
    q = q.where((eb) =>
      eb.exists(
        eb
          .selectFrom('platform.booking_external_link as l')
          .select('l.id')
          .whereRef('l.booking_id', '=', 'b.id')
          .where('l.unite_connection_id', '=', linkedTo),
      ),
    );
  else
    q = q.where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('platform.booking_external_link as l')
            .select('l.id')
            .whereRef('l.booking_id', '=', 'b.id'),
        ),
      ),
    );
  return Number((await q.executeTakeFirstOrThrow()).n);
}

/** True when the booking holds a slot in Scheduling's own calendar: such a booking is never changed by the external sync. */
export async function bookingHoldsSchedulingSlot(tx: TenantTx, bookingId: string): Promise<boolean> {
  const r = await sql`select 1 from platform.resource_occupancy o
      join platform.booking_resource r on r.id = o.booking_resource_id
     where r.booking_id = ${bookingId} limit 1`.execute(tx.db);
  return r.rows.length > 0;
}
