// Development seed, Scheduling part (M2 exit demo): for each SYNTHETIC demo tenant, the Location the API lists first
// (the one the web calendar opens) gets opening hours, one made-up holiday closure, booking rules, bookable resources
// (chairs and a room; things, never people), three services with their eligibility and ten bookings from the next open
// slot on. The UAE tenant keeps a second Location's bookings in an external system (a Unite connection row), so every
// booking write there answers 422; that Location still has one chair and two bookings that look imported, so the
// calendar shows them and its buttons can reach the 422. A doctor persona (M2-08/09) treats the patients booked on
// "Chair 1" and may open one other patient through audited break-glass.
// Everything is written through the Scheduling module's own functions, the booking commands and the role commands,
// so versions, occupancy, audit rows and change-feed entries are the real ones. Each part runs in ONE tenant
// transaction and first looks whether it is already there (by ids, never by a name a person can change), so a second
// run changes nothing.
import { buildPermissionCatalogue, composeRuntime } from '../../src/app/compose.ts';
import { listContacts } from '../../src/modules/contact/index.ts';
// the Resource-to-Membership link command (M2-08) is not exported from the module's index yet: the seed uses the same
// function the PATCH route uses (versions, audit and feed included) rather than writing the column itself
import { updateResource } from '../../src/modules/scheduling/config.ts';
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
import {
  assignRole,
  createAccess,
  createRole,
  type GrantScope,
  loadGrants,
  type RoleCtx,
} from '../../src/platform/policy/index.ts';

type Hours = { weekday: number; from: string; to: string };
type Kind = 'chair' | 'room';

export interface SchedulingDemo {
  /** Location opening hours and the resources' working hours (local wall clock, ISO weekday 1 Monday .. 7 Sunday) */
  hours: Hours[];
  /** the resources' lunch break on every working weekday that is long enough for one */
  lunch: { from: string; to: string };
  resources: { name: string; kind: Kind }[];
  /** the UAE tenant: a second Location's bookings are kept in Unite */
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

const TYPE_NAMES: Record<Kind, string> = { chair: 'Dental chair', room: 'Room' };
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
/** the two bookings on the external Location (they look like ones the Unite sync brought in): local times, people */
const IMPORTED: { time: string; person: number }[] = [
  { time: '10:00', person: 2 },
  { time: '11:00', person: 3 },
];
/** the doctor's attended visit: the person (by place) seen on the last open weekday before today */
const VISIT_PERSON = 0;

/** The doctor persona's roles (dev data only): the treating-scope reads, and break-glass (tenant-wide or it is nothing). */
export const SEED_DOCTOR_ROLE = 'Doctor (dev seed)';
export const SEED_DOCTOR_PERMISSIONS = [
  'contacts.view',
  'bookings.view',
  'scheduling.view',
  'inquiries.view',
] as const;
export const SEED_BREAK_GLASS_ROLE = 'Break-glass (dev seed)';
/** the Resource linked to the doctor's Membership (on the Scheduling demo Location) */
export const DOCTOR_RESOURCE = 'Chair 1';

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

/** Minutes since local midnight of an instant in a zone. */
const localMinutes = (zone: string, at: Date): number => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get('hour') * 60 + get('minute');
};
const toMinutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** The instant of a local wall-clock time (HH:MM) on a local day in a zone (demo data: zones without a gap at that hour). */
export function zonedInstant(day: string, time: string, zone: string): Date {
  const guess = Date.parse(`${day}T${time}:00Z`);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(guess));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  const shown = Date.parse(
    `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:00Z`,
  );
  return new Date(guess - (shown - guess));
}

/**
 * The days the demo bookings go on: seven local days from today when the Location is open today for two hours or more
 * after `now`, else from tomorrow. (Availability then drops the slots that are too soon or closed.)
 */
export function bookingDays(zone: string, now: Date, hours: Hours[], n = 7): string[] {
  const today = localDay(zone, now);
  const closes = hours
    .filter((h) => h.weekday === weekdayOf(today))
    .reduce((m, h) => Math.max(m, toMinutes(h.to)), -1);
  const first = closes - localMinutes(zone, now) >= 120 ? today : addDays(today, 1);
  return Array.from({ length: n }, (_, i) => addDays(first, i));
}

export interface SchedulingSeedResult {
  /** true: this run added the Scheduling demo to `locationId` */
  seeded: boolean;
  /** what this run added (empty when nothing) */
  counts: Record<string, number>;
  /** the Scheduling-owned demo Location and, for the UAE tenant, the external (Unite) one */
  locationId: string;
  externalLocationId: string | null;
  /** false: the Location the API lists first is not the Scheduling demo one (it already had a booking connection) */
  firstListed: boolean;
  /** the made-up holiday (one local day) */
  closureDay: string | null;
}

/** Which Location gets which part. Chosen by id order (the API lists Locations by id), never by a changeable name. */
export interface DemoPlaces {
  locationId: string;
  externalLocationId: string | null;
  firstListed: boolean;
}

/**
 * Picks the Locations of one tenant. `locations` are the tenant's Locations with their names, `preferredExternal` the
 * name the demo would like to keep in Unite (Downtown). Reads only.
 *  - Scheduling demo: the first Location in id order that has no active booking connection (normally the first listed).
 *  - External: the Location that already has the connection; else the preferred one unless it is the Scheduling one;
 *    else the next one in id order.
 */
export async function pickDemoPlaces(
  tx: TenantTx,
  opts: { external: boolean; preferredExternal: string | undefined },
): Promise<DemoPlaces> {
  const locations = await tx.db
    .selectFrom('platform.location')
    .select(['id', 'name'])
    .orderBy('id')
    .execute();
  const first = locations[0];
  if (!first) throw new Error('seed: the demo tenant has no Location');
  const connected = await tx.db
    .selectFrom('platform.location_booking_connection')
    .select('location_id')
    .where('state', '=', 'active')
    .orderBy('id')
    .execute();
  const isConnected = (id: string) => connected.some((c) => c.location_id === id);
  const scheduling = locations.find((l) => !isConnected(l.id));
  if (!scheduling) throw new Error('seed: every demo Location keeps its bookings elsewhere');
  let externalLocationId: string | null = null;
  if (opts.external) {
    const others = locations.filter((l) => l.id !== scheduling.id);
    externalLocationId =
      connected.find((c) => c.location_id !== scheduling.id)?.location_id ??
      others.find((l) => l.name === opts.preferredExternal)?.id ??
      others[0]?.id ??
      null;
    if (!externalLocationId) throw new Error('seed: the demo tenant has no second Location');
  }
  return { locationId: scheduling.id, externalLocationId, firstListed: scheduling.id === first.id };
}

/** Resource types and services are tenant-wide: found by name when an earlier demo made them, else created. */
async function ensureCatalogue(
  c: SchedulingCtx,
  add: (name: string, n?: number) => void,
): Promise<{ types: Record<Kind, string>; services: Record<ServiceKey, string> }> {
  const { tx } = c;
  const types = {} as Record<Kind, string>;
  for (const kind of ['chair', 'room'] as const) {
    const found = await tx.db
      .selectFrom('platform.resource_type')
      .select('id')
      .where('name', '=', TYPE_NAMES[kind])
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();
    types[kind] = found?.id ?? (await createResourceType(c, TYPE_NAMES[kind])).id;
  }
  const services = {} as Record<ServiceKey, string>;
  for (const s of SERVICES) {
    const found = await tx.db
      .selectFrom('platform.booking_service')
      .select('id')
      .where('name', '=', s.name)
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();
    if (found) {
      services[s.key] = found.id;
      continue;
    }
    const made = await createService(c, {
      name: s.name,
      durationMinutes: s.durationMinutes,
      ...('bufferAfterMin' in s ? { bufferAfterMin: s.bufferAfterMin } : {}),
      ...('groupCapacity' in s ? { groupCapacity: s.groupCapacity } : {}),
    });
    await lockService(tx, made.id);
    await addEligibility(c, made.id, { resourceTypeId: types[s.kind] });
    services[s.key] = made.id;
    add('services');
  }
  return { types, services };
}

const hasResources = async (tx: TenantTx, locationId: string): Promise<boolean> =>
  (await tx.db
    .selectFrom('platform.bookable_resource')
    .select('id')
    .where('location_id', '=', locationId)
    .limit(1)
    .executeTakeFirst()) !== undefined;

const zoneOf = async (tx: TenantTx, locationId: string) =>
  await tx.db
    .selectFrom('platform.location')
    .select(['time_zone', 'name'])
    .where('id', '=', locationId)
    .executeTakeFirstOrThrow();

/** The writes every booking part shares: the actor, the runtime, the feed and audit of a booking write. */
function bookingKit(tx: TenantTx, clock: Clock, db: Database, membershipId: string) {
  const runtime = composeRuntime(db, clock);
  const correlationId = uuidv7();
  const actor = { actorType: 'membership' as const, actorId: membershipId, correlationId };
  const c: SchedulingCtx = { tx, clock, registry: runtime.registry, actor, origin: 'user' };
  const access = createAccess({
    tx,
    catalogue: buildPermissionCatalogue(),
    actor: { kind: 'membership', id: membershipId },
    clock,
  });
  const events = (origin: 'user' | 'sync'): BookingEvents => ({ bus: runtime.bus, origin, correlationId });
  const write = (
    bookingId: string,
    action: string,
    op: 'created' | 'updated',
    data = {},
    origin: 'user' | 'integration' = 'user',
  ) =>
    recordBookingWrite(
      tx,
      { registry: runtime.registry, clock },
      { actor, origin, bookingId, action, op, data },
    );
  return { c, access, events, write };
}

/**
 * The Scheduling demo of one tenant, in one transaction. `places` from `pickDemoPlaces`; `membershipId` is the seeded
 * front-desk person, recorded as the actor of every write.
 */
export async function seedSchedulingDemo(
  deps: { db: Database; clock: Clock },
  input: { tenantId: string; places: DemoPlaces; membershipId: string; demo: SchedulingDemo },
): Promise<SchedulingSeedResult> {
  const { db, clock } = deps;
  const { demo, membershipId } = input;
  const { locationId, externalLocationId, firstListed } = input.places;

  return db.withTenant(input.tenantId, async (tx) => {
    const counts: Record<string, number> = {};
    const add = (name: string, n = 1) => {
      counts[name] = (counts[name] ?? 0) + n;
    };
    const kit = bookingKit(tx, clock, db, membershipId);
    const { c } = kit;
    let people: string[] | undefined;
    const person = async (n: number): Promise<string> => {
      people ??= (await listContacts(tx, { limit: 50, locations: 'all' })).map((p) => p.id);
      if (people.length === 0) throw new Error('seed: the demo tenant has no Contacts');
      return people[n % people.length] as string;
    };

    // ---- the external Location: one active connection, never two -------------------------------------------------
    if (externalLocationId && (await bookingSourceOfLocation(tx, externalLocationId)).kind !== 'external') {
      await tx.db
        .insertInto('platform.location_booking_connection')
        .values({ location_id: externalLocationId, provider: 'unite' })
        .execute();
      add('external booking connections');
    }

    const seeded = !(await hasResources(tx, locationId));
    const needsExternal = externalLocationId !== null && !(await hasResources(tx, externalLocationId));
    if (!seeded && !needsExternal)
      return { seeded: false, counts, locationId, externalLocationId, firstListed, closureDay: null };
    const catalogue = await ensureCatalogue(c, add);

    // ---- the external Location's chair and two bookings that look imported ------------------------------------------
    // There is no import path that writes bookings (the Unite pipeline does not reach the database yet), so these go
    // through the booking command with a sync origin: the 422 guard sits in the routes, which the seed does not use.
    if (externalLocationId && needsExternal) {
      const loc = await zoneOf(tx, externalLocationId);
      const chair = await createResource(c, {
        name: `${DOCTOR_RESOURCE} (${loc.name.replace(/ clinic$/, '')})`,
        locationId: externalLocationId,
        resourceTypeId: catalogue.types.chair,
      });
      add('external resources');
      let day = addDays(localDay(loc.time_zone, clock.now()), 1);
      while (weekdayOf(day) > 5) day = addDays(day, 1);
      for (const b of IMPORTED) {
        const contactId = await person(b.person);
        const made = await createBooking(
          tx,
          { clock, access: kit.access, events: kit.events('sync') },
          {
            locationId: externalLocationId,
            serviceId: catalogue.services.checkup,
            startsAt: zonedInstant(day, b.time, loc.time_zone),
            resourceIds: [chair.id],
            contactIds: [contactId],
          },
        );
        await kit.write(made.id, 'booking.created', 'created', { overbooked: false }, 'integration');
        add('imported bookings');
      }
    }

    if (!seeded)
      return { seeded: false, counts, locationId, externalLocationId, firstListed, closureDay: null };

    const zone = (await zoneOf(tx, locationId)).time_zone;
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

    // ---- resources: things fixed to the Location, each with working hours and a lunch break ------------------------
    const byKind: Record<Kind, string[]> = { chair: [], room: [] };
    for (const r of demo.resources) {
      const made = await createResource(c, {
        name: r.name,
        locationId,
        resourceTypeId: catalogue.types[r.kind],
      });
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

    // ---- bookings: every start is a slot the availability computation offers, so nothing collides -----------------
    const days = bookingDays(zone, clock.now(), demo.hours);
    for (const [i, spec] of BOOKINGS.entries()) {
      const kind = SERVICES.find((s) => s.key === spec.service)?.kind ?? 'chair';
      const pool = byKind[kind];
      const resourceId = pool[spec.nth % pool.length] as string;
      const serviceId = catalogue.services[spec.service];
      const start = await pickSlot(tx, clock, { locationId, serviceId, resourceId, days, i });
      if (!start) throw new Error('seed: no free slot for a demo booking in the next seven days');
      // one after the other: the queries share the transaction's one connection
      const picked: string[] = [];
      for (const n of spec.people) picked.push(await person(n));
      const contactIds = [...new Set(picked)];
      const made = await createBooking(
        tx,
        { clock, access: kit.access, events: kit.events('user') },
        { locationId, serviceId, startsAt: start, resourceIds: [resourceId], contactIds },
      );
      await kit.write(made.id, 'booking.created', 'created', { overbooked: false });
      add('bookings');
      add('attendees', contactIds.length);
      if (spec.step === 'confirm') {
        await attend(tx, clock, kit, made.id, locationId, 'confirm');
        add('confirmed bookings');
      }
      if (spec.step === 'cancel') {
        await cancelBooking(
          tx,
          { clock, events: kit.events('user') },
          { bookingId: made.id, reason: DEMO_CANCEL_REASON },
        );
        await kit.write(made.id, 'booking.cancelled', 'updated');
        add('cancelled bookings');
      }
    }
    return { seeded: true, counts, locationId, externalLocationId, firstListed, closureDay };
  });
}

/** One attendance step on the booking's first attendee, with its feed entry and audit row. */
async function attend(
  tx: TenantTx,
  clock: Clock,
  kit: ReturnType<typeof bookingKit>,
  bookingId: string,
  locationId: string,
  action: 'confirm' | 'attended',
): Promise<void> {
  const attendee = await tx.db
    .selectFrom('platform.booking_attendee')
    .select('id')
    .where('booking_id', '=', bookingId)
    .orderBy('id')
    .executeTakeFirstOrThrow();
  const source = await bookingSourceOfLocation(tx, locationId);
  await recordAttendance(
    tx,
    { clock, sourceOf: () => source, events: kit.events('user') },
    { bookingId, attendeeId: attendee.id, action },
  );
  await kit.write(bookingId, `booking.attendance_${action}`, 'updated', { attendee_id: attendee.id });
}

/**
 * A free start for one resource: booking i goes on the i-th day that has slots (round robin over the days) at a slot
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

export interface DoctorSeedResult {
  /** what this run added (empty when nothing) */
  counts: Record<string, number>;
  /** the Resource linked to the doctor's Membership, or null when "Chair 1" is gone or renamed */
  resourceId: string | null;
}

/**
 * The doctor persona of one tenant (M2-08/09 exit demo), in one transaction: a treating-scope role with the four read
 * permissions, a tenant-wide break-glass role, both given by the seeded admin through the role commands (escalation
 * rule included); "Chair 1" of the Scheduling demo Location linked to the doctor's Membership; and one attended visit
 * on that chair, so the doctor treats that patient for twelve months whatever happens to the future bookings.
 */
export async function seedDoctorPersona(
  deps: { db: Database; clock: Clock },
  input: {
    tenantId: string;
    locationId: string;
    adminMembershipId: string;
    staffMembershipId: string;
    doctorMembershipId: string;
    demo: SchedulingDemo;
  },
): Promise<DoctorSeedResult> {
  const { db, clock } = deps;
  const doctor = { kind: 'membership' as const, id: input.doctorMembershipId };
  return db.withTenant(input.tenantId, async (tx) => {
    const counts: Record<string, number> = {};
    const add = (name: string, n = 1) => {
      counts[name] = (counts[name] ?? 0) + n;
    };

    // ---- the roles, given by the admin (who holds every permission tenant-wide) --------------------------------------
    const catalogue = buildPermissionCatalogue();
    const admin = { kind: 'membership' as const, id: input.adminMembershipId };
    const rc: RoleCtx = {
      tx,
      catalogue,
      actor: admin,
      actorGrants: await loadGrants(tx, catalogue, admin, clock.now()),
      correlationId: uuidv7(),
    };
    const roles: { name: string; permissions: readonly string[]; scope: GrantScope }[] = [
      { name: SEED_DOCTOR_ROLE, permissions: SEED_DOCTOR_PERMISSIONS, scope: { type: 'treating_doctor' } },
      // locations.view: Location names only (no patient data), so the web shell can show the Locations to the doctor
      {
        name: SEED_BREAK_GLASS_ROLE,
        permissions: ['break_glass.use', 'locations.view'],
        scope: { type: 'tenant' },
      },
    ];
    for (const r of roles) {
      let roleId = (
        await tx.db
          .selectFrom('iam.role')
          .select('id')
          .where('name', '=', r.name)
          .where('is_system', '=', false)
          .executeTakeFirst()
      )?.id;
      if (!roleId) {
        const made = await createRole(rc, r.name, [...r.permissions]);
        if (!made.ok || !made.roleId)
          throw new Error(`seed: the role could not be made (${made.ok ? '' : made.reason})`);
        roleId = made.roleId;
        add('roles');
      }
      const held = await tx.db
        .selectFrom('iam.role_assignment')
        .select('id')
        .where('role_id', '=', roleId)
        .where('membership_id', '=', doctor.id)
        .executeTakeFirst();
      if (!held) {
        const given = await assignRole(rc, doctor, roleId, r.scope);
        if (!given.ok) throw new Error(`seed: the role could not be given (${given.reason})`);
        add('role assignments');
      }
    }

    // ---- the doctor's Resource: "Chair 1" of the Scheduling demo Location ------------------------------------------
    const kit = bookingKit(tx, clock, db, input.staffMembershipId);
    let resourceId =
      (
        await tx.db
          .selectFrom('platform.bookable_resource')
          .select('id')
          .where('membership_id', '=', doctor.id)
          .executeTakeFirst()
      )?.id ?? null;
    if (!resourceId) {
      const chair = await tx.db
        .selectFrom('platform.bookable_resource')
        .select(['id', 'membership_id', 'no_crm_user'])
        .where('location_id', '=', input.locationId)
        .where('name', '=', DOCTOR_RESOURCE)
        .executeTakeFirst();
      // a chair someone else linked (or marked "no CRM user") in Settings is left as it is
      if (chair && chair.membership_id === null && !chair.no_crm_user) {
        await getResource(tx, chair.id, true);
        await updateResource(kit.c, chair.id, { membershipId: doctor.id });
        resourceId = chair.id;
        add('resource links');
      }
    }
    if (!resourceId) return { counts, resourceId };

    // ---- one attended visit on that Resource (the last open weekday before today) ---------------------------------
    const visited = await tx.db
      .selectFrom('platform.booking_attendee as a')
      .innerJoin('platform.booking_resource as br', (j) =>
        j.onRef('br.booking_id', '=', 'a.booking_id').onRef('br.tenant_id', '=', 'a.tenant_id'),
      )
      .select('a.id')
      .where('br.resource_id', '=', resourceId)
      .where('a.status', '=', 'attended')
      .limit(1)
      .executeTakeFirst();
    if (!visited) {
      const zone = (await zoneOf(tx, input.locationId)).time_zone;
      let day = addDays(localDay(zone, clock.now()), -1);
      while (!input.demo.hours.some((h) => h.weekday === weekdayOf(day))) day = addDays(day, -1);
      const open = input.demo.hours.find((h) => h.weekday === weekdayOf(day)) as Hours;
      const at = `${String(Math.floor(toMinutes(open.from) / 60) + 1).padStart(2, '0')}:${open.from.slice(3)}`;
      const people = (await listContacts(tx, { limit: 50, locations: 'all' })).map((p) => p.id);
      const contactId = people[VISIT_PERSON % Math.max(people.length, 1)];
      if (!contactId) throw new Error('seed: the demo tenant has no Contacts');
      const service = await tx.db
        .selectFrom('platform.booking_service')
        .select('id')
        .where('name', '=', 'Check-up')
        .orderBy('id')
        .limit(1)
        .executeTakeFirst();
      if (service) {
        const made = await createBooking(
          tx,
          { clock, access: kit.access, events: kit.events('user') },
          {
            locationId: input.locationId,
            serviceId: service.id,
            startsAt: zonedInstant(day, at, zone),
            resourceIds: [resourceId],
            contactIds: [contactId],
          },
        );
        await kit.write(made.id, 'booking.created', 'created', { overbooked: false });
        await attend(tx, clock, kit, made.id, input.locationId, 'attended');
        add('attended visits');
      }
    }
    return { counts, resourceId };
  });
}
