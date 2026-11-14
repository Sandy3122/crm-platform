// Development seed, Scheduling part (M2 exit demo): for each SYNTHETIC demo tenant, the first Location gets opening
// hours, one made-up holiday closure, booking rules, bookable resources (chairs and a room; things, never people),
// three services with their eligibility and about ten bookings over the next seven days. The UAE tenant's second
// Location keeps its bookings in an external system (a Unite connection row), so every booking write there answers 422.
// Everything is written through the Scheduling module's own functions and the booking commands, so versions, occupancy,
// audit rows and change-feed entries are the real ones. All of it runs in ONE tenant transaction: a run that stops
// half-way leaves nothing behind, and a run that finds resources on the Location already changes nothing.
import { buildPermissionCatalogue, composeRuntime } from '../../src/app/compose.ts';
import { listContacts } from '../../src/modules/contact/index.ts';
import {
  addBreak,
  addClosure,
  addEligibility,
  addOpeningHours,
  addWorkingHours,
  computeAvailability,
  createResource,
  createResourceType,
  createService,
  getResource,
  loadAvailability,
  lockLocation,
  lockService,
  recordBookingWrite,
  type SchedulingCtx,
  setBookingRules,
} from '../../src/modules/scheduling/index.ts';
import {
  type BookingEvents,
  bookingSourceOfLocation,
  cancelBooking,
  createBooking,
  recordAttendance,
} from '../../src/platform/booking/index.ts';
import type { Clock } from '../../src/platform/clock/index.ts';
import type { Database, TenantTx } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { getLocationLocale, isHoliday } from '../../src/platform/locale/index.ts';
import { createAccess } from '../../src/platform/policy/index.ts';

type Hours = { weekday: number; from: string; to: string };
type Kind = 'chair' | 'room';

export interface SchedulingDemo {
  /** Location opening hours and the resources' working hours (local wall clock, ISO weekday 1 Monday .. 7 Sunday) */
  hours: Hours[];
  /** the resources' lunch break on every working weekday that is long enough for one */
  lunch: { from: string; to: string };
  resources: { name: string; kind: Kind }[];
  /** the UAE tenant: the second Location's bookings are kept in Unite */
  externalSecondLocation: boolean;
}

const range = (days: number[], from: string, to: string): Hours[] =>
  days.map((weekday) => ({ weekday, from, to }));

export const SCHEDULING_AE: SchedulingDemo = {
  hours: [...range([1, 2, 3, 4, 5], '09:00', '18:00'), ...range([6], '09:00', '14:00')],
  lunch: { from: '13:00', to: '14:00' },
  resources: [
    { name: 'Chair 1', kind: 'chair' },
    { name: 'Chair 2', kind: 'chair' },
    { name: 'Room A', kind: 'room' },
  ],
  externalSecondLocation: true,
};

export const SCHEDULING_IN: SchedulingDemo = {
  hours: range([1, 2, 3, 4, 5, 6], '10:00', '19:00'),
  lunch: { from: '14:00', to: '15:00' },
  resources: [
    { name: 'Chair 1', kind: 'chair' },
    { name: 'Room A', kind: 'room' },
  ],
  externalSecondLocation: false,
};

/** Booking rules of the demo Location: a 15-minute grid, one hour's notice, two months ahead. */
export const DEMO_BOOKING_RULES = { slotGranularityMin: 15, minNoticeMin: 60, maxDaysAhead: 60 } as const;

const SERVICES = [
  { key: 'checkup', name: 'Check-up', durationMinutes: 30, bufferAfterMin: 5, kind: 'chair' },
  { key: 'cleaning', name: 'Cleaning', durationMinutes: 45, kind: 'chair' },
  { key: 'workshop', name: 'Group workshop', durationMinutes: 60, groupCapacity: 6, kind: 'room' },
] as const;
type ServiceKey = (typeof SERVICES)[number]['key'];

/** The demo bookings, in order: which service, the n-th resource of the right kind, attendees by place, and a step. */
const BOOKINGS: { service: ServiceKey; nth: number; people: number[]; step?: 'confirm' | 'cancel' }[] = [
  { service: 'checkup', nth: 0, people: [0], step: 'confirm' },
  { service: 'cleaning', nth: 1, people: [1] },
  { service: 'checkup', nth: 1, people: [2] },
  { service: 'workshop', nth: 0, people: [3, 4, 5] },
  { service: 'cleaning', nth: 0, people: [6] },
  { service: 'checkup', nth: 0, people: [7], step: 'cancel' },
  { service: 'checkup', nth: 1, people: [0] },
  { service: 'cleaning', nth: 0, people: [1] },
  { service: 'checkup', nth: 0, people: [2] },
  { service: 'cleaning', nth: 1, people: [3] },
];
export const DEMO_CANCEL_REASON = 'Synthetic: patient moved';

const DAY_MS = 86_400_000;
/** The local calendar day (YYYY-MM-DD) of an instant in a zone. */
export const localDay = (zone: string, at: Date): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
export const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
/** ISO weekday of a calendar day: 1 Monday .. 7 Sunday */
export const weekdayOf = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay() || 7;

export interface SchedulingSeedResult {
  /** false: the Location already had resources, nothing was added */
  seeded: boolean;
  /** what this run added (empty when nothing) */
  counts: Record<string, number>;
  /** the Scheduling-owned demo Location and, for the UAE tenant, the external (Unite) one */
  locationId: string;
  externalLocationId: string | null;
  /** the made-up holiday (one local day) */
  closureDay: string | null;
}

/**
 * The Scheduling demo of one tenant. `locationIds` are the tenant's demo Locations in creation order; `membershipId`
 * is the seeded front-desk person, who is recorded as the actor of every write.
 */
export async function seedSchedulingDemo(
  deps: { db: Database; clock: Clock },
  input: { tenantId: string; locationIds: string[]; membershipId: string; demo: SchedulingDemo },
): Promise<SchedulingSeedResult> {
  const { db, clock } = deps;
  const { demo, membershipId } = input;
  const [locationId, second] = input.locationIds;
  if (!locationId) throw new Error('seed: the demo tenant has no Location');
  const externalLocationId = demo.externalSecondLocation ? (second ?? null) : null;
  if (demo.externalSecondLocation && !externalLocationId)
    throw new Error('seed: the demo tenant has no second Location');
  const runtime = composeRuntime(db, clock);

  return db.withTenant(input.tenantId, async (tx) => {
    const counts: Record<string, number> = {};
    const add = (name: string, n = 1) => {
      counts[name] = (counts[name] ?? 0) + n;
    };

    // the external Location (no scheduling configuration needed): one active connection, never two
    if (externalLocationId && (await bookingSourceOfLocation(tx, externalLocationId)).kind !== 'external') {
      await tx.db
        .insertInto('platform.location_booking_connection')
        .values({ location_id: externalLocationId, provider: 'unite' })
        .execute();
      add('external booking connections');
    }

    // the marker: resources on the demo Location mean the Scheduling demo is there (never a name)
    const marker = await tx.db
      .selectFrom('platform.bookable_resource')
      .select('id')
      .where('location_id', '=', locationId)
      .limit(1)
      .executeTakeFirst();
    if (marker) {
      return { seeded: false, counts, locationId, externalLocationId, closureDay: null };
    }

    const correlationId = uuidv7();
    const actor = { actorType: 'membership' as const, actorId: membershipId, correlationId };
    const c: SchedulingCtx = { tx, clock, registry: runtime.registry, actor, origin: 'user' };
    const zone = (
      await tx.db
        .selectFrom('platform.location')
        .select('time_zone')
        .where('id', '=', locationId)
        .executeTakeFirstOrThrow()
    ).time_zone;
    const holidays = (await getLocationLocale(tx.db, locationId))?.settings.holidays ?? [];

    // ---- the Location: opening hours, a made-up holiday, booking rules --------------------------------------------
    await lockLocation(tx, locationId);
    for (const h of demo.hours) {
      await addOpeningHours(c, locationId, h);
      add('opening hours');
    }
    const today = localDay(zone, clock.now());
    // a weekday 12 or more days ahead (after the bookings' week, inside 30 days) that is not already a pack holiday
    let closureDay = addDays(today, 12);
    while (weekdayOf(closureDay) > 5 || isHoliday(closureDay, holidays)) closureDay = addDays(closureDay, 1);
    await addClosure(c, locationId, { firstDay: closureDay, lastDay: closureDay, category: 'holiday' });
    add('closures');
    await setBookingRules(c, locationId, DEMO_BOOKING_RULES);

    // ---- resources: two types, things fixed to the Location, each with working hours and a lunch break ------------
    const types: Record<Kind, string> = {
      chair: (await createResourceType(c, 'Dental chair')).id,
      room: (await createResourceType(c, 'Room')).id,
    };
    const byKind: Record<Kind, string[]> = { chair: [], room: [] };
    for (const r of demo.resources) {
      const made = await createResource(c, { name: r.name, locationId, resourceTypeId: types[r.kind] });
      const locked = await getResource(tx, made.id, true);
      if (!locked) throw new Error('seed: the new resource is missing');
      for (const h of demo.hours) {
        await addWorkingHours(c, locked, { locationId, ...h });
        if (h.from < demo.lunch.from && h.to > demo.lunch.to)
          await addBreak(c, made.id, { weekday: h.weekday, ...demo.lunch });
      }
      byKind[r.kind].push(made.id);
      add('resources');
    }

    // ---- services and where they can be done (by resource type) -----------------------------------------------------
    const serviceIds = {} as Record<ServiceKey, string>;
    for (const s of SERVICES) {
      const made = await createService(c, {
        name: s.name,
        durationMinutes: s.durationMinutes,
        ...('bufferAfterMin' in s ? { bufferAfterMin: s.bufferAfterMin } : {}),
        ...('groupCapacity' in s ? { groupCapacity: s.groupCapacity } : {}),
      });
      await lockService(tx, made.id);
      await addEligibility(c, made.id, { resourceTypeId: types[s.kind] });
      serviceIds[s.key] = made.id;
      add('services');
    }

    // ---- bookings: every start is a slot the availability computation offers, so nothing collides -----------------
    const people = (await listContacts(tx, { limit: 50, locations: 'all' })).map((p) => p.id);
    if (people.length === 0) throw new Error('seed: the demo tenant has no Contacts');
    const access = createAccess({
      tx,
      catalogue: buildPermissionCatalogue(),
      actor: { kind: 'membership', id: membershipId },
      clock,
    });
    const events: BookingEvents = { bus: runtime.bus, origin: 'user', correlationId };
    const write = (bookingId: string, action: string, op: 'created' | 'updated', data = {}) =>
      recordBookingWrite(
        tx,
        { registry: runtime.registry, clock },
        {
          actor,
          origin: 'user',
          bookingId,
          action,
          op,
          data,
        },
      );
    const days = Array.from({ length: 7 }, (_, i) => addDays(today, i + 1));
    for (const [i, spec] of BOOKINGS.entries()) {
      const kind = SERVICES.find((s) => s.key === spec.service)?.kind ?? 'chair';
      const pool = byKind[kind];
      const resourceId = pool[spec.nth % pool.length] as string;
      const serviceId = serviceIds[spec.service];
      const start = await pickSlot(tx, clock, { locationId, serviceId, resourceId, days, i });
      if (!start) throw new Error('seed: no free slot for a demo booking in the next seven days');
      const contactIds = [...new Set(spec.people.map((n) => people[n % people.length] as string))];
      const made = await createBooking(
        tx,
        { clock, access, events },
        { locationId, serviceId, startsAt: start, resourceIds: [resourceId], contactIds },
      );
      await write(made.id, 'booking.created', 'created', { overbooked: false });
      add('bookings');
      add('attendees', contactIds.length);
      if (spec.step === 'confirm') {
        const attendee = await tx.db
          .selectFrom('platform.booking_attendee')
          .select('id')
          .where('booking_id', '=', made.id)
          .orderBy('id')
          .executeTakeFirstOrThrow();
        const source = await bookingSourceOfLocation(tx, locationId);
        await recordAttendance(
          tx,
          { clock, sourceOf: () => source, events },
          { bookingId: made.id, attendeeId: attendee.id, action: 'confirm' },
        );
        await write(made.id, 'booking.attendance_confirm', 'updated', { attendee_id: attendee.id });
        add('confirmed bookings');
      }
      if (spec.step === 'cancel') {
        await cancelBooking(tx, { clock, events }, { bookingId: made.id, reason: DEMO_CANCEL_REASON });
        await write(made.id, 'booking.cancelled', 'updated');
        add('cancelled bookings');
      }
    }
    return { seeded: true, counts, locationId, externalLocationId, closureDay };
  });
}

/**
 * A free start for one resource: booking i goes on the i-th day that has slots (round robin over the week) at a slot
 * spread through that day. Read with occupancy, the same way the availability route and the booking route read it.
 */
async function pickSlot(
  tx: TenantTx,
  clock: Clock,
  p: { locationId: string; serviceId: string; resourceId: string; days: string[]; i: number },
): Promise<Date | null> {
  for (let k = 0; k < p.days.length; k++) {
    const day = p.days[(p.i + k) % p.days.length] as string;
    const loaded = await loadAvailability(tx, {
      locationId: p.locationId,
      serviceId: p.serviceId,
      resourceId: p.resourceId,
      firstDay: day,
      lastDay: day,
      now: clock.now(),
      maxSlots: 5000,
    });
    if (loaded.kind !== 'ok') return null;
    const slots = computeAvailability(loaded.input).slots.filter((s) => s.resourceId === p.resourceId);
    const slot = slots[(p.i * 5) % Math.max(slots.length, 1)];
    if (slot) return new Date(slot.start);
  }
  return null;
}
