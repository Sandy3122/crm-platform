// Scheduling's booking commands (PADR-061, 027, 05e §11.1). Each runs inside the caller's tenant transaction.
// - Every Booking Resource link and every reservation writes ONE row to platform.resource_occupancy with its
//   occupied range (buffers included); the exclusion constraint there is the only thing that decides "free".
//   A loser of a race gets 409 slot_conflict (SQLSTATE 23P01), never a half-written booking.
// - Group capacity is checked under a row lock on the Booking.
// - Overbooking is explicit: it needs `scheduling.overbook` (the one enforcement point) and a reason.
// - Attendance actions change only fields Scheduling owns; on a Location whose booking system is external they
//   answer 422 field_owned_by_external_system.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Origin } from '../db/schema.ts';
import type { EventBus } from '../events/index.ts';
import { ProblemError } from '../http/problems.ts';
import type { Access } from '../policy/index.ts';
import { refreshServiceRelationships } from '../relationship/index.ts';
import type { WorkRegistry } from '../work/index.ts';
import { enqueueReservationExpiry } from './expiry.ts';
import {
  dropLapsedHolds,
  freeBooking,
  freeReservation,
  hasConflict,
  lockResources,
  moveOccupancy,
  occupy,
} from './occupancy.ts';
import { assertFieldWritable, type BookingSource } from './source.ts';

export const RESERVATION_HOLD_MS = 10 * 60_000; // PADR-061 default; the work item is due when it ends
const MINUTE = 60_000;

/**
 * Where a booking command reports what it changed (PADR-051 triggers). Optional so callers that do not feed
 * automations stay as they are. `origin` says who made the change; sync origin cancellations are held by workflows.
 */
export interface BookingEvents {
  bus: EventBus;
  origin: Origin;
  correlationId: string;
  /** set only by automation actions: the chain depth of the run that made the change */
  chainDepth?: number;
}

async function emitBooking(
  tx: TenantTx,
  events: BookingEvents | undefined,
  type: 'booking.created' | 'booking.rescheduled' | 'booking.cancelled' | 'booking.rebooked',
  bookingId: string,
  version: number,
): Promise<void> {
  if (!events) return;
  await events.bus.emit(tx, {
    type,
    origin: events.origin,
    entityType: 'booking',
    entityId: bookingId,
    entityVersion: version,
    correlationId: events.correlationId,
    chainDepth: events.chainDepth ?? 0,
  });
}

export interface ServiceTimes {
  durationMinutes: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  groupCapacity: number;
}

async function loadService(tx: TenantTx, serviceId: string): Promise<ServiceTimes> {
  const s = await tx.db
    .selectFrom('platform.booking_service')
    .select(['duration_minutes', 'buffer_before_min', 'buffer_after_min', 'group_capacity'])
    .where('id', '=', serviceId)
    .executeTakeFirst();
  if (!s) throw new ProblemError('not_found');
  return {
    durationMinutes: s.duration_minutes,
    bufferBeforeMin: s.buffer_before_min,
    bufferAfterMin: s.buffer_after_min,
    groupCapacity: s.group_capacity,
  };
}

const occupiedFor = (s: ServiceTimes, startsAt: Date, endsAt: Date) => ({
  from: new Date(startsAt.getTime() - s.bufferBeforeMin * MINUTE),
  to: new Date(endsAt.getTime() + s.bufferAfterMin * MINUTE),
});

export interface OverbookRequest {
  reason: string;
}

async function requireOverbook(access: Access, locationId: string, o: OverbookRequest): Promise<void> {
  if (o.reason.trim().length === 0)
    throw new ProblemError('bad_request', {
      errors: [{ field: 'overbook.reason', code: 'required' }],
    });
  await access.require('scheduling.overbook', locationId);
}

export interface CreateBookingInput {
  locationId: string;
  serviceId: string;
  startsAt: Date;
  resourceIds: string[];
  contactIds?: string[];
  /** book past the normal limit: needs `scheduling.overbook` and a reason */
  overbook?: OverbookRequest;
}

export async function createBooking(
  tx: TenantTx,
  deps: { clock: Clock; access: Access; events: BookingEvents },
  input: CreateBookingInput,
): Promise<{ id: string }> {
  if (input.resourceIds.length === 0 || new Set(input.resourceIds).size !== input.resourceIds.length)
    throw new ProblemError('bad_request', {
      errors: [{ field: 'resource_ids', code: 'invalid' }],
    });
  const contactIds = input.contactIds ?? [];
  if (new Set(contactIds).size !== contactIds.length)
    throw new ProblemError('bad_request', {
      errors: [{ field: 'contact_ids', code: 'duplicate' }],
    });
  const overbooked = input.overbook !== undefined;
  if (input.overbook) await requireOverbook(deps.access, input.locationId, input.overbook);

  const service = await loadService(tx, input.serviceId);
  const endsAt = new Date(input.startsAt.getTime() + service.durationMinutes * MINUTE);
  if (!overbooked && contactIds.length > service.groupCapacity) throw new ProblemError('capacity_full');

  const location = await tx.db
    .selectFrom('platform.location')
    .select('id')
    .where('id', '=', input.locationId)
    .executeTakeFirst();
  // a person (no fixed Location) can be booked anywhere; a thing fixed to a Location only there
  const owned = await lockResources(tx, input.resourceIds, input.locationId);
  if (!location || owned.ids.length !== input.resourceIds.length) throw new ProblemError('not_found');

  await dropLapsedHolds(tx, deps.clock, input.resourceIds);
  const booking = await tx.db
    .insertInto('platform.booking')
    .values({
      location_id: input.locationId,
      service_id: input.serviceId,
      starts_at: input.startsAt,
      ends_at: endsAt,
      capacity: service.groupCapacity,
      updated_at: deps.clock.now(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const { from, to } = occupiedFor(service, input.startsAt, endsAt);
  for (const resourceId of input.resourceIds) {
    const link = await tx.db
      .insertInto('platform.booking_resource')
      .values({ booking_id: booking.id, resource_id: resourceId })
      .returning('id')
      .executeTakeFirstOrThrow();
    // the flag is set only where the slot is really taken: overbooking a free slot is an ordinary booking
    const conflict = overbooked && (await hasConflict(tx, resourceId, from, to));
    await occupy(tx, owned, {
      resourceId,
      bookingResourceId: link.id,
      from,
      to,
      ...(conflict && input.overbook ? { overbookReason: input.overbook.reason } : {}),
    });
  }
  for (const [i, contactId] of contactIds.entries()) {
    const beyond = input.overbook !== undefined && i >= service.groupCapacity;
    await tx.db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: booking.id,
        contact_id: contactId,
        overbooked: beyond,
        overbook_reason: beyond ? (input.overbook?.reason ?? null) : null,
        updated_at: deps.clock.now(),
      })
      .execute();
  }
  // who treats whom (PADR-033): derived from the bookings, in the same transaction
  await refreshServiceRelationships(tx, deps.clock, { bookingId: booking.id });
  await emitBooking(tx, deps.events, 'booking.created', booking.id, 1);
  return { id: booking.id };
}

type LockedBooking = Awaited<ReturnType<typeof lockBooking>>;
async function lockBooking(tx: TenantTx, bookingId: string) {
  // The row lock serialises capacity checks and state changes on one Booking.
  const r = await sql<{
    id: string;
    location_id: string;
    service_id: string;
    starts_at: Date;
    status: 'booked' | 'cancelled';
    capacity: number;
  }>`select id, location_id, service_id, starts_at, status, capacity
     from platform.booking where id = ${bookingId} for update`.execute(tx.db);
  const b = r.rows[0];
  if (!b) throw new ProblemError('not_found');
  return b;
}

export async function addAttendee(
  tx: TenantTx,
  deps: { clock: Clock; access: Access },
  input: { bookingId: string; contactId: string; overbook?: OverbookRequest },
): Promise<{ id: string }> {
  const b = await lockBooking(tx, input.bookingId);
  if (b.status === 'cancelled') throw new ProblemError('booking_cancelled');
  if (input.overbook) await requireOverbook(deps.access, b.location_id, input.overbook);
  const taken = await sql<{ n: number }>`
    select count(*)::int as n from platform.booking_attendee
    where booking_id = ${b.id} and status <> 'cancelled' and not overbooked`.execute(tx.db);
  if (!input.overbook && (taken.rows[0]?.n ?? 0) >= b.capacity) throw new ProblemError('capacity_full');
  const full = (taken.rows[0]?.n ?? 0) >= b.capacity;
  const beyond = input.overbook !== undefined && full; // overbooking a session with room is an ordinary join
  // someone taken out earlier and added back: the old row comes back (the table keeps one row per person and booking)
  const back = await tx.db
    .updateTable('platform.booking_attendee')
    .set({
      status: 'booked',
      attended_at: null,
      // a reason belongs to a cancelled seat (readers count it only there): the seat coming back drops it, and the
      // link to the seat that replaced it (M9-04) goes with it
      cancel_reason_code: null,
      rebooked_attendee_id: null,
      overbooked: beyond,
      overbook_reason: beyond ? (input.overbook?.reason ?? null) : null,
      updated_at: deps.clock.now(),
    })
    .where('booking_id', '=', b.id)
    .where('contact_id', '=', input.contactId)
    .where('status', '=', 'cancelled')
    .returning('id')
    .executeTakeFirst();
  if (back) {
    await refreshServiceRelationships(tx, deps.clock, { bookingId: b.id });
    return back;
  }
  try {
    const added = await tx.db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: b.id,
        contact_id: input.contactId,
        overbooked: beyond,
        overbook_reason: beyond ? (input.overbook?.reason ?? null) : null,
        updated_at: deps.clock.now(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await refreshServiceRelationships(tx, deps.clock, { bookingId: b.id });
    return added;
  } catch (e) {
    if ((e as { code?: string })?.code === '23505')
      throw new ProblemError('bad_request', { errors: [{ field: 'contact_id', code: 'duplicate' }] });
    throw e;
  }
}

export async function rescheduleBooking(
  tx: TenantTx,
  deps: { clock: Clock; events: BookingEvents },
  input: { bookingId: string; startsAt: Date },
): Promise<void> {
  const b = await lockBooking(tx, input.bookingId);
  if (b.status === 'cancelled') throw new ProblemError('booking_cancelled');
  // A booking that came from an external system has no occupancy rows: moving it here would put it on a slot the
  // double-booking constraint never sees (a Location unbound since, or a route that forgot the 422). It stays in
  // that system's hands; cancel it and book again in Scheduling.
  const external = await tx.db
    .selectFrom('platform.booking_external_link')
    .select('id')
    .where('booking_id', '=', b.id)
    .executeTakeFirst();
  if (external)
    throw new ProblemError('bad_request', {
      errors: [{ field: 'booking', code: 'external_booking_cannot_move' }],
    });
  // a move to the same time changes nothing: no new version, no event (PADR-051 no-op rule)
  if (new Date(b.starts_at).getTime() === input.startsAt.getTime()) return;
  const service = await loadService(tx, b.service_id);
  const endsAt = new Date(input.startsAt.getTime() + service.durationMinutes * MINUTE);
  const links = await tx.db
    .selectFrom('platform.booking_resource')
    .select(['id', 'resource_id'])
    .where('booking_id', '=', b.id)
    .execute();
  // An overbooked booking cannot be moved: the double-booking constraint ignores overbooked rows, so a move would
  // land on a taken slot without the right or a reason, or keep the flag on a free slot where the next ordinary
  // booking would then double-book it. Cancel it and book again (overbooking again needs the permission and a reason).
  const flagged = await sql<{ n: number }>`
    select count(*)::int as n from platform.resource_occupancy
    where booking_resource_id = any(${links.map((l) => l.id)}::uuid[]) and overbooked and active`.execute(
    tx.db,
  );
  if ((flagged.rows[0]?.n ?? 0) > 0)
    throw new ProblemError('bad_request', { errors: [{ field: 'booking', code: 'overbooked_cannot_move' }] });
  const locked = await lockResources(
    tx,
    links.map((l) => l.resource_id),
  );
  await dropLapsedHolds(
    tx,
    deps.clock,
    links.map((l) => l.resource_id),
  );
  const { from, to } = occupiedFor(service, input.startsAt, endsAt);
  await moveOccupancy(tx, locked, links, from, to);
  await tx.db
    .updateTable('platform.booking')
    .set({
      starts_at: input.startsAt,
      ends_at: endsAt,
      updated_at: deps.clock.now(),
    })
    .set((eb) => ({ version: eb('version', '+', 1) }))
    .where('id', '=', b.id)
    .returning('version')
    .executeTakeFirstOrThrow()
    .then((r) => emitBooking(tx, deps.events, 'booking.rescheduled', b.id, r.version));
  // the booking's end moved: so does the end of a relationship that rests on it
  await refreshServiceRelationships(tx, deps.clock, { bookingId: b.id });
}

export async function cancelBooking(
  tx: TenantTx,
  deps: { clock: Clock; events: BookingEvents },
  input: { bookingId: string; reason: string; reasonCode?: StaffCancelReasonCode },
): Promise<void> {
  if (input.reason.trim().length === 0)
    throw new ProblemError('bad_request', {
      errors: [{ field: 'reason', code: 'required' }],
    });
  const reasonCode = staffReasonCode(input.reasonCode);
  const b = await lockBooking(tx, input.bookingId);
  if (b.status === 'cancelled') return; // cancelling twice is not an error: the slot is already free
  await tx.db
    .updateTable('platform.booking')
    .set({
      status: 'cancelled',
      cancel_reason: input.reason,
      updated_at: deps.clock.now(),
    })
    .set((eb) => ({ version: eb('version', '+', 1) }))
    .where('id', '=', b.id)
    .returning('version')
    .executeTakeFirstOrThrow()
    .then((r) => emitBooking(tx, deps.events, 'booking.cancelled', b.id, r.version));
  await freeBooking(tx, b.id);
  await tx.db
    .updateTable('platform.booking_attendee')
    // the code goes to the seats THIS cancel cancels; a seat cancelled earlier keeps its own (M6-04a)
    .set({ status: 'cancelled', cancel_reason_code: reasonCode, updated_at: deps.clock.now() })
    .where('booking_id', '=', b.id)
    // an attendee who already attended (or did not come) keeps that: the visit happened, and the table's check ties
    // `attended` to its time. Only attendees still waiting are cancelled.
    .where('status', 'in', ['booked', 'confirmed'])
    .execute();
  // a cancelled booking with no other history ends the relationship; an attended visit stays
  await refreshServiceRelationships(tx, deps.clock, { bookingId: b.id });
}

/**
 * A booking that was moved in an external system arrives as a cancel plus a new booking. Linking them marks the
 * cancel as "rebooked", so an "attendee cancelled" workflow that was held by the grace hold exits (PADR-046, 051).
 */
export async function linkRebooking(
  tx: TenantTx,
  deps: { clock: Clock; events: BookingEvents },
  input: { cancelledBookingId: string; newBookingId: string },
): Promise<void> {
  if (input.cancelledBookingId === input.newBookingId)
    throw new ProblemError('bad_request', { errors: [{ field: 'new_booking_id', code: 'invalid' }] });
  // both Bookings are locked in id order (two links of the same pair the other way round cannot deadlock); each must
  // exist in this tenant (else 404), then the checks run in the order they always did
  const [first, second] = [input.cancelledBookingId, input.newBookingId].sort();
  const locked = new Map<string, LockedBooking>();
  for (const id of [first, second] as string[]) locked.set(id, await lockBooking(tx, id));
  const old = locked.get(input.cancelledBookingId) as LockedBooking;
  if (old.status !== 'cancelled')
    throw new ProblemError('bad_request', { errors: [{ field: 'booking', code: 'not_cancelled' }] });
  const next = locked.get(input.newBookingId) as LockedBooking;
  if (next.status !== 'booked')
    throw new ProblemError('bad_request', { errors: [{ field: 'new_booking_id', code: 'not_booked' }] });
  await tx.db
    .updateTable('platform.booking')
    .set({ rebooked_booking_id: input.newBookingId, cancel_reason: REBOOKED, updated_at: deps.clock.now() })
    .set((eb) => ({ version: eb('version', '+', 1) }))
    .where('id', '=', old.id)
    .returning('version')
    .executeTakeFirstOrThrow()
    // reporting marks the old and the new period dirty (PADR-018 late link)
    .then((r) => emitBooking(tx, deps.events, 'booking.rebooked', old.id, r.version));
  // M6-04a: `rebooked` on the attendees who MOVED, i.e. whose Contact is in the new booking too. A person who gave
  // up their seat and is not in the new visit keeps their own reason (05b:272: never invented).
  await tx.db
    .updateTable('platform.booking_attendee')
    .set({ cancel_reason_code: REBOOKED, updated_at: deps.clock.now() })
    .where('booking_id', '=', old.id)
    .where('status', '=', 'cancelled')
    .where('contact_id', 'in', (eb) =>
      eb
        .selectFrom('platform.booking_attendee as moved')
        .select('moved.contact_id')
        .where('moved.booking_id', '=', input.newBookingId)
        .where('moved.status', '<>', 'cancelled'),
    )
    .execute();
}

export const REBOOKED = 'rebooked';

/**
 * M9-04 (A4 gap (i)): one person gave up their seat in a group session that goes on, and took a seat elsewhere. The
 * link is stored on the seat they left and stamps `rebooked` on that seat only; the other seats and the new seat are
 * not changed. The new seat is looked up in this tenant only: unknown (or another tenant's) answers 404, the same
 * for both, and so does a seat at a Location the caller may not see (`canSee`). Returns false when the seat already
 * names this new seat (nothing changed, nothing to audit). The caller has already checked the rights for the leaving
 * seat's booking and that its Location is Scheduling-owned.
 */
export async function linkAttendeeRebooking(
  tx: TenantTx,
  deps: { clock: Clock; canSee: (locationId: string) => Promise<boolean> },
  input: { bookingId: string; attendeeId: string; newAttendeeId: string },
): Promise<boolean> {
  const b = await lockBooking(tx, input.bookingId);
  const seat = await tx.db
    .selectFrom('platform.booking_attendee')
    .select(['id', 'contact_id', 'status', 'cancel_reason_code', 'rebooked_attendee_id'])
    .where('id', '=', input.attendeeId)
    .where('booking_id', '=', b.id)
    .forUpdate()
    .executeTakeFirst();
  if (!seat) throw new ProblemError('not_found');
  if (seat.status !== 'cancelled')
    throw new ProblemError('bad_request', { errors: [{ field: 'attendee', code: 'not_cancelled' }] });
  if (input.newAttendeeId === seat.id)
    throw new ProblemError('bad_request', { errors: [{ field: 'rebooked_attendee_id', code: 'invalid' }] });
  const next = await tx.db
    .selectFrom('platform.booking_attendee as a')
    .innerJoin('platform.booking as nb', 'nb.id', 'a.booking_id')
    .select(['a.id', 'a.contact_id', 'a.status', 'nb.location_id'])
    .where('a.id', '=', input.newAttendeeId)
    .executeTakeFirst();
  if (!next || !(await deps.canSee(next.location_id))) throw new ProblemError('not_found');
  // the new seat must be the same person's (naming someone else's seat would silence a message they are owed) and
  // must still be live (a cancelled or missed seat replaces nothing)
  if (next.contact_id !== seat.contact_id)
    throw new ProblemError('bad_request', {
      errors: [{ field: 'rebooked_attendee_id', code: 'other_person' }],
    });
  if (next.status === 'cancelled' || next.status === 'no_show')
    throw new ProblemError('bad_request', {
      errors: [{ field: 'rebooked_attendee_id', code: 'not_booked' }],
    });
  // nothing to do only when BOTH already hold: a link left behind by an older build (which cleared the code but not the
  // link when the person came back) must not stop the code being stamped again
  if (seat.rebooked_attendee_id === next.id && seat.cancel_reason_code === REBOOKED) return false;
  await tx.db
    .updateTable('platform.booking_attendee')
    .set({ rebooked_attendee_id: next.id, cancel_reason_code: REBOOKED, updated_at: deps.clock.now() })
    .where('id', '=', seat.id)
    .execute();
  return true;
}

/** the cancellation reasons a caller may record (05b:266); `rebooked` is set only by the platform (linkRebooking) */
export const STAFF_CANCEL_REASON_CODES = ['patient', 'clinic'] as const;
export type StaffCancelReasonCode = (typeof STAFF_CANCEL_REASON_CODES)[number];

/**
 * M9-05 (A4 gap (i), part 2): staff add who cancelled a seat after the fact, typically one Unite cancelled (Unite sends
 * no reason). Only a cancelled seat, and only while its code is still null: a reason already there (`patient`,
 * `clinic`, or the platform's `rebooked`) is never replaced (400). The seat is looked up under this booking only
 * (404 otherwise). The caller has already checked the rights for the booking's Location; the reason is the clinic's
 * own note, so the Location may be bound to an external system.
 */
export async function setAttendeeCancelReason(
  tx: TenantTx,
  deps: { clock: Clock },
  input: { bookingId: string; attendeeId: string; code: StaffCancelReasonCode },
): Promise<void> {
  const code = staffReasonCode(input.code);
  if (code === null)
    throw new ProblemError('bad_request', { errors: [{ field: 'cancel_reason_code', code: 'invalid' }] });
  const b = await lockBooking(tx, input.bookingId);
  const seat = await tx.db
    .selectFrom('platform.booking_attendee')
    .select(['id', 'status', 'cancel_reason_code'])
    .where('id', '=', input.attendeeId)
    .where('booking_id', '=', b.id)
    .forUpdate()
    .executeTakeFirst();
  if (!seat) throw new ProblemError('not_found');
  if (seat.status !== 'cancelled')
    throw new ProblemError('bad_request', { errors: [{ field: 'attendee', code: 'not_cancelled' }] });
  if (seat.cancel_reason_code !== null)
    throw new ProblemError('bad_request', { errors: [{ field: 'cancel_reason_code', code: 'already_set' }] });
  await tx.db
    .updateTable('platform.booking_attendee')
    .set({ cancel_reason_code: code, updated_at: deps.clock.now() })
    .where('id', '=', seat.id)
    .execute();
}

/** undefined -> null ("not recorded"); anything outside the staff list -> 400, before anything is written */
function staffReasonCode(code: unknown): StaffCancelReasonCode | null {
  if (code === undefined || code === null) return null;
  if ((STAFF_CANCEL_REASON_CODES as readonly unknown[]).includes(code)) return code as StaffCancelReasonCode;
  throw new ProblemError('bad_request', { errors: [{ field: 'reason_code', code: 'invalid' }] });
}

export type AttendanceAction = 'confirm' | 'attended' | 'no_show' | 'cancel';

/**
 * The visit-scoped event each attendance move publishes as well (M6-14). `confirm` has none: a confirmation is the
 * patient agreeing to what is already arranged, and nothing in the starter automations follows from it.
 */
const ATTENDANCE_EVENT: Partial<Record<AttendanceAction, string>> = {
  attended: 'attendance.attended',
  no_show: 'attendance.no_show',
  cancel: 'attendance.seat_cancelled',
};
const NEXT: Record<
  AttendanceAction,
  { to: 'confirmed' | 'attended' | 'no_show' | 'cancelled'; from: string[] }
> = {
  confirm: { to: 'confirmed', from: ['booked'] },
  attended: { to: 'attended', from: ['booked', 'confirmed'] },
  no_show: { to: 'no_show', from: ['booked', 'confirmed'] },
  // takes one person out of a group booking; the seat is free again (the capacity count skips cancelled rows)
  cancel: { to: 'cancelled', from: ['booked', 'confirmed'] },
};

/**
 * Moves one attendee. On a Scheduling-owned Location the "attended" step also moves the funnel (the
 * `attended_at` marker; the funnel read view is built by the reporting milestone). On an external Location the
 * fields belong to that system: 422 field_owned_by_external_system.
 */
export async function recordAttendance(
  tx: TenantTx,
  deps: { clock: Clock; sourceOf: (locationId: string) => BookingSource; events: BookingEvents },
  input: {
    bookingId: string;
    attendeeId: string;
    action: AttendanceAction;
    /** only with `cancel`: who cancelled this seat (M6-04a) */
    reasonCode?: StaffCancelReasonCode;
  },
): Promise<void> {
  const reasonCode = staffReasonCode(input.reasonCode);
  if (reasonCode !== null && input.action !== 'cancel')
    throw new ProblemError('bad_request', { errors: [{ field: 'reason_code', code: 'invalid' }] });
  const b = await lockBooking(tx, input.bookingId);
  // the system of record is the booking's own Location, never an answer the caller supplies
  assertFieldWritable(deps.sourceOf(b.location_id), true);
  if (b.status === 'cancelled') throw new ProblemError('booking_cancelled');
  const rule = NEXT[input.action];
  const now = deps.clock.now();
  const r = await tx.db
    .updateTable('platform.booking_attendee')
    .set({
      status: rule.to,
      attended_at: rule.to === 'attended' ? now : null,
      cancel_reason_code: rule.to === 'cancelled' ? reasonCode : null,
      updated_at: now,
    })
    .where('id', '=', input.attendeeId)
    .where('booking_id', '=', b.id)
    .where('status', 'in', rule.from as ('booked' | 'confirmed')[])
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) === 0) {
    const exists = await tx.db
      .selectFrom('platform.booking_attendee')
      .select('id')
      .where('id', '=', input.attendeeId)
      .where('booking_id', '=', b.id)
      .executeTakeFirst();
    if (!exists) throw new ProblemError('not_found');
    throw new ProblemError('bad_request', {
      errors: [{ field: 'action', code: 'not_allowed_now' }],
    });
  }
  if (input.action === 'cancel') {
    // a booking with nobody left would keep the slot for no one: the caller cancels the booking instead
    // (the throw rolls this change back with the transaction)
    const left = await tx.db
      .selectFrom('platform.booking_attendee')
      .select('id')
      .where('booking_id', '=', b.id)
      .where('status', '<>', 'cancelled')
      .limit(1)
      .executeTakeFirst();
    if (!left)
      throw new ProblemError('bad_request', { errors: [{ field: 'attendee', code: 'last_attendee' }] });
  }
  // attended starts the N months, no-show takes the attendee out of the relationship's history
  await refreshServiceRelationships(tx, deps.clock, { bookingId: b.id });
  // the attendee has no version of its own; the event is a signal, reporting re-reads the state
  if (deps.events)
    await deps.events.bus.emit(tx, {
      type: 'attendance.changed',
      origin: deps.events.origin,
      entityType: 'booking_attendee',
      entityId: input.attendeeId,
      entityVersion: 1,
      correlationId: deps.events.correlationId,
      chainDepth: deps.events.chainDepth ?? 0,
    });
  // M6-14: the same move again, said as an event ABOUT THE VISIT. `attendance.changed` is for a consumer that wants
  // every move of every seat; these say WHICH move it was, on the record a workflow's actions understand (a visit has
  // a Location, a start time and attendees to message; a seat has none of that by itself). That is what lets the
  // starter automations exist at all: "the patient did not come", "the patient came", "a seat was given up".
  const said = ATTENDANCE_EVENT[input.action];
  if (deps.events && said) {
    const v = await tx.db
      .selectFrom('platform.booking')
      .select('version')
      .where('id', '=', b.id)
      .executeTakeFirstOrThrow();
    await deps.events.bus.emit(tx, {
      type: said,
      origin: deps.events.origin,
      entityType: 'booking',
      entityId: b.id,
      entityVersion: v.version,
      correlationId: deps.events.correlationId,
      chainDepth: deps.events.chainDepth ?? 0,
    });
  }
}

/** A short hold: counted by the same constraint as a booking, freed by release or by the expiry work item. */
export async function createReservation(
  tx: TenantTx,
  deps: { clock: Clock; registry: WorkRegistry; correlationId: string },
  input: {
    resourceId: string;
    startsAt: Date;
    endsAt: Date;
    serviceId?: string;
    holdMs?: number;
  },
): Promise<{ id: string; expiresAt: Date }> {
  if (input.endsAt <= input.startsAt)
    throw new ProblemError('bad_request', {
      errors: [{ field: 'ends_at', code: 'before_start' }],
    });
  const locked = await lockResources(tx, [input.resourceId]);
  if (locked.ids.length === 0) throw new ProblemError('not_found');
  const service = input.serviceId ? await loadService(tx, input.serviceId) : undefined;
  const { from, to } = service
    ? occupiedFor(service, input.startsAt, input.endsAt)
    : { from: input.startsAt, to: input.endsAt };
  const expiresAt = new Date(deps.clock.now().getTime() + (input.holdMs ?? RESERVATION_HOLD_MS));
  await dropLapsedHolds(tx, deps.clock, [input.resourceId]);
  const r = await tx.db
    .insertInto('platform.slot_reservation')
    .values({
      resource_id: input.resourceId,
      starts_at: input.startsAt,
      ends_at: input.endsAt,
      expires_at: expiresAt,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await occupy(tx, locked, {
    resourceId: input.resourceId,
    reservationId: r.id,
    from,
    to,
  });
  // the expiry item is part of the same transaction: a hold cannot exist without its clean-up
  await enqueueReservationExpiry(tx, deps.registry, deps.clock, {
    reservationId: r.id,
    expiresAt,
    correlationId: deps.correlationId,
  });
  return { id: r.id, expiresAt };
}

export async function releaseReservation(tx: TenantTx, reservationId: string): Promise<void> {
  const r = await tx.db
    .updateTable('platform.slot_reservation')
    .set({ state: 'released' })
    .where('id', '=', reservationId)
    .where('state', '=', 'active')
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) === 0) {
    const exists = await tx.db
      .selectFrom('platform.slot_reservation')
      .select('id')
      .where('id', '=', reservationId)
      .executeTakeFirst();
    if (!exists) throw new ProblemError('not_found');
    return; // already expired or released: the slot is free
  }
  await freeReservation(tx, reservationId);
}

/**
 * Contact merge (M1-07, PADR-029): the loser's attendee rows move to the survivor, so the survivor's visit history
 * (and the Inquiries linked through those attendees) is whole. Where both were on the same booking, the loser's
 * row stays (the unique key allows one row per Contact per booking) and still answers through the tombstone.
 * Called inside the merge transaction; both Contacts are already locked by the caller.
 */
export async function reassignAttendees(
  tx: TenantTx,
  clock: Clock,
  fromContactId: string,
  toContactId: string,
): Promise<{ moved: number; kept: number }> {
  const moved = await sql<{ id: string }>`
    update platform.booking_attendee a set contact_id = ${toContactId}, updated_at = ${clock.now()}
     where a.contact_id = ${fromContactId}
       and not exists (select 1 from platform.booking_attendee s
                        where s.booking_id = a.booking_id and s.contact_id = ${toContactId})
    returning a.id`.execute(tx.db);
  const kept = await sql<{ n: number }>`
    select count(*)::int as n from platform.booking_attendee where contact_id = ${fromContactId}`.execute(
    tx.db,
  );
  // the survivor inherits the loser's relationships (PADR-033); both are recomputed from the moved attendee rows
  await refreshServiceRelationships(tx, clock, { contactIds: [fromContactId, toContactId] });
  return { moved: moved.rows.length, kept: kept.rows[0]?.n ?? 0 };
}
