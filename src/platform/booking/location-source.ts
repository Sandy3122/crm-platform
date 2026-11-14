// The production answer to "who owns this Location's bookings?" (PADR-061, 05e:172): the Location's one active
// external booking connection, or Scheduling when it has none. Reads platform.location_booking_connection inside the
// caller's tenant transaction; another tenant's Location has no visible rows, so it reads as Scheduling (the caller
// has already established that the Location is theirs).
import type { TenantTx } from '../db/index.ts';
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
  assertFieldWritable(await bookingSourceOfLocation(tx, locationId), true);
}
