// Proof A1, M2 coverage (M2-13; claude/14 section 2a; PADR-003, 013, 019): every tenant table, route and feed entry
// type that M2 added (migrations 000030 to 000032: scheduling configuration, booking connections, service
// relationships, break-glass grants; routes under /v1/scheduling, /v1/bookings, /v1/slot-reservations,
// /v1/reports/overbooking, /v1/break-glass) answers tenant B's request for tenant A's record exactly like an unknown
// one: same status, same headers (apart from Date and X-Correlation-Id) and same body, byte for byte. Every case
// also shows the same request working on tenant B's own record, so none of them can pass by seeing nothing.
//
// Rules the cases follow:
//  - path ids: tenant A's id, an unknown id and a malformed id must all answer the same;
//  - ids inside a body or a query: tenant A's id and an unknown id must answer the same (a malformed id there is a
//    legitimate schema refusal and is not compared);
//  - on a route with a parent and a row, the parent is tenant B's own and the row is tenant A's, and the other way round.
// No work kind and no rollup was added by M2 (the reservation expiry kind is S17-12 and is covered in A8).
// Synthetic data only.
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { feedRules } from '../../src/app/feed-rules.ts';
import {
  registerBreakGlassRoutes,
  registerContactPermissions,
  registerContactRoutes,
} from '../../src/modules/contact/index.ts';
import {
  registerSchedulingPermissions,
  registerSchedulingRoutes,
} from '../../src/modules/scheduling/index.ts';
import { reservationExpireKind } from '../../src/platform/booking/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { EventBus } from '../../src/platform/events/index.ts';
import { feedSequencerKind, sequence } from '../../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../../src/platform/log/index.ts';
import { breakGlassAlert, platformPermissions } from '../../src/platform/policy/index.ts';
import { WorkRegistry } from '../../src/platform/work/index.ts';
import {
  type ApiHarness,
  capture,
  grantTreatingPermissions,
  makeSession,
  stable,
  startApi,
  withSession,
} from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testKeys } from '../support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Ids = Record<string, string>;

interface Side {
  tenant: Tenant;
  cookie: string; // every scheduling, booking, contact, report, role and feed permission, tenant-wide
  loc: string; // main Location (open 09:00 to 17:00 every day)
  loc2: string; // second Location (no hours yet), for the opening-hours, closure and booking-rule rows
  unite: string; // Location whose bookings are kept in an external system
  svc: string; // group service, capacity 2
}

const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerSchedulingPermissions(registerContactPermissions(platformPermissions()));
const keys: IdentityKeys = testKeys();
const ALL = [
  'scheduling.view',
  'scheduling.manage',
  'bookings.view',
  'bookings.manage',
  'contacts.view',
  'contacts.manage',
  'locations.view',
  'reports.view',
  'roles.manage',
  'changes.view',
];

let t: TestDb;
let api: ApiHarness;
let A: Side;
let B: Side;
let seq = 0;

/** local wall clock in Dubai (+04:00) */
const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+04:00`;

const call = (
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  capture(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      'if-match': '"1"',
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });

/** a write that must succeed; returns the parsed body */
async function made(side: Side, method: string, path: string, body?: unknown, status = 201): Promise<Json> {
  const res = await call(side.cookie, method, path, body);
  expect(res.status, `${method} ${path}: ${res.body}`).toBe(status);
  return JSON.parse(res.body);
}

async function member(
  tenant: Tenant,
  perms: string[],
  label: string,
): Promise<{ id: string; cookie: string }> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `${label}-${++seq}@example.invalid`,
  });
  return {
    id: m.membershipId,
    cookie: await makeSession(t.db, tenant.tenantId, m.membershipId, api.clock.now(), perms),
  };
}

async function setupSide(name: string): Promise<Side> {
  const tenant = await makeTenant(t.db, name, 'AE');
  const loc = tenant.locationIds[0] as string;
  const { cookie } = await member(tenant, ALL, `${name.toLowerCase().replace(/\W/g, '')}-admin`);
  const rows = await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const mk = async (n: string) =>
      (
        await db
          .insertInto('platform.location')
          .values({ name: n, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    const loc2 = await mk(`${name} second`);
    const unite = await mk(`${name} Unite clinic`);
    await db
      .insertInto('platform.location_booking_connection')
      .values({ location_id: unite, provider: 'unite' })
      .execute();
    await db
      .insertInto('platform.location_opening_hours')
      .values(
        [1, 2, 3, 4, 5, 6, 7].map((d) => ({
          location_id: loc,
          weekday: d,
          opens_at: '09:00',
          closes_at: '17:00',
        })),
      )
      .execute();
    const svc = (
      await db
        .insertInto('platform.booking_service')
        .values({ name: `${name} group`, duration_minutes: 30, group_capacity: 2, updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
    return { loc2, unite, svc };
  });
  return { tenant, cookie, loc, ...rows };
}

/** a chair open 09:00 to 17:00 every day, optionally linked to a Membership (so booking it makes a service relationship) */
const chair = (s: Side, membershipId?: string): Promise<string> =>
  t.db.withTenant(s.tenant.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({
        name: `Chair ${++seq}`,
        location_id: s.loc,
        updated_at: new Date(),
        ...(membershipId ? { membership_id: membershipId } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.resource_working_hours')
      .values(
        [1, 2, 3, 4, 5, 6, 7].map((d) => ({
          resource_id: r.id,
          location_id: s.loc,
          weekday: d,
          starts_at: '09:00',
          ends_at: '17:00',
        })),
      )
      .execute();
    return r.id;
  });

const contact = async (s: Side): Promise<string> =>
  (await made(s, 'POST', '/v1/contacts', { name: `Synthetic Person ${++seq}`, location_id: s.loc })).id;

/** a booking of the group service with `people` attendees on a fresh chair; ids: bk, att (first), att2 (second), chair, contact */
async function booking(s: Side, people: number, membershipId?: string): Promise<Ids> {
  const c = await chair(s, membershipId);
  const contacts = await Promise.all(Array.from({ length: people }, () => contact(s)));
  const w = await made(s, 'POST', '/v1/bookings', {
    location_id: s.loc,
    service_id: s.svc,
    starts_at: at('2026-12-22', '09:00'),
    resource_ids: [c],
    contact_ids: contacts,
  });
  const d = JSON.parse((await call(s.cookie, 'GET', `/v1/bookings/${w.id}`)).body);
  const att = d.attendees.map((a: Json) => a.id) as string[];
  return { bk: w.id, att: att[0] as string, att2: att[1] ?? '', chair: c, contact: contacts[0] as string };
}

const hold = async (s: Side): Promise<Ids> => {
  const c = await chair(s);
  const h = await made(s, 'POST', '/v1/slot-reservations', {
    location_id: s.loc,
    service_id: s.svc,
    resource_id: c,
    starts_at: at('2026-12-23', '09:00'),
  });
  return { hold: h.id, chair: c };
};

/** a doctor of the tenant opens a break-glass grant on a Contact the doctor does not treat */
async function grant(s: Side): Promise<Ids & { doctorCookie: string }> {
  const doc = await member(s.tenant, ['break_glass.use'], 'doctor');
  await grantTreatingPermissions(t.db, s.tenant.tenantId, { kind: 'membership', id: doc.id }, [
    'contacts.view',
  ]);
  await t.db.withTenant(s.tenant.tenantId, ({ db }) =>
    db
      .insertInto('platform.bookable_resource')
      .values({ name: `Dr ${++seq}`, membership_id: doc.id })
      .execute(),
  );
  const target = await contact(s);
  const res = await call(doc.cookie, 'POST', '/v1/break-glass', {
    contact_id: target,
    reason_code: 'emergency',
    note: 'Synthetic: covering a colleague',
  });
  expect(res.status, res.body).toBe(201);
  return { grant: JSON.parse(res.body).grant.id as string, contact: target, doctorCookie: doc.cookie };
}

// -- seeds for the configuration rows (each creates fresh rows through the API of one side) -------------------------
/** a distinct calendar day per call (2028-01-01 onward), so closure rows of one Location never overlap */
let dayCounter = 0;
const uniqueDay = (again = false): string => {
  const n = again ? dayCounter : ++dayCounter;
  return new Date(Date.UTC(2028, 0, 1 + n)).toISOString().slice(0, 10);
};

const seeds = {
  service: async (s: Side): Promise<Ids> => ({
    svc: (
      await made(s, 'POST', '/v1/scheduling/services', { name: `Cleaning ${++seq}`, duration_minutes: 30 })
    ).id,
  }),
  resource: async (s: Side): Promise<Ids> => ({
    res: (await made(s, 'POST', '/v1/scheduling/resources', { name: `Room ${++seq}`, location_id: s.loc }))
      .id,
  }),
  eligibility: async (s: Side): Promise<Ids> => {
    const { svc } = await seeds.service(s);
    const { res } = await seeds.resource(s);
    const row = await made(s, 'POST', `/v1/scheduling/services/${svc}/eligibility`, { resource_id: res });
    return { svc: svc as string, res: res as string, row: row.id };
  },
  workingHours: async (s: Side): Promise<Ids> => {
    const { res } = await seeds.resource(s);
    const row = await made(s, 'POST', `/v1/scheduling/resources/${res}/working-hours`, {
      location_id: s.loc,
      weekday: 3,
      from: '09:00',
      to: '12:00',
    });
    return { res: res as string, row: row.id };
  },
  breaks: async (s: Side): Promise<Ids> => {
    const { res } = await seeds.resource(s);
    const row = await made(s, 'POST', `/v1/scheduling/resources/${res}/breaks`, {
      weekday: 1,
      from: '12:00',
      to: '13:00',
    });
    return { res: res as string, row: row.id };
  },
  timeOff: async (s: Side): Promise<Ids> => {
    const { res } = await seeds.resource(s);
    const row = await made(s, 'POST', `/v1/scheduling/resources/${res}/time-off`, {
      first_day: '2027-02-01',
      last_day: '2027-02-02',
      category: 'leave',
    });
    return { res: res as string, row: row.id };
  },
  openingHours: async (s: Side): Promise<Ids> => {
    // a fresh, hours-free Location per row so ranges never overlap between seeds
    const fresh = await t.db.withTenant(
      s.tenant.tenantId,
      async ({ db }) =>
        (
          await db
            .insertInto('platform.location')
            .values({
              name: `Hours ${++seq}`,
              country_code: 'AE',
              time_zone: 'Asia/Dubai',
              phone_country: 'AE',
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
    );
    const row = await made(s, 'POST', `/v1/scheduling/locations/${fresh}/opening-hours`, {
      weekday: 1,
      from: '08:00',
      to: '12:00',
    });
    return { loc: fresh, row: row.id };
  },
  closures: async (s: Side): Promise<Ids> => {
    const row = await made(s, 'POST', `/v1/scheduling/locations/${s.loc2}/closures`, {
      first_day: uniqueDay(),
      last_day: uniqueDay(true),
      category: 'holiday',
    });
    return { loc: s.loc2, row: row.id };
  },
  location: async (s: Side): Promise<Ids> => ({ loc: s.loc2 }),
  resourceType: async (s: Side): Promise<Ids> => ({
    type: (await made(s, 'POST', '/v1/scheduling/resource-types', { name: `Type ${++seq}` })).id,
  }),
  bookingGroup: (s: Side) => booking(s, 2),
  bookingSolo: (s: Side) => booking(s, 1),
  hold,
  grant: async (s: Side): Promise<Ids> => {
    const g = await grant(s);
    return { grant: g.grant as string };
  },
};
type SeedName = keyof typeof seeds;

interface Route {
  name: string;
  method: string;
  /** `{key}` marks an id that comes from the seed */
  path: string;
  seed: SeedName;
  body?: (own: Ids) => unknown;
  /** status of the same request on tenant B's own, untouched records */
  control: number;
  /** a seed kind for the control request when it changes state the probes need (default: the same seed, fresh) */
  controlSeed?: SeedName;
}

const fill = (path: string, ids: Ids) => path.replace(/\{(\w+)\}/g, (_, k: string) => ids[k] as string);
const keysOf = (path: string) => [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string);

const BASE = '/v1/scheduling';
const NEW_HOURS = { weekday: 2, from: '09:00', to: '10:00' };
const routes: Route[] = [
  { name: 'GET service', method: 'GET', path: `${BASE}/services/{svc}`, seed: 'service', control: 200 },
  {
    name: 'PATCH service',
    method: 'PATCH',
    path: `${BASE}/services/{svc}`,
    seed: 'service',
    body: () => ({ name: 'Renamed' }),
    control: 200,
  },
  {
    name: 'GET eligibility',
    method: 'GET',
    path: `${BASE}/services/{svc}/eligibility`,
    seed: 'service',
    control: 200,
  },
  {
    name: 'POST eligibility',
    method: 'POST',
    path: `${BASE}/services/{svc}/eligibility`,
    seed: 'service',
    body: (own) => ({ resource_id: own.resOwn }),
    control: 201,
  },
  {
    name: 'DELETE eligibility row',
    method: 'DELETE',
    path: `${BASE}/services/{svc}/eligibility/{row}`,
    seed: 'eligibility',
    control: 200,
  },
  { name: 'GET resource', method: 'GET', path: `${BASE}/resources/{res}`, seed: 'resource', control: 200 },
  {
    name: 'PATCH resource',
    method: 'PATCH',
    path: `${BASE}/resources/{res}`,
    seed: 'resource',
    body: () => ({ name: 'Renamed' }),
    control: 200,
  },
  {
    name: 'GET working hours',
    method: 'GET',
    path: `${BASE}/resources/{res}/working-hours`,
    seed: 'resource',
    control: 200,
  },
  {
    name: 'POST working hours',
    method: 'POST',
    path: `${BASE}/resources/{res}/working-hours`,
    seed: 'resource',
    body: (own) => ({ location_id: own.locOwn, ...NEW_HOURS }),
    control: 201,
  },
  {
    name: 'DELETE working hours row',
    method: 'DELETE',
    path: `${BASE}/resources/{res}/working-hours/{row}`,
    seed: 'workingHours',
    control: 200,
  },
  {
    name: 'GET breaks',
    method: 'GET',
    path: `${BASE}/resources/{res}/breaks`,
    seed: 'resource',
    control: 200,
  },
  {
    name: 'POST break',
    method: 'POST',
    path: `${BASE}/resources/{res}/breaks`,
    seed: 'resource',
    body: () => ({ weekday: 2, from: '12:00', to: '13:00' }),
    control: 201,
  },
  {
    name: 'DELETE break row',
    method: 'DELETE',
    path: `${BASE}/resources/{res}/breaks/{row}`,
    seed: 'breaks',
    control: 200,
  },
  {
    name: 'GET time off',
    method: 'GET',
    path: `${BASE}/resources/{res}/time-off`,
    seed: 'resource',
    control: 200,
  },
  {
    name: 'POST time off',
    method: 'POST',
    path: `${BASE}/resources/{res}/time-off`,
    seed: 'resource',
    body: () => ({ first_day: '2027-04-01', last_day: '2027-04-02', category: 'leave' }),
    control: 201,
  },
  {
    name: 'DELETE time off row',
    method: 'DELETE',
    path: `${BASE}/resources/{res}/time-off/{row}`,
    seed: 'timeOff',
    control: 200,
  },
  {
    name: 'GET opening hours',
    method: 'GET',
    path: `${BASE}/locations/{loc}/opening-hours`,
    seed: 'location',
    control: 200,
  },
  {
    name: 'POST opening hours',
    method: 'POST',
    path: `${BASE}/locations/{loc}/opening-hours`,
    seed: 'openingHours',
    body: () => ({ weekday: 5, from: '08:00', to: '09:00' }),
    control: 201,
  },
  {
    name: 'DELETE opening hours row',
    method: 'DELETE',
    path: `${BASE}/locations/{loc}/opening-hours/{row}`,
    seed: 'openingHours',
    control: 200,
  },
  {
    name: 'GET closures',
    method: 'GET',
    path: `${BASE}/locations/{loc}/closures`,
    seed: 'location',
    control: 200,
  },
  {
    name: 'POST closure',
    method: 'POST',
    path: `${BASE}/locations/{loc}/closures`,
    seed: 'location',
    body: () => ({ first_day: '2027-05-01', last_day: '2027-05-02', category: 'holiday' }),
    control: 201,
  },
  {
    name: 'DELETE closure row',
    method: 'DELETE',
    path: `${BASE}/locations/{loc}/closures/{row}`,
    seed: 'closures',
    control: 200,
  },
  {
    name: 'GET booking rules',
    method: 'GET',
    path: `${BASE}/locations/{loc}/booking-rules`,
    seed: 'location',
    control: 200,
  },
  {
    name: 'PUT booking rules',
    method: 'PUT',
    path: `${BASE}/locations/{loc}/booking-rules`,
    seed: 'location',
    body: () => ({ slot_granularity_min: 15, min_notice_min: 0, max_days_ahead: 30 }),
    control: 200,
  },
  { name: 'GET booking', method: 'GET', path: '/v1/bookings/{bk}', seed: 'bookingGroup', control: 200 },
  {
    name: 'POST reschedule',
    method: 'POST',
    path: '/v1/bookings/{bk}/reschedule',
    seed: 'bookingSolo',
    body: () => ({ starts_at: at('2026-12-23', '11:00') }),
    control: 200,
  },
  {
    name: 'POST cancel booking',
    method: 'POST',
    path: '/v1/bookings/{bk}/cancel',
    seed: 'bookingSolo',
    body: () => ({ reason: 'Synthetic: asked to cancel' }),
    control: 200,
  },
  {
    name: 'POST add attendee',
    method: 'POST',
    path: '/v1/bookings/{bk}/attendees',
    seed: 'bookingSolo',
    body: (own) => ({ contact_id: own.newContact }),
    control: 201,
  },
  {
    name: 'POST confirm attendee',
    method: 'POST',
    path: '/v1/bookings/{bk}/attendees/{att}/confirm',
    seed: 'bookingGroup',
    control: 200,
  },
  {
    name: 'POST attended',
    method: 'POST',
    path: '/v1/bookings/{bk}/attendees/{att}/attended',
    seed: 'bookingGroup',
    control: 200,
  },
  {
    name: 'POST no-show',
    method: 'POST',
    path: '/v1/bookings/{bk}/attendees/{att}/no-show',
    seed: 'bookingGroup',
    control: 200,
  },
  {
    name: 'POST cancel attendee (M2-12)',
    method: 'POST',
    path: '/v1/bookings/{bk}/attendees/{att}/cancel',
    seed: 'bookingGroup',
    control: 200,
  },
  {
    name: 'POST release hold',
    method: 'POST',
    path: '/v1/slot-reservations/{hold}/release',
    seed: 'hold',
    control: 200,
  },
  {
    name: 'POST revoke break-glass grant',
    method: 'POST',
    path: '/v1/break-glass/{grant}/revoke',
    seed: 'grant',
    control: 200,
  },
];

/** what the probes and the control use as B's own helpers: a Location, a resource and a spare Contact */
async function ownExtras(s: Side): Promise<Ids> {
  return {
    locOwn: s.loc,
    resOwn: (await seeds.resource(s)).res as string,
    newContact: await contact(s),
  };
}

const request = (s: Side, r: Route, ids: Ids, own: Ids) =>
  call(s.cookie, r.method, fill(r.path, ids), r.body?.(own));

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(reservationExpireKind(clock));
  const alert = breakGlassAlert(
    createLogger({ clock, destination: { write: () => true } as never }),
    new MetricsRegistry(),
  );
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    feedRules,
    configure: (s) => {
      registerContactRoutes(s.app, s.pipeline, { clock, registry, permissions, breakGlassAlert: alert });
      registerBreakGlassRoutes(s.app, s.pipeline, { clock, alert });
      registerSchedulingRoutes(s.app, s.pipeline, {
        clock,
        registry,
        permissions,
        bus: new EventBus(registry, clock),
      });
    },
  });
  A = await setupSide('Alpha Clinic');
  B = await setupSide('Bravo Clinic');
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('A1 M2 routes: tenant A ids answer tenant B like unknown ones (status, headers and body)', () => {
  it.each(routes)('$name', async (r) => {
    const own = await ownExtras(B);
    const idsA = await seeds[r.seed](A);
    const idsB = await seeds[r.seed](B);
    const pathKeys = keysOf(r.path);
    const unknownIds = Object.fromEntries(Object.keys(idsA).map((k) => [k, uuidv7()]));

    // sanity: the two answers below are about records that exist
    expect(Object.keys(idsA).length).toBeGreaterThan(0);

    // 1. everything is tenant A's (parent and row) against everything unknown
    const allForeign = await request(B, r, idsA, own);
    const allUnknown = await request(B, r, unknownIds, own);
    expect(allForeign.status, `${r.name}: tenant A's record is not found for tenant B`).toBe(404);
    expect(stable(allForeign), r.name).toEqual(stable(allUnknown));

    // 2. one id at a time: it is tenant A's, unknown or malformed; every other id is tenant B's own and exists
    for (const k of pathKeys) {
      const probe = async (v: string) => request(B, r, { ...idsB, [k]: v }, own);
      const foreign = await probe(idsA[k] as string);
      const unknown = await probe(uuidv7());
      const malformed = await probe('not-an-id');
      expect(foreign.status, `${r.name}: ${k} of tenant A`).toBe(404);
      expect(stable(foreign), `${r.name}: ${k} of tenant A against unknown`).toEqual(stable(unknown));
      expect(stable(malformed), `${r.name}: ${k} malformed against unknown`).toEqual(stable(unknown));
      // a foreign answer never names the other tenant or echoes its ids
      for (const id of [A.tenant.tenantId, ...Object.values(idsA).filter(Boolean)])
        expect(foreign.body).not.toContain(id);
    }

    // 3. nothing of tenant A's changed, and the same request works on tenant B's own records (the control)
    const ctrlIds = await seeds[r.controlSeed ?? r.seed](B);
    const ctrl = await request(B, r, ctrlIds, own);
    expect(ctrl.status, `${r.name} control: ${ctrl.body}`).toBe(r.control);
  });
});

describe('A1 M2 routes: ids inside a body or a query', () => {
  const same = (label: string, foreign: Json, unknown: Json) => {
    expect([400, 404], `${label}: status ${foreign.status} ${foreign.body}`).toContain(foreign.status);
    expect(foreign.status, label).toBe(unknown.status);
    expect(stable(foreign), label).toEqual(stable(unknown));
    for (const id of [A.tenant.tenantId]) expect(foreign.body).not.toContain(id);
  };

  it('booking creation: a Location, service, resource or Contact of tenant A answers like an unknown one', async () => {
    const aChair = await chair(A);
    const aContact = await contact(A);
    const bChair = await chair(B);
    const bContact = await contact(B);
    const good = {
      location_id: B.loc,
      service_id: B.svc,
      starts_at: at('2026-12-24', '09:00'),
      resource_ids: [bChair],
      contact_ids: [bContact],
    };
    const swap = (patch: Json) => call(B.cookie, 'POST', '/v1/bookings', { ...good, ...patch });
    for (const [label, foreign, unknown] of [
      ['location', { location_id: A.loc }, { location_id: uuidv7() }],
      ['Unite location of tenant A (not a 422)', { location_id: A.unite }, { location_id: uuidv7() }],
      ['service', { service_id: A.svc }, { service_id: uuidv7() }],
      ['resource', { resource_ids: [aChair] }, { resource_ids: [uuidv7()] }],
      ['contact', { contact_ids: [aContact] }, { contact_ids: [uuidv7()] }],
    ] as const) {
      const f = await swap(foreign);
      const u = await swap(unknown);
      same(`booking ${label}`, f, u);
    }
    // control: the same request with tenant B's own ids books
    const ok = await swap({});
    expect(ok.status, ok.body).toBe(201);
  });

  it('slot holds: a Location, service or resource of tenant A answers like an unknown one', async () => {
    const aChair = await chair(A);
    const bChair = await chair(B);
    const good = {
      location_id: B.loc,
      service_id: B.svc,
      resource_id: bChair,
      starts_at: at('2026-12-24', '12:00'),
    };
    const swap = (patch: Json) => call(B.cookie, 'POST', '/v1/slot-reservations', { ...good, ...patch });
    for (const [label, foreign, unknown] of [
      ['location', { location_id: A.loc }, { location_id: uuidv7() }],
      ['Unite location of tenant A (not a 422)', { location_id: A.unite }, { location_id: uuidv7() }],
      ['service', { service_id: A.svc }, { service_id: uuidv7() }],
      ['resource', { resource_id: aChair }, { resource_id: uuidv7() }],
    ] as const)
      same(`hold ${label}`, await swap(foreign), await swap(unknown));
    expect((await swap({})).status).toBe(201);
  });

  it('writes against tenant A Unite Location answer tenant B like an unknown Location (404), not 422', async () => {
    const own = await ownExtras(B);
    const cases: [string, string, string, unknown][] = [
      ['PUT', 'booking-rules', '', { slot_granularity_min: 15, min_notice_min: 0, max_days_ahead: 30 }],
      ['POST', 'opening-hours', '', { weekday: 6, from: '08:00', to: '09:00' }],
      ['POST', 'closures', '', { first_day: '2027-06-01', last_day: '2027-06-02', category: 'holiday' }],
    ];
    for (const [method, tail, , body] of cases) {
      const foreign = await call(B.cookie, method, `${BASE}/locations/${A.unite}/${tail}`, body);
      const unknown = await call(B.cookie, method, `${BASE}/locations/${uuidv7()}/${tail}`, body);
      expect(foreign.status, `${method} ${tail}`).toBe(404);
      expect(stable(foreign), `${method} ${tail}`).toEqual(stable(unknown));
    }
    for (const [label, body] of [['resource', { name: 'Room X', location_id: A.unite }]] as const) {
      const foreign = await call(B.cookie, 'POST', `${BASE}/resources`, body);
      const unknown = await call(B.cookie, 'POST', `${BASE}/resources`, { ...body, location_id: uuidv7() });
      same(`POST ${label} at tenant A Unite Location`, foreign, unknown);
    }
    // working hours at tenant A's Unite Location, on tenant B's own resource
    const wh = (loc: string) =>
      call(B.cookie, 'POST', `${BASE}/resources/${own.resOwn}/working-hours`, {
        location_id: loc,
        weekday: 4,
        from: '09:00',
        to: '10:00',
      });
    same('POST working hours at tenant A Unite Location', await wh(A.unite), await wh(uuidv7()));
    expect((await wh(B.loc)).status).toBe(201);
  });

  it('service eligibility: a resource or resource type of tenant A answers like an unknown one', async () => {
    const { svc } = await seeds.service(B);
    const aRes = (await seeds.resource(A)).res as string;
    const aType = (await seeds.resourceType(A)).type as string;
    const bType = (await seeds.resourceType(B)).type as string;
    const add = (body: Json) => call(B.cookie, 'POST', `${BASE}/services/${svc}/eligibility`, body);
    same('eligibility resource', await add({ resource_id: aRes }), await add({ resource_id: uuidv7() }));
    same(
      'eligibility resource type',
      await add({ resource_type_id: aType }),
      await add({ resource_type_id: uuidv7() }),
    );
    expect((await add({ resource_type_id: bType })).status).toBe(201);
  });

  it('adding an attendee: a Contact of tenant A answers like an unknown one', async () => {
    const bBooking = await booking(B, 1);
    const aContact = await contact(A);
    const add = (id: string) =>
      call(B.cookie, 'POST', `/v1/bookings/${bBooking.bk}/attendees`, { contact_id: id });
    same('attendee contact', await add(aContact), await add(uuidv7()));
    expect((await add(await contact(B))).status).toBe(201);
  });

  it('availability: a Location, service or resource of tenant A is the same 404 as an unknown or malformed one; tenant B sees its own', async () => {
    const aRes = await chair(A);
    const bRes = await chair(B);
    // tenant A reads the same search first, so a cache that ignores the tenant would answer tenant B with it
    const search = (cookie: string, q: Record<string, string>) =>
      call(
        cookie,
        'GET',
        `${BASE}/availability?${new URLSearchParams({ from: '2026-12-22', to: '2026-12-22', limit: '50', ...q })}`,
      );
    const aOwn = await search(A.cookie, { location_id: A.loc, service_id: A.svc, resource_id: aRes });
    expect(aOwn.status).toBe(200);
    expect(JSON.parse(aOwn.body).data.length).toBeGreaterThan(0);
    const bOwn = await search(B.cookie, { location_id: B.loc, service_id: B.svc, resource_id: bRes });
    expect(bOwn.status).toBe(200);
    expect(JSON.parse(bOwn.body).data.length).toBeGreaterThan(0);
    expect(bOwn.body).not.toContain(aRes);
    const own = { location_id: B.loc, service_id: B.svc, resource_id: bRes };
    for (const k of ['location_id', 'service_id', 'resource_id'] as const) {
      const foreign = await search(B.cookie, {
        ...own,
        [k]: { location_id: A.loc, service_id: A.svc, resource_id: aRes }[k],
      });
      const unknown = await search(B.cookie, { ...own, [k]: uuidv7() });
      const malformed = await search(B.cookie, { ...own, [k]: 'not-an-id' });
      expect(foreign.status, k).toBe(404);
      expect(stable(foreign), k).toEqual(stable(unknown));
      expect(stable(malformed), k).toEqual(stable(unknown));
    }
    // the Unite Location of tenant A, asked about by tenant B, is the same answer
    const unite = await search(B.cookie, { ...own, location_id: A.unite });
    expect(stable(unite)).toEqual(stable(await search(B.cookie, { ...own, location_id: uuidv7() })));
  });

  it('overbooking report: a Location of tenant A is the same 404 as an unknown or malformed one; tenant B sees its own', async () => {
    const report = (cookie: string, q: Record<string, string>) =>
      call(
        cookie,
        'GET',
        `/v1/reports/overbooking?${new URLSearchParams({ from: at('2026-12-01', '00:00'), to: at('2026-12-31', '00:00'), ...q })}`,
      );
    expect((await report(A.cookie, { location_id: A.loc })).status).toBe(200);
    const mine = await report(B.cookie, { location_id: B.loc });
    expect(mine.status).toBe(200);
    expect((await report(B.cookie, {})).status).toBe(200);
    const foreign = await report(B.cookie, { location_id: A.loc });
    const unknown = await report(B.cookie, { location_id: uuidv7() });
    const malformed = await report(B.cookie, { location_id: 'not-an-id' });
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(stable(malformed)).toEqual(stable(unknown));
  });

  it('break-glass: tenant A grants are not listed for tenant B, and tenant B lists its own', async () => {
    const a = await grant(A);
    const b = await grant(B);
    const listB = JSON.parse((await call(b.doctorCookie, 'GET', '/v1/break-glass')).body);
    expect(listB.data.map((g: Json) => g.id)).toContain(b.grant);
    expect(JSON.stringify(listB)).not.toContain(a.grant as string);
    const listA = JSON.parse((await call(a.doctorCookie, 'GET', '/v1/break-glass')).body);
    expect(listA.data.map((g: Json) => g.id)).toContain(a.grant);
    expect(JSON.stringify(listA)).not.toContain(b.grant as string);
  });

  // ---- M2 isolation audit (F9): the ids in a body or a query that the cases above did not reach -------------------

  it('break-glass: opening a grant on a Contact of tenant A answers like an unknown Contact; tenant B opens one on its own', async () => {
    const aContact = await contact(A);
    const b = await grant(B); // the control: a doctor of B opens a grant on B's own Contact (201 is asserted inside)
    expect(b.grant).toBeTruthy();
    const open = (id: string) =>
      call(b.doctorCookie as string, 'POST', '/v1/break-glass', {
        contact_id: id,
        reason_code: 'emergency',
        note: 'Synthetic: covering a colleague',
      });
    const foreign = await open(aContact);
    const unknown = await open(uuidv7());
    expect(foreign.status, foreign.body).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(foreign.body).not.toContain(aContact);
    // tenant A's Contact has no grant because of that call
    const aGrants = await t.db.withTenant(A.tenant.tenantId, ({ db }) =>
      db.selectFrom('iam.break_glass_grant').select('id').where('contact_id', '=', aContact).execute(),
    );
    expect(aGrants).toEqual([]);
  });

  it('resource PATCH: a Membership or a resource type of tenant A answers like an unknown one; tenant B links its own', async () => {
    const aMember = await member(A.tenant, ['locations.view'], 'a-staff');
    const bMember = await member(B.tenant, ['locations.view'], 'b-staff');
    const aType = (await seeds.resourceType(A)).type as string;
    const bType = (await seeds.resourceType(B)).type as string;
    const res = (await seeds.resource(B)).res as string;
    const patch = (body: Json) => call(B.cookie, 'PATCH', `${BASE}/resources/${res}`, body);
    same(
      'PATCH membership',
      await patch({ membership_id: aMember.id }),
      await patch({ membership_id: uuidv7() }),
    );
    same(
      'PATCH resource type',
      await patch({ resource_type_id: aType }),
      await patch({ resource_type_id: uuidv7() }),
    );
    // the refused calls changed nothing
    const after = JSON.parse((await call(B.cookie, 'GET', `${BASE}/resources/${res}`)).body);
    expect(after).toMatchObject({ membership_id: null, resource_type_id: null, version: 1 });
    // control: B's own Membership and type link
    const linked = await patch({ membership_id: bMember.id, resource_type_id: bType });
    expect(linked.status, linked.body).toBe(200);
    expect(JSON.parse(linked.body)).toMatchObject({ id: res });
    const now = JSON.parse((await call(B.cookie, 'GET', `${BASE}/resources/${res}`)).body);
    expect(now).toMatchObject({ membership_id: bMember.id, resource_type_id: bType });
  });

  it('resource creation: a resource type of tenant A answers like an unknown one; tenant B creates with its own', async () => {
    const aType = (await seeds.resourceType(A)).type as string;
    const bType = (await seeds.resourceType(B)).type as string;
    const create = (typeId: string) =>
      call(B.cookie, 'POST', `${BASE}/resources`, { name: `Typed ${++seq}`, resource_type_id: typeId });
    same('POST resource type', await create(aType), await create(uuidv7()));
    const own = await create(bType);
    expect(own.status, own.body).toBe(201);
    expect(JSON.parse(own.body).resource_type_id).toBe(bType);
  });

  it('booking list: a resource or Location of tenant A answers like an unknown one; tenant B lists its own booking', async () => {
    const aBooking = await booking(A, 1);
    const bBooking = await booking(B, 1);
    const list = (q: Record<string, string>) =>
      call(
        B.cookie,
        'GET',
        `/v1/bookings?${new URLSearchParams({ from: at('2026-12-01', '00:00'), to: at('2026-12-31', '00:00'), ...q })}`,
      );
    // a resource filter that matches nothing answers an empty page for tenant A's id and for an unknown id alike
    const foreignRes = await list({ resource_id: aBooking.chair as string });
    const unknownRes = await list({ resource_id: uuidv7() });
    expect(foreignRes.status, foreignRes.body).toBe(unknownRes.status);
    expect(stable(foreignRes)).toEqual(stable(unknownRes));
    expect(foreignRes.body).not.toContain(aBooking.bk as string);
    // a Location filter: the same 404 as an unknown Location
    const foreignLoc = await list({ location_id: A.loc });
    const unknownLoc = await list({ location_id: uuidv7() });
    expect(foreignLoc.status).toBe(404);
    expect(stable(foreignLoc)).toEqual(stable(unknownLoc));
    // the unfiltered list of B never holds A's booking, and the same filters on B's own ids list B's booking
    const mine = await list({});
    expect(mine.status).toBe(200);
    expect(mine.body).not.toContain(aBooking.bk as string);
    for (const q of [{ resource_id: bBooking.chair as string }, { location_id: B.loc }] as Record<
      string,
      string
    >[]) {
      const own = await list(q);
      expect(own.status, own.body).toBe(200);
      expect(JSON.parse(own.body).data.map((x: Json) => x.id)).toContain(bBooking.bk);
    }
  });
});

describe('A1 M2 feed: change entries of bookings, holds and schedule rows stay with their tenant', () => {
  it("tenant B's change feed holds none of tenant A's M2 entries, and holds its own", async () => {
    const a = await booking(A, 1);
    const h = await hold(A);
    const bb = await booking(B, 1);
    const drain = async (s: Side) => {
      // the sequencer numbers an entry only when no older transaction is open anywhere in the cluster (other test
      // files run at the same time), so wait until nothing is left unnumbered
      const deadline = Date.now() + 60_000;
      while ((await t.db.withTenant(s.tenant.tenantId, (tx) => sequence(tx, clock))).waiting > 0) {
        if (Date.now() > deadline) throw new Error('change feed entries are still waiting for a number');
        await new Promise((done) => setTimeout(done, 100));
      }
    };
    await drain(A);
    await drain(B);
    const read = async (s: Side) => {
      const ids: string[] = [];
      const types = new Set<string>();
      let cursor = '';
      for (let i = 0; i < 20; i++) {
        const res = await call(
          s.cookie,
          'GET',
          `/v1/changes?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        );
        expect(res.status, res.body).toBe(200);
        const page = JSON.parse(res.body);
        for (const e of page.data) {
          ids.push(e.resource_id ?? e.record_id ?? e.id);
          types.add(e.resource_type);
        }
        if (!page.next_cursor || page.data.length === 0) break;
        cursor = page.next_cursor;
      }
      return { ids, types };
    };
    const feedA = await read(A);
    const feedB = await read(B);
    expect(feedA.ids).toContain(a.bk);
    expect(feedB.ids).toContain(bb.bk); // the control: tenant B's own booking is there
    expect(feedB.types.has('booking')).toBe(true);
    expect(feedB.ids).not.toContain(a.bk);
    expect(feedB.ids).not.toContain(h.hold);
    expect(feedA.ids).not.toContain(bb.bk);
  }, 150_000);
});

describe('A1 M2 tables: every table of migrations 000030 to 000032 is isolated, and each tenant holds rows in it', () => {
  const EXPECTED = [
    'platform.location_opening_hours',
    'platform.location_closure',
    'platform.resource_type',
    'platform.resource_working_hours',
    'platform.resource_break',
    'platform.resource_time_off',
    'platform.booking_service_eligibility',
    'platform.location_booking_rule',
    'platform.location_booking_connection',
    'iam.service_relationship',
    'iam.break_glass_grant',
  ];
  // the table names come from the committed migrations themselves, so a table added to them later cannot be skipped
  const fromMigrations = [
    ...new Set(
      readdirSync('migrations/committed')
        .filter((f) => /^0000(30|31|32)-/.test(f))
        .flatMap((f) =>
          [
            ...readFileSync(`migrations/committed/${f}`, 'utf8').matchAll(
              /create table (?:if not exists )?(\w+\.\w+)/gi,
            ),
          ].map((m) => m[1] as string),
        ),
    ),
  ];

  beforeAll(async () => {
    for (const s of [A, B]) {
      await seeds.eligibility(s);
      await seeds.workingHours(s);
      await seeds.breaks(s);
      await seeds.timeOff(s);
      await seeds.openingHours(s);
      await seeds.closures(s);
      await seeds.resourceType(s);
      await made(
        s,
        'PUT',
        `${BASE}/locations/${s.loc2}/booking-rules`,
        { slot_granularity_min: 15, min_notice_min: 0, max_days_ahead: 30 },
        200,
      );
      const doc = await member(s.tenant, [], 'treating-doctor');
      await booking(s, 1, doc.id); // a chair linked to a Membership, booked with a Contact: a service relationship
      await grant(s);
    }
  }, 60_000);

  it('the tables found in the migrations are the eleven M2 tables', () => {
    expect([...fromMigrations].sort()).toEqual([...EXPECTED].sort());
  });

  it.each(EXPECTED)(
    '%s: row level security enabled and forced, exactly the standard policy, tenant_id NOT NULL',
    async (table) => {
      const [schema, name] = table.split('.');
      const root = await t.raw('postgres');
      const r = await root.query(
        `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname::text from pg_policy p where p.polrelid = c.oid limit 1) as polname,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull,
              (select pg_get_expr(d.adbin, d.adrelid) from pg_attrdef d join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
                where d.adrelid = c.oid and a.attname = 'tenant_id') as tdefault
         from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2`,
        [schema, name],
      );
      expect(r.rows[0], table).toMatchObject({
        relrowsecurity: true,
        relforcerowsecurity: true,
        policies: 1,
        polname: 'tenant_isolation',
        expr: '(tenant_id = platform.current_tenant_id())',
        notnull: true,
      });
      expect(r.rows[0].tdefault).toContain('current_tenant_id');
    },
  );

  it.each(EXPECTED)(
    '%s: each tenant sees its own rows only; tenant B cannot see, change or remove tenant A rows',
    async (table) => {
      const tbl = sql.raw(table);
      const rowsOf = (s: Side) =>
        t.db.withTenant(
          s.tenant.tenantId,
          async ({ db }) =>
            (
              await sql<{
                id: string;
                tenant_id: string;
              }>`select to_jsonb(x)::text as id, tenant_id from ${tbl} x`.execute(db)
            ).rows,
        );
      const a = await rowsOf(A);
      const b = await rowsOf(B);
      expect(a.length, `${table}: tenant A has rows`).toBeGreaterThan(0);
      expect(
        b.length,
        `${table}: tenant B has rows (so "sees none of A" is not "sees nothing")`,
      ).toBeGreaterThan(0);
      expect(new Set(a.map((r) => r.tenant_id))).toEqual(new Set([A.tenant.tenantId]));
      expect(new Set(b.map((r) => r.tenant_id))).toEqual(new Set([B.tenant.tenantId]));
      const aIds = a.map((r) => r.id);
      expect(b.some((r) => aIds.includes(r.id))).toBe(false);
      // tenant B asking for tenant A's rows by id, by tenant, and trying to change or delete them
      const seen = await t.db.withTenant(
        B.tenant.tenantId,
        async ({ db }) =>
          (
            await sql<{
              n: number;
            }>`select count(*)::int as n from ${tbl} x where to_jsonb(x)::text = any(${aIds}::text[]) or tenant_id = ${A.tenant.tenantId}`.execute(
              db,
            )
          ).rows[0]?.n,
      );
      expect(seen).toBe(0);
      for (const stmt of [
        sql`update ${tbl} set tenant_id = tenant_id where tenant_id = ${A.tenant.tenantId}`,
        sql`delete from ${tbl} where tenant_id = ${A.tenant.tenantId}`,
      ]) {
        // either nothing is touched, or the application role has no such privilege on the table at all
        const touched = await t.db
          .withTenant(B.tenant.tenantId, async ({ db }) =>
            Number((await stmt.execute(db)).numAffectedRows ?? 0),
          )
          .catch((e: Error) => {
            expect(e.message).toMatch(/permission denied/);
            return 0;
          });
        expect(touched).toBe(0);
      }
      expect((await rowsOf(A)).length).toBe(a.length);
    },
  );
});
