// The only place that writes platform.resource_occupancy (A8, PADR-061). The exclusion constraint on that table is the
// guard that cannot be skipped, but concurrent inserters race into it and deadlock each other (40P01); the database
// resolves one victim per deadlock_timeout, so 20 contenders can chain past the statement timeout and ALL fail. The
// fix is to take the row locks of the resources in one fixed order first. That used to be a convention every writer
// had to remember. Now the writes that can hit the constraint (`occupy`, `moveOccupancy`) demand the value that only
// `lockResources` returns, for this transaction and for the very resources being written: a writer that skips the
// lock does not compile, and a forged or wrong lock throws. `test/proofs/a8-double-booking.test.ts` also scans the
// source so no other file writes the table.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';

const isExclusionViolation = (e: unknown) => (e as { code?: string })?.code === '23P01';

export function rangeSql(from: Date, to: Date) {
  return sql`tstzrange(${from}, ${to}, '[)')`;
}

declare const lockedBrand: unique symbol;
/** Proof that these resources' rows are locked, in id order, by this transaction. Only `lockResources` makes one. */
export interface LockedResources {
  readonly [lockedBrand]: true;
  readonly ids: readonly string[];
}
const lockOwner = new WeakMap<LockedResources, TenantTx>();

/**
 * Lock the resources' rows in one fixed order (by id, never a booking row after a resource row). Two requests for the
 * same resource queue here instead of racing into the constraint. `fixedLocationId`: a person (no fixed Location) can
 * be booked anywhere, a thing fixed to a Location only there; resources outside it are left out of `ids`.
 */
export async function lockResources(
  tx: TenantTx,
  resourceIds: string[],
  fixedLocationId?: string,
): Promise<LockedResources> {
  const r = await sql<{ id: string }>`
    select id from platform.bookable_resource
    where id = any(${resourceIds}::uuid[])
      and (${fixedLocationId ?? null}::uuid is null or location_id is null or location_id = ${fixedLocationId ?? null}::uuid)
    order by id
    for update`.execute(tx.db);
  const locked = { ids: r.rows.map((x) => x.id) } as unknown as LockedResources;
  lockOwner.set(locked, tx);
  return locked;
}

function assertLocked(tx: TenantTx, locked: LockedResources, resourceIds: string[]): void {
  if (lockOwner.get(locked) !== tx || resourceIds.some((id) => !locked.ids.includes(id)))
    throw new Error('resource_occupancy written without the resource lock (call lockResources first)');
}

/** Reservations whose hold has passed stop counting at once, even if the expiry work item has not run yet. */
export async function dropLapsedHolds(tx: TenantTx, clock: Clock, resourceIds: string[]): Promise<void> {
  if (resourceIds.length === 0) return;
  const now = clock.now();
  await sql`
    with lapsed as (
      update platform.slot_reservation set state = 'expired'
      where state = 'active' and expires_at <= ${now} and resource_id = any(${resourceIds}::uuid[])
      returning id)
    update platform.resource_occupancy set active = false
    where reservation_id in (select id from lapsed)`.execute(tx.db);
}

export async function hasConflict(tx: TenantTx, resourceId: string, from: Date, to: Date): Promise<boolean> {
  const r = await sql<{ n: number }>`
    select count(*)::int as n from platform.resource_occupancy
    where resource_id = ${resourceId} and active and not overbooked and occupied && ${rangeSql(from, to)}`.execute(
    tx.db,
  );
  return (r.rows[0]?.n ?? 0) > 0;
}

/** Take the slot for a booking link or a reservation. Needs the lock; a clash is 409 `slot_conflict`. */
export async function occupy(
  tx: TenantTx,
  locked: LockedResources,
  row: {
    resourceId: string;
    bookingResourceId?: string;
    reservationId?: string;
    from: Date;
    to: Date;
    overbookReason?: string;
  },
): Promise<void> {
  assertLocked(tx, locked, [row.resourceId]);
  try {
    await sql`
      insert into platform.resource_occupancy
        (resource_id, kind, booking_resource_id, reservation_id, occupied, overbooked, overbook_reason)
      values (${row.resourceId}, ${row.bookingResourceId ? 'booking' : 'reservation'},
              ${row.bookingResourceId ?? null}, ${row.reservationId ?? null},
              ${rangeSql(row.from, row.to)}, ${row.overbookReason !== undefined}, ${row.overbookReason ?? null})`.execute(
      tx.db,
    );
  } catch (e) {
    if (isExclusionViolation(e)) throw new ProblemError('slot_conflict');
    throw e;
  }
}

/** The slot of a visit as an export holds it (M12-06a); `occupied` is the range as the database writes it. */
export interface ExportedSlot {
  id: string;
  resource_id: string;
  booking_resource_id: string;
  occupied: string;
  active: boolean;
  overbooked: boolean;
  overbook_reason: string | null;
  created_at: string;
}
/** the overbook reason of a restored visit whose time was given to another one meanwhile: a code, never a text of the clinic */
export const RESTORED_SLOT_TAKEN = 'restored_slot_taken';

/**
 * Restore and move only (M12-06a): writes the slots of visits a load brings back. A link that has a slot keeps it. A slot whose
 * time was taken meanwhile is written as overbooked with the reason above, as staff overbooking does: the visit is never
 * dropped and the database's guard is never passed by. The load lists it for a person. Needs the lock.
 */
export async function restoreSlots(
  tx: TenantTx,
  locked: LockedResources,
  slots: readonly ExportedSlot[],
): Promise<void> {
  if (slots.length === 0) return;
  assertLocked(
    tx,
    locked,
    slots.map((s) => s.resource_id),
  );
  const write = (taken: boolean) => sql`
    insert into platform.resource_occupancy
      (id, resource_id, kind, booking_resource_id, occupied, active, overbooked, overbook_reason, created_at)
    select r.id, r.resource_id, 'booking', r.booking_resource_id, r.occupied, r.active,
           ${taken ? sql`true` : sql`r.overbooked`}, ${taken ? sql`${RESTORED_SLOT_TAKEN}` : sql`r.overbook_reason`}, r.created_at
      from jsonb_populate_recordset(null::platform.resource_occupancy, ${JSON.stringify(slots)}::jsonb) as r
     where not exists (select 1 from platform.resource_occupancy h where h.booking_resource_id = r.booking_resource_id)
     order by r.id
    on conflict do nothing`;
  await write(false).execute(tx.db);
  // what is still without a slot met another visit at that time
  await write(true).execute(tx.db);
}

/** Move a booking's slots to a new time (keeps the overbooked flag it was made with). Needs the lock. */
export async function moveOccupancy(
  tx: TenantTx,
  locked: LockedResources,
  links: { id: string; resource_id: string }[],
  from: Date,
  to: Date,
): Promise<void> {
  assertLocked(
    tx,
    locked,
    links.map((l) => l.resource_id),
  );
  try {
    await sql`
      update platform.resource_occupancy set occupied = ${rangeSql(from, to)}
      where booking_resource_id = any(${links.map((l) => l.id)}::uuid[])`.execute(tx.db);
  } catch (e) {
    if (isExclusionViolation(e)) throw new ProblemError('slot_conflict');
    throw e;
  }
}

/** Free every slot of a booking. Only ever shrinks what is occupied, so it cannot clash and needs no lock. */
export async function freeBooking(tx: TenantTx, bookingId: string): Promise<void> {
  await sql`
    update platform.resource_occupancy set active = false
    where booking_resource_id in (select id from platform.booking_resource where booking_id = ${bookingId})`.execute(
    tx.db,
  );
}

/**
 * Contact erasure (M2 audit F2): the overbook reason of these bookings' slots is replaced by `marker`. Only the text
 * changes: the `overbooked` flag, the range and the active state stay, so nothing can clash. The caller holds the
 * booking lock of every booking named (Booking before its rows, the order every booking command uses).
 * Returns how many rows changed.
 */
export async function scrubOccupancyReasons(
  tx: TenantTx,
  bookingIds: string[],
  marker: string,
): Promise<number> {
  if (bookingIds.length === 0) return 0;
  const r = await sql`
    update platform.resource_occupancy set overbook_reason = ${marker}
    where overbook_reason is not null and overbook_reason <> ${marker}
      and booking_resource_id in (select id from platform.booking_resource where booking_id = any(${bookingIds}::uuid[]))`.execute(
    tx.db,
  );
  return Number(r.numAffectedRows ?? 0);
}

/** Free the slot of a reservation (released or expired). Only shrinks what is occupied: no lock needed. */
export async function freeReservation(tx: TenantTx, reservationId: string): Promise<void> {
  await sql`update platform.resource_occupancy set active = false where reservation_id = ${reservationId}`.execute(
    tx.db,
  );
}
