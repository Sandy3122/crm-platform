// Booking writes that come FROM an external booking system (Unite): the sync entry (PADR-079 decisions 3 and 4,
// PADR-006, PADR-061). Staff routes on such a Location answer 422 `field_owned_by_external_system`; this is the one
// door the adapter uses instead, with three differences from `commands.ts`:
//   * no access check and no overbook right: the system actor applies what the external system says;
//   * no `resource_occupancy` rows: the external system owns that calendar (Unite can hold overlapping
//     appointments for one doctor, which the exclusion constraint would refuse), so `occupancy.ts` stays the one
//     writer of that table and is not used here;
//   * the end time and the attendee status come from the external system, not from the service duration.
//
// The only importer allowed is the Unite sync applier in `src/modules/integration/` (a test scans for any other).
// Events: pass `events` for the normal poll (origin `sync`: business events fire, and a cancellation meets the grace
// hold in the workflow engine); pass nothing during a first load (origin `import`: change entries, no events).
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import { refreshServiceRelationships } from '../relationship/index.ts';
import type { BookingEvents } from './commands.ts';
import { bookingHoldsSchedulingSlot } from './location-source.ts';

export type ExternalAttendeeStatus = 'booked' | 'confirmed' | 'attended' | 'no_show' | 'cancelled';
export type ExternalBookingStatus = 'booked' | 'cancelled';

/**
 * The visit-scoped event an external attendance move publishes as well (M6-14), the same map `commands.ts` uses for
 * the CRM path. Without it the starter automations (came, did not come, seat given up) never start for a Unite
 * booking, which is the first customer's whole setup: `attendance.changed` says a seat moved, not WHICH move it was,
 * and no workflow can trigger on it. `booked` and `confirmed` have none: nothing in the starters follows from the
 * external system repeating what is already arranged.
 */
const ATTENDANCE_EVENT: Partial<
  Record<ExternalAttendeeStatus, 'attendance.attended' | 'attendance.no_show' | 'attendance.seat_cancelled'>
> = {
  attended: 'attendance.attended',
  no_show: 'attendance.no_show',
  cancelled: 'attendance.seat_cancelled',
};

/** The reason stored on a booking the external system cancelled (no reason travels with CVI, PADR-027). */
export const EXTERNAL_CANCEL_REASON = 'cancelled_in_external_system';

/** The state the external system reports for one appointment, in platform terms. */
export interface ExternalBookingState {
  locationId: string;
  serviceId: string;
  resourceId: string;
  startsAt: Date;
  endsAt: Date;
  bookingStatus: ExternalBookingStatus;
  attendeeStatus: ExternalAttendeeStatus;
}

type Deps = { clock: Clock; events?: BookingEvents | undefined };

async function emit(
  tx: TenantTx,
  events: BookingEvents | undefined,
  type:
    | 'booking.created'
    | 'booking.rescheduled'
    | 'booking.cancelled'
    | 'attendance.changed'
    | 'attendance.attended'
    | 'attendance.no_show'
    | 'attendance.seat_cancelled',
  entityType: 'booking' | 'booking_attendee',
  entityId: string,
  version: number,
): Promise<void> {
  if (!events) return;
  await events.bus.emit(tx, {
    type,
    origin: events.origin,
    entityType,
    entityId,
    entityVersion: version,
    correlationId: events.correlationId,
    chainDepth: events.chainDepth ?? 0,
  });
}

/** A new booking for one external appointment with its one attendee and its one resource. */
export async function createExternalBooking(
  tx: TenantTx,
  deps: Deps,
  state: ExternalBookingState,
  contactId: string,
): Promise<{ bookingId: string; attendeeId: string; version: number }> {
  if (!(state.endsAt > state.startsAt))
    throw new ProblemError('bad_request', { errors: [{ field: 'ends_at', code: 'invalid' }] });
  const now = deps.clock.now();
  const cancelled = state.bookingStatus === 'cancelled';
  const booking = await tx.db
    .insertInto('platform.booking')
    .values({
      location_id: state.locationId,
      service_id: state.serviceId,
      starts_at: state.startsAt,
      ends_at: state.endsAt,
      capacity: 1,
      status: state.bookingStatus,
      cancel_reason: cancelled ? EXTERNAL_CANCEL_REASON : null,
      updated_at: now,
    })
    .returning(['id', 'version'])
    .executeTakeFirstOrThrow();
  await tx.db
    .insertInto('platform.booking_resource')
    .values({ booking_id: booking.id, resource_id: state.resourceId })
    .execute();
  const attendee = await tx.db
    .insertInto('platform.booking_attendee')
    .values({
      booking_id: booking.id,
      contact_id: contactId,
      status: state.attendeeStatus,
      attended_at: state.attendeeStatus === 'attended' ? state.startsAt : null,
      updated_at: now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await refreshServiceRelationships(tx, deps.clock, { bookingId: booking.id });
  await emit(tx, deps.events, 'booking.created', 'booking', booking.id, booking.version);
  if (cancelled) await emit(tx, deps.events, 'booking.cancelled', 'booking', booking.id, booking.version);
  return { bookingId: booking.id, attendeeId: attendee.id, version: booking.version };
}

export type ExternalFlag = 'reopened' | 'attendance_reverted';

export interface ExternalUpdateResult {
  changed: boolean;
  version: number;
  /** what the external system did that a person should look at (PADR-027: illegal transitions are accepted, flagged) */
  flags: ExternalFlag[];
}

/**
 * Bring a booking to the state the external system reports. Only differences are written; nothing changed means no
 * new version and no event (the no-op rule). The external system wins on everything it owns.
 */
export async function updateExternalBooking(
  tx: TenantTx,
  deps: Deps,
  bookingId: string,
  want: ExternalBookingState,
): Promise<ExternalUpdateResult> {
  if (!(want.endsAt > want.startsAt))
    throw new ProblemError('bad_request', { errors: [{ field: 'ends_at', code: 'invalid' }] });
  const cur = (
    await sql<{
      id: string;
      service_id: string;
      starts_at: Date;
      ends_at: Date;
      status: ExternalBookingStatus;
      version: number;
      resource_id: string | null;
      attendee_id: string | null;
      attendee_status: ExternalAttendeeStatus | null;
    }>`select b.id, b.service_id, b.starts_at, b.ends_at, b.status, b.version,
              (select r.resource_id from platform.booking_resource r where r.booking_id = b.id limit 1) as resource_id,
              (select a.id from platform.booking_attendee a where a.booking_id = b.id order by a.created_at limit 1) as attendee_id,
              (select a.status from platform.booking_attendee a where a.booking_id = b.id order by a.created_at limit 1) as attendee_status
         from platform.booking b where b.id = ${bookingId} for update`.execute(tx.db)
  ).rows[0];
  if (!cur) throw new ProblemError('not_found');
  // The sync entry changes only bookings that came from an external system, and those have no occupancy rows. A booking
  // that has some belongs to Scheduling: syncing it would move its times without moving its slot.
  if (await bookingHoldsSchedulingSlot(tx, bookingId))
    throw new Error('external_update_on_scheduled_booking'); // an invariant, not a user error
  const now = deps.clock.now();
  const flags: ExternalFlag[] = [];

  const timeChanged =
    new Date(cur.starts_at).getTime() !== want.startsAt.getTime() ||
    new Date(cur.ends_at).getTime() !== want.endsAt.getTime();
  const serviceChanged = cur.service_id !== want.serviceId;
  const statusChanged = cur.status !== want.bookingStatus;
  const resourceChanged = cur.resource_id !== want.resourceId;
  const attendeeChanged = cur.attendee_status !== null && cur.attendee_status !== want.attendeeStatus;

  if (cur.status === 'cancelled' && want.bookingStatus === 'booked') flags.push('reopened');
  if (cur.attendee_status === 'attended' && want.attendeeStatus !== 'attended')
    flags.push('attendance_reverted');

  if (!timeChanged && !serviceChanged && !statusChanged && !resourceChanged && !attendeeChanged)
    return { changed: false, version: cur.version, flags };

  let version = cur.version;
  if (timeChanged || serviceChanged || statusChanged) {
    const cancelled = want.bookingStatus === 'cancelled';
    version = (
      await tx.db
        .updateTable('platform.booking')
        .set({
          starts_at: want.startsAt,
          ends_at: want.endsAt,
          service_id: want.serviceId,
          status: want.bookingStatus,
          cancel_reason: cancelled ? EXTERNAL_CANCEL_REASON : null,
          updated_at: now,
        })
        .set((eb) => ({ version: eb('version', '+', 1) }))
        .where('id', '=', bookingId)
        .returning('version')
        .executeTakeFirstOrThrow()
    ).version;
  }
  if (resourceChanged) {
    await tx.db
      .updateTable('platform.booking_resource')
      .set({ resource_id: want.resourceId })
      .where('booking_id', '=', bookingId)
      .execute();
  }
  if (attendeeChanged && cur.attendee_id) {
    await tx.db
      .updateTable('platform.booking_attendee')
      .set({
        status: want.attendeeStatus,
        attended_at: want.attendeeStatus === 'attended' ? want.startsAt : null,
        // M6-04a: the external system sends no cancellation reason, so a status it sets never carries one. A seat
        // it reinstates drops any code recorded on the cancelled seat (readers count a code on a cancelled seat only;
        // the table check for that comes later in a contract migration); a seat it cancels had none, so null is no change.
        cancel_reason_code: null,
        updated_at: now,
      })
      .where('id', '=', cur.attendee_id)
      .execute();
  }
  await refreshServiceRelationships(tx, deps.clock, { bookingId });

  if (statusChanged && want.bookingStatus === 'cancelled')
    await emit(tx, deps.events, 'booking.cancelled', 'booking', bookingId, version);
  else if (timeChanged) await emit(tx, deps.events, 'booking.rescheduled', 'booking', bookingId, version);
  if (attendeeChanged && cur.attendee_id && want.attendeeStatus !== 'cancelled')
    await emit(tx, deps.events, 'attendance.changed', 'booking_attendee', cur.attendee_id, 1);
  // and the same move said as an event ABOUT THE VISIT, on the record a workflow's actions understand.
  // A seat cancelled on a booking the external system also cancelled is NOT a seat given up: the whole visit is
  // gone, `booking.cancelled` above already said so, and the CRM path does the same (cancelling a booking emits
  // `booking.cancelled` alone; only taking one person out of a live booking emits `attendance.seat_cancelled`).
  const said = attendeeChanged && cur.attendee_id ? ATTENDANCE_EVENT[want.attendeeStatus] : undefined;
  if (said && !(said === 'attendance.seat_cancelled' && want.bookingStatus === 'cancelled'))
    await emit(tx, deps.events, said, 'booking', bookingId, version);
  return { changed: true, version, flags };
}
