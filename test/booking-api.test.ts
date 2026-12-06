// Booking routes (M2-06; PADR-013 as amended, PADR-061, 007, 040): /v1/bookings, attendees and attendance, and
// /v1/slot-reservations, over HTTP on real PostgreSQL. What the routes add to the A8 commands: the start must be an
// offered slot (400 slot_not_available), a clash is decided by the constraint (one 201, one 409), rights per Location,
// 422 on an external Location, Contact rules for attendees, feed and audit without free text. Synthetic data only.
// Dates: 2026-11-16 is a Monday and the clock reads Friday 2026-11-13 08:00Z; Asia/Dubai is UTC+4 all year.
// Every test uses its own days and its own chairs, so the order of the tests does not matter.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions, registerContactRoutes } from '../src/modules/contact/index.ts';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
import { reservationExpireKind } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let loc: string;
let loc2: string;
let locUnite: string;
let front: string; // bookings view + manage, contacts, tenant-wide
let viewer: string; // bookings.view only
let overbooker: string; // front + scheduling.overbook
let scoped: string; // view + manage at loc2 only
let nobody: string;
let adminB: string;
let svc: string; // 30 min, capacity 1
let groupSvc: string; // 30 min, capacity 2
let bufferedSvc: string; // 30 min, 15 before and after
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerSchedulingPermissions(registerContactPermissions(platformPermissions()));
const FRONT = [
  'scheduling.view',
  'bookings.view',
  'bookings.manage',
  'contacts.view',
  'contacts.manage',
  'locations.view',
];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)} for ${JSON.stringify(value)}`);
};

let seq = 0;
async function member(tenantId: string, perms: string[], label: string, locationId?: string) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms, locationId);
    return makeSession(t.db, tenantId, m.membershipId, api.clock.now(), []);
  }
  return makeSession(t.db, tenantId, m.membershipId, api.clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(reservationExpireKind(clock));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (s) => {
      registerContactRoutes(s.app, s.pipeline, { clock, registry, permissions });
      registerSchedulingRoutes(s.app, s.pipeline, {
        clock,
        registry,
        permissions,
        bus: new EventBus(registry, clock),
      });
    },
  });
  A = await makeTenant(t.db, 'Book A', 'AE');
  B = await makeTenant(t.db, 'Book B', 'IN');
  loc = A.locationIds[0] as string;
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    const mkLoc = async (name: string) =>
      (
        await db
          .insertInto('platform.location')
          .values({ name, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    loc2 = await mkLoc('Second');
    locUnite = await mkLoc('Unite clinic');
    await db
      .insertInto('platform.location_booking_connection')
      .values({ location_id: locUnite, provider: 'unite' })
      .execute();
    await db
      .insertInto('platform.location_opening_hours')
      .values(
        [1, 2, 3, 4, 5, 6, 7].flatMap((d) =>
          [loc, loc2, locUnite].map((l) => ({
            location_id: l,
            weekday: d,
            opens_at: '09:00',
            closes_at: '17:00',
          })),
        ),
      )
      .execute();
    const mkSvc = async (name: string, cap: number, before: number, after: number) =>
      (
        await db
          .insertInto('platform.booking_service')
          .values({
            name,
            duration_minutes: 30,
            group_capacity: cap,
            buffer_before_min: before,
            buffer_after_min: after,
            updated_at: new Date(),
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    svc = await mkSvc('Plain', 1, 0, 0);
    groupSvc = await mkSvc('Group', 2, 0, 0);
    bufferedSvc = await mkSvc('Buffered', 1, 15, 15);
  });
  front = await member(A.tenantId, FRONT, 'front');
  viewer = await member(A.tenantId, ['scheduling.view', 'bookings.view', 'contacts.view'], 'viewer');
  overbooker = await member(A.tenantId, [...FRONT, 'scheduling.overbook'], 'overbooker');
  scoped = await member(A.tenantId, FRONT, 'scoped', loc2);
  nobody = await member(A.tenantId, ['locations.view'], 'nobody');
  adminB = await member(B.tenantId, FRONT, 'adminb');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (cookie: string, path: string) =>
  fetch(`${api.base}${path}`, { ...withSession(cookie), redirect: 'manual' });
const post = (cookie: string, path: string, body: unknown) => send('POST', cookie, path, body);
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', b);
  return b as { errors?: { field: string; code: string }[] };
};
const refused = async (res: Response, code: string) => {
  const b = await problem(res, 'bad_request');
  expect((b.errors ?? []).map((e) => e.code)).toContain(code);
};
const ok = async (res: Response, status: number): Promise<Json> => {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
};

/** local wall clock in Dubai (+04:00) */
const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+04:00`;
const chair = async (locationId = loc): Promise<string> =>
  t.db.withTenant(A.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ name: `Chair ${++seq}`, location_id: locationId, updated_at: new Date() })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.resource_working_hours')
      .values(
        [1, 2, 3, 4, 5, 6, 7].map((d) => ({
          resource_id: r.id,
          location_id: locationId,
          weekday: d,
          starts_at: '09:00',
          ends_at: '17:00',
        })),
      )
      .execute();
    return r.id;
  });
const contact = async (cookie = front, tenant = A) => {
  const res = await post(cookie, '/v1/contacts', {
    name: `Synthetic Person ${++seq}`,
    location_id: tenant.locationIds[0],
  });
  return (await ok(res, 201)).id as string;
};
const book = (cookie: string, o: Json, extra: Record<string, string> = {}) =>
  send('POST', cookie, '/v1/bookings', { location_id: loc, service_id: svc, ...o }, extra);
/** books, checks the write answer is the summary, and returns the detail as a GET shows it */
const made = async (o: Json, cookie = front): Promise<Json> => {
  const w = await ok(await book(cookie, o), 201);
  validate('Booking', w);
  const b = await ok(await get(front, `/v1/bookings/${w.id}`), 200);
  validate('BookingDetail', b);
  return b;
};
const search = async (resourceId: string, day: string, service = svc): Promise<string[]> => {
  const res = await get(
    viewer,
    `/v1/scheduling/availability?location_id=${loc}&service_id=${service}&resource_id=${resourceId}&from=${day}&to=${day}&limit=500`,
  );
  return (await ok(res, 200)).data.map((s: Json) => s.starts_at);
};
const utc = (day: string, hhmm: string) => new Date(at(day, hhmm)).toISOString();

describe('create and read', () => {
  it('books an offered slot: 201 with the detail, ETag, listed and readable', async () => {
    const c = await chair();
    const day = '2026-11-16';
    const res = await book(front, { starts_at: at(day, '10:00'), resource_ids: [c] });
    expect(res.headers.get('etag')).toBe('"1"');
    const w = await ok(res, 201);
    validate('Booking', w);
    // a write answers the summary only: no attendee Contact ids, no cancel reason (the 24-hour replay store keeps it)
    expect(Object.keys(w)).not.toContain('attendees');
    expect(Object.keys(w)).not.toContain('cancel_reason');
    const b = await ok(await get(front, `/v1/bookings/${w.id}`), 200);
    validate('BookingDetail', b);
    expect(b).toMatchObject({
      location_id: loc,
      service_id: svc,
      status: 'booked',
      starts_at: utc(day, '10:00'),
      ends_at: utc(day, '10:30'),
      resource_ids: [c],
      attendee_count: 0,
      version: 1,
      cancel_reason: null,
    });
    const got = await ok(await get(viewer, `/v1/bookings/${b.id}`), 200);
    expect(got).toEqual(b);
    expect(got).toMatchObject(w);
    const page = await ok(
      await get(
        viewer,
        `/v1/bookings?from=${encodeURIComponent(at(day, '00:00'))}&to=${encodeURIComponent(at(day, '23:59'))}&resource_id=${c}`,
      ),
      200,
    );
    validate('BookingPage', page);
    expect(page.data.map((x: Json) => x.id)).toEqual([b.id]);
    expect(page.next_cursor).toBeNull();
    // the slot is no longer offered
    expect(await search(c, day)).not.toContain(utc(day, '10:00'));
  });
  it('lists by range with paging, status and Location filters', async () => {
    const c = await chair();
    const day = '2026-11-17';
    const a = await made({ starts_at: at(day, '09:00'), resource_ids: [c] });
    const b = await made({ starts_at: at(day, '09:30'), resource_ids: [c] });
    await ok(await post(front, `/v1/bookings/${b.id}/cancel`, { reason: 'moved away' }), 200);
    const q = (extra: string) =>
      get(
        viewer,
        `/v1/bookings?from=${encodeURIComponent(at(day, '00:00'))}&to=${encodeURIComponent(at(day, '23:59'))}&resource_id=${c}${extra}`,
      );
    const p1 = await ok(await q('&limit=1'), 200);
    expect(p1.data.map((x: Json) => x.id)).toEqual([a.id]);
    expect(p1.next_cursor).toBeTruthy();
    const p2 = await ok(await q(`&limit=1&cursor=${p1.next_cursor}`), 200);
    expect(p2.data.map((x: Json) => x.id)).toEqual([b.id]);
    expect((await ok(await q('&status=booked'), 200)).data.map((x: Json) => x.id)).toEqual([a.id]);
    expect((await ok(await q(`&location_id=${loc2}`), 200)).data).toEqual([]);
  });
  it('the range is checked: order, length, offset required, bad cursor', async () => {
    const f = encodeURIComponent(at('2026-11-17', '00:00'));
    const to = encodeURIComponent(at('2026-11-16', '00:00'));
    await refused(await get(viewer, `/v1/bookings?from=${f}&to=${to}`), 'range_not_increasing');
    await refused(
      await get(viewer, `/v1/bookings?from=${f}&to=${encodeURIComponent(at('2027-03-01', '00:00'))}`),
      'range_too_long',
    );
    await refused(
      await get(viewer, `/v1/bookings?from=2026-11-16T00:00:00&to=2026-11-17T00:00:00`),
      'invalid_time',
    );
    await refused(
      await get(
        viewer,
        `/v1/bookings?from=${f}&to=${encodeURIComponent(at('2026-11-18', '00:00'))}&cursor=zzz`,
      ),
      'invalid',
    );
  });
});

describe('the start must be an offered slot', () => {
  it('outside the hours, off the grid, on a closure, a holiday, in the past, without an offset: 400', async () => {
    const c = await chair();
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .insertInto('platform.location_closure')
        .values({
          location_id: loc,
          first_day: '2026-11-25',
          last_day: '2026-11-25',
          category: 'maintenance',
        })
        .execute(),
    );
    for (const [when, why] of [
      [at('2026-11-18', '17:00'), 'after the last slot'],
      [at('2026-11-18', '08:45'), 'before opening'],
      [at('2026-11-18', '09:07'), 'off the 15-minute grid'],
      [at('2026-11-25', '10:00'), 'closure'],
      [at('2026-12-02', '10:00'), 'National Day (pack holiday)'],
      [at('2026-11-10', '10:00'), 'in the past'],
    ] as const)
      await refused(await book(front, { starts_at: when, resource_ids: [c] }), 'slot_not_available').catch(
        (e) => {
          throw new Error(`${why}: ${e.message}`);
        },
      );
    await refused(await book(front, { starts_at: '2026-11-18T10:00:00', resource_ids: [c] }), 'invalid_time');
    // a person on break or time off is not offered either
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .insertInto('platform.resource_break')
        .values({ resource_id: c, weekday: 4, starts_at: '12:00', ends_at: '13:00' })
        .execute();
      await db
        .insertInto('platform.resource_time_off')
        .values({ resource_id: c, first_day: '2026-11-26', last_day: '2026-11-26', category: 'leave' })
        .execute();
    });
    await refused(
      await book(front, { starts_at: at('2026-12-10', '12:15'), resource_ids: [c] }),
      'slot_not_available',
    );
    await refused(
      await book(front, { starts_at: at('2026-11-26', '10:00'), resource_ids: [c] }),
      'slot_not_available',
    );
    // nothing was stored by any refusal
    const n = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.booking_resource').select('id').where('resource_id', '=', c).execute(),
    );
    expect(n).toEqual([]);
  });
  it('a slot that the search offers is accepted (a sample across a day)', async () => {
    const c = await chair();
    const day = '2026-11-19';
    const offered = await search(c, day);
    for (const slot of [offered[0], offered[5], offered.at(-1)] as string[])
      await ok(await book(front, { starts_at: slot, resource_ids: [c] }), 201);
  });
  it('a resource that is unknown, another tenant’s or not working here is the same 404; so is an unknown service', async () => {
    const other = await chair(loc2); // fixed to the second Location
    const bodies = new Set<string>();
    for (const [cookie, o] of [
      [front, { resource_ids: [uuidv7()] }],
      [front, { resource_ids: ['not-an-id'] }],
      [front, { resource_ids: [other] }],
      [front, { resource_ids: [await chair()], service_id: uuidv7() }],
      [front, { resource_ids: [await chair()], service_id: 'nope' }],
    ] as const) {
      const res = await book(cookie, { starts_at: at('2026-11-18', '10:00'), ...o });
      expect(res.status, JSON.stringify(o)).toBe(404);
      bodies.add(await res.text());
    }
    expect(bodies.size).toBe(1);
  });
});

describe('two bookings of one slot', () => {
  it('concurrently: exactly one 201 and one 409 slot_conflict, in every round', async () => {
    for (const day of ['2026-11-30', '2026-12-07', '2026-12-08']) {
      const c = await chair();
      const results = await Promise.all(
        [0, 1, 2].map(() => book(front, { starts_at: at(day, '11:00'), resource_ids: [c] })),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses, day).toEqual([201, 409, 409]);
      for (const r of results.filter((x) => x.status === 409)) await problem(r, 'slot_conflict');
      const rows = await t.db.withTenant(A.tenantId, ({ db }) =>
        db.selectFrom('platform.booking_resource').select('id').where('resource_id', '=', c).execute(),
      );
      expect(rows).toHaveLength(1);
    }
  });
  it('a booking that overlaps another, with buffers on both sides, is 409 and the search agrees', async () => {
    const c = await chair();
    const day = '2026-12-09';
    await made({ starts_at: at(day, '10:00'), resource_ids: [c] });
    await problem(await book(front, { starts_at: at(day, '10:15'), resource_ids: [c] }), 'slot_conflict');
    // a buffered service needs 15 minutes of room each side: 10:30 is too close, 10:45 is fine
    await problem(
      await book(front, { starts_at: at(day, '10:30'), resource_ids: [c], service_id: bufferedSvc }),
      'slot_conflict',
    );
    expect(await search(c, day, bufferedSvc)).not.toContain(utc(day, '10:30'));
    expect(await search(c, day, bufferedSvc)).toContain(utc(day, '10:45'));
    await ok(
      await book(front, { starts_at: at(day, '10:45'), resource_ids: [c], service_id: bufferedSvc }),
      201,
    );
  });
});

describe('overbooking', () => {
  it('needs scheduling.overbook and a reason, goes past a taken slot, never outside the hours', async () => {
    const c = await chair();
    const day = '2026-12-10';
    await made({ starts_at: at(day, '14:00'), resource_ids: [c] });
    const again = { starts_at: at(day, '14:00'), resource_ids: [c] };
    await problem(await book(front, { ...again, overbook: { reason: 'walk-in' } }), 'forbidden');
    await problem(await book(overbooker, again), 'slot_conflict');
    await problem(await book(overbooker, { ...again, overbook: { reason: '' } }), 'bad_request');
    const b = await ok(await book(overbooker, { ...again, overbook: { reason: 'walk-in' } }), 201);
    validate('Booking', b);
    const flagged = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.resource_occupancy')
        .select('overbook_reason')
        .where('resource_id', '=', c)
        .where('overbooked', '=', true)
        .execute(),
    );
    expect(flagged).toEqual([{ overbook_reason: 'walk-in' }]);
    // the hours still apply
    await refused(
      await book(overbooker, {
        starts_at: at(day, '18:00'),
        resource_ids: [c],
        overbook: { reason: 'late' },
      }),
      'slot_not_available',
    );
  });
});

describe('attendees and group capacity', () => {
  it('capacity is held under the row lock; overbooking a full session needs the permission and a reason', async () => {
    const c = await chair();
    const day = '2026-12-11';
    const [p1, p2, p3, p4] = [await contact(), await contact(), await contact(), await contact()] as string[];
    await problem(
      await book(front, {
        starts_at: at(day, '09:00'),
        resource_ids: [c],
        service_id: groupSvc,
        contact_ids: [p1, p2, p3],
      }),
      'capacity_full',
    );
    const b = await made({
      starts_at: at(day, '09:00'),
      resource_ids: [c],
      service_id: groupSvc,
      contact_ids: [p1, p2],
    });
    expect(b.attendee_count).toBe(2);
    expect(b.attendees.map((a: Json) => a.contact_id).sort()).toEqual([p1, p2].sort());
    await problem(await post(front, `/v1/bookings/${b.id}/attendees`, { contact_id: p3 }), 'capacity_full');
    await problem(
      await post(front, `/v1/bookings/${b.id}/attendees`, { contact_id: p3, overbook: { reason: 'family' } }),
      'forbidden',
    );
    const over = await ok(
      await post(overbooker, `/v1/bookings/${b.id}/attendees`, {
        contact_id: p3,
        overbook: { reason: 'family' },
      }),
      201,
    );
    validate('Booking', over);
    const overDetail = await ok(await get(front, `/v1/bookings/${b.id}`), 200);
    expect(overDetail.attendees.find((a: Json) => a.contact_id === p3).overbooked).toBe(true);
    await refused(
      await post(overbooker, `/v1/bookings/${b.id}/attendees`, {
        contact_id: p3,
        overbook: { reason: 'again' },
      }),
      'duplicate',
    );
    // several at once through the same row lock: only one more fits a session with one seat left
    const c2 = await chair();
    const g = await made({
      starts_at: at(day, '10:00'),
      resource_ids: [c2],
      service_id: groupSvc,
      contact_ids: [p1],
    });
    const results = await Promise.all(
      [p2, p3, p4].map((p) => post(front, `/v1/bookings/${g.id}/attendees`, { contact_id: p })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });
  it('an attendee is a Contact the caller may see: hidden or another tenant’s is 404, merged 409, erased not served', async () => {
    const c = await chair();
    const day = '2026-12-14';
    const mine = await contact();
    const theirs = await contact(adminB, B);
    const keep = await contact();
    const merged = await contact();
    const erased = await contact();
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .updateTable('contact.contact')
        .set({ status: 'merged', merged_into: keep })
        .where('id', '=', merged)
        .execute();
      await db.updateTable('contact.contact').set({ status: 'erased' }).where('id', '=', erased).execute();
    });
    const start = (h: string) => ({ starts_at: at(day, h), resource_ids: [c] });
    await problem(await book(front, { ...start('09:00'), contact_ids: [theirs] }), 'not_found');
    await problem(await book(front, { ...start('09:00'), contact_ids: [uuidv7()] }), 'not_found');
    const m = await problem(await book(front, { ...start('09:00'), contact_ids: [merged] }), 'record_merged');
    expect(m).toBeDefined();
    const e = await book(front, { ...start('09:00'), contact_ids: [erased] });
    expect([404, 410]).toContain(e.status);
    // a caller who cannot see Contacts at all
    const noContacts = await member(A.tenantId, ['bookings.view', 'bookings.manage'], 'nocontacts');
    await problem(await book(noContacts, { ...start('09:00'), contact_ids: [mine] }), 'not_found');
    // none of these stored a booking
    expect(await search(c, day)).toContain(utc(day, '09:00'));
  });
  it('the Contact id is shown on a booking only to a caller who may see the Contact', async () => {
    const c = await chair();
    const p = await contact();
    const b = await made({ starts_at: at('2026-12-15', '09:00'), resource_ids: [c], contact_ids: [p] });
    const withContacts = await ok(await get(viewer, `/v1/bookings/${b.id}`), 200);
    expect(withContacts.attendees[0].contact_id).toBe(p);
    const noContacts = await member(A.tenantId, ['bookings.view'], 'viewonly');
    const blind = await ok(await get(noContacts, `/v1/bookings/${b.id}`), 200);
    expect(blind.attendees[0]).toMatchObject({ contact_id: null, status: 'booked' });
  });
});

describe('reschedule and cancel', () => {
  it('moves to an offered time (version up), refuses a taken one, an unoffered one and a cancelled booking', async () => {
    const c = await chair();
    const day = '2026-12-16';
    const a = await made({ starts_at: at(day, '09:00'), resource_ids: [c] });
    await made({ starts_at: at(day, '10:00'), resource_ids: [c] });
    const moved = await post(front, `/v1/bookings/${a.id}/reschedule`, { starts_at: at(day, '11:00') });
    expect(moved.headers.get('etag')).toBe('"2"');
    const mb = await ok(moved, 200);
    validate('Booking', mb);
    expect(mb).toMatchObject({ version: 2, starts_at: utc(day, '11:00'), ends_at: utc(day, '11:30') });
    expect(await search(c, day)).toContain(utc(day, '09:00'));
    expect(await search(c, day)).not.toContain(utc(day, '11:00'));
    await problem(
      await post(front, `/v1/bookings/${a.id}/reschedule`, { starts_at: at(day, '10:00') }),
      'slot_conflict',
    );
    await refused(
      await post(front, `/v1/bookings/${a.id}/reschedule`, { starts_at: at(day, '18:00') }),
      'slot_not_available',
    );
    // the same time changes nothing: no new version
    const same = await ok(
      await post(front, `/v1/bookings/${a.id}/reschedule`, { starts_at: at(day, '11:00') }),
      200,
    );
    expect(same.version).toBe(2);
    // a move onto a slot overlapping its own old time is fine (the booking does not block itself)
    const nudged = await ok(
      await post(front, `/v1/bookings/${a.id}/reschedule`, { starts_at: at(day, '11:15') }),
      200,
    );
    expect(nudged.version).toBe(3);
    await ok(await post(front, `/v1/bookings/${a.id}/cancel`, { reason: 'patient asked' }), 200);
    await problem(
      await post(front, `/v1/bookings/${a.id}/reschedule`, { starts_at: at(day, '12:00') }),
      'booking_cancelled',
    );
  });
  it('cancel needs a reason, frees the slot at once, cancels the attendees, and a second cancel changes nothing', async () => {
    const c = await chair();
    const day = '2026-12-17';
    const p = await contact();
    const b = await made({ starts_at: at(day, '09:00'), resource_ids: [c], contact_ids: [p] });
    await problem(await post(front, `/v1/bookings/${b.id}/cancel`, {}), 'bad_request');
    await problem(await post(front, `/v1/bookings/${b.id}/cancel`, { reason: '' }), 'bad_request');
    const done = await ok(
      await post(front, `/v1/bookings/${b.id}/cancel`, { reason: 'Synthetic: patient is travelling' }),
      200,
    );
    validate('Booking', done);
    expect(Object.keys(done)).not.toContain('cancel_reason');
    const cancelled = await ok(await get(front, `/v1/bookings/${b.id}`), 200);
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'Synthetic: patient is travelling',
      version: 2,
    });
    // the replay store keeps the summary only: the reason is not in any stored answer
    const stored = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.idempotency_record').selectAll().execute(),
    );
    expect(JSON.stringify(stored)).not.toContain('travelling');
    expect(cancelled.attendees.map((a: Json) => a.status)).toEqual(['cancelled']);
    expect(await search(c, day)).toContain(utc(day, '09:00'));
    const again = await ok(await post(front, `/v1/bookings/${b.id}/cancel`, { reason: 'second time' }), 200);
    expect(again.version).toBe(2);
    expect((await ok(await get(front, `/v1/bookings/${b.id}`), 200)).cancel_reason).toBe(
      'Synthetic: patient is travelling',
    );
    const audits = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.audit_log').select(['action', 'data']).where('entity_id', '=', b.id).execute(),
    );
    expect(audits.filter((a) => a.action === 'booking.cancelled')).toHaveLength(1);
    // the reason is staff text: it is in the booking, never in the audit trail or the feed
    expect(JSON.stringify(audits)).not.toContain('travelling');
    // the slot can be booked again
    await ok(await book(front, { starts_at: at(day, '09:00'), resource_ids: [c] }), 201);
  });
});

describe('attendance', () => {
  it('confirm, attended and no-show follow the allowed order; each is audited; a cancelled booking refuses', async () => {
    const c = await chair();
    const day = '2026-12-18';
    const [p1, p2] = [await contact(), await contact()] as string[];
    const b = await made({
      starts_at: at(day, '09:00'),
      resource_ids: [c],
      service_id: groupSvc,
      contact_ids: [p1, p2],
    });
    const [a1, a2] = b.attendees.map((a: Json) => a.id) as string[];
    const url = (id: string, step: string) => `/v1/bookings/${b.id}/attendees/${id}/${step}`;
    const conf = await ok(await post(front, url(a1 as string, 'confirm'), undefined), 200);
    validate('BookingAttendance', conf);
    expect(conf.status).toBe('confirmed');
    await problem(await post(front, url(a1 as string, 'confirm'), undefined), 'bad_request');
    const att = await ok(await post(front, url(a1 as string, 'attended'), undefined), 200);
    expect(att.status).toBe('attended');
    await problem(await post(front, url(a1 as string, 'no-show'), undefined), 'bad_request');
    expect((await ok(await post(front, url(a2 as string, 'no-show'), undefined), 200)).status).toBe(
      'no_show',
    );
    const detail = await ok(await get(viewer, `/v1/bookings/${b.id}`), 200);
    const byId = Object.fromEntries(detail.attendees.map((a: Json) => [a.id, a]));
    expect(byId[a1 as string].attended_at).toBeTruthy();
    expect(byId[a2 as string].attended_at).toBeNull();
    const acts = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.audit_log').select('action').where('entity_id', '=', b.id).execute(),
    );
    expect(acts.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        'booking.attendance_confirm',
        'booking.attendance_attended',
        'booking.attendance_no_show',
      ]),
    );
    // another booking's attendee, an unknown one, and a malformed id are the same 404
    const other = await made({
      starts_at: at(day, '11:00'),
      resource_ids: [c],
      contact_ids: [await contact()],
    });
    const bodies = new Set<string>();
    for (const id of [other.attendees[0].id, uuidv7(), 'nope']) {
      const res = await post(front, url(id, 'confirm'), undefined);
      expect(res.status).toBe(404);
      bodies.add(await res.text());
    }
    expect(bodies.size).toBe(1);
    // cancelling a booking whose attendee attended keeps what happened (it used to break a table check: 500)
    await ok(await post(front, `/v1/bookings/${b.id}/cancel`, { reason: 'closed' }), 200);
    const closed = await ok(await get(front, `/v1/bookings/${b.id}`), 200);
    const final = Object.fromEntries(closed.attendees.map((a: Json) => [a.id, a.status]));
    expect(final[a1 as string]).toBe('attended');
    expect(final[a2 as string]).toBe('no_show');
    await problem(await post(front, url(a1 as string, 'confirm'), undefined), 'booking_cancelled');
  });
});

describe('taking one attendee out of a group booking', () => {
  it('frees the seat, is audited once, refuses people who came or did not, and hides other bookings', async () => {
    const c = await chair();
    const day = '2026-12-19';
    const [p1, p2, p3] = [await contact(), await contact(), await contact()] as string[];
    const b = await made({
      starts_at: at(day, '09:00'),
      resource_ids: [c],
      service_id: groupSvc,
      contact_ids: [p1, p2],
    });
    const [a1, a2] = b.attendees.map((a: Json) => a.id) as string[];
    const url = (id: string) => `/v1/bookings/${b.id}/attendees/${id}/cancel`;
    // full: a third person is refused until a seat is freed
    await problem(await post(front, `/v1/bookings/${b.id}/attendees`, { contact_id: p3 }), 'capacity_full');
    // a person without bookings.manage cannot do it, whatever the ids
    expect((await post(viewer, url(a1 as string), undefined)).status).toBe(403);
    const gone = await ok(await post(front, url(a1 as string), undefined), 200);
    validate('BookingAttendance', gone);
    expect(gone.status).toBe('cancelled');
    // the booking stays, with one person fewer on the seat count; the seat is free again
    const mid = await ok(await get(front, `/v1/bookings/${b.id}`), 200);
    expect(mid.status).toBe('booked');
    // the same person can be added back (their old row comes back; the seat count is whole again)
    const back = await ok(await post(front, `/v1/bookings/${b.id}/attendees`, { contact_id: p1 }), 201);
    expect(back.attendee_count).toBe(2);
    const afterBack = await ok(await get(front, `/v1/bookings/${b.id}`), 200);
    expect(afterBack.attendees.find((a: Json) => a.id === a1)?.status).toBe('booked');
    await problem(await post(front, `/v1/bookings/${b.id}/attendees`, { contact_id: p3 }), 'capacity_full');
    await ok(await post(front, url(a1 as string), undefined), 200);
    await ok(await post(front, `/v1/bookings/${b.id}/attendees`, { contact_id: p3 }), 201);
    // removing the same person twice is not allowed now; a person who attended stays
    await problem(await post(front, url(a1 as string), undefined), 'bad_request');
    await ok(await post(front, `/v1/bookings/${b.id}/attendees/${a2}/attended`, undefined), 200);
    await problem(await post(front, url(a2 as string), undefined), 'bad_request');
    const acts = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.audit_log').select('action').where('entity_id', '=', b.id).execute(),
    );
    expect(acts.filter((a) => a.action === 'booking.attendance_cancel')).toHaveLength(2);
    const cancelRows = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.audit_log')
        .select('data')
        .where('action', '=', 'booking.attendance_cancel')
        .where('entity_id', '=', b.id)
        .execute(),
    );
    // the audit row names the attendee by id, nothing else about the person
    expect(cancelRows.every((r) => JSON.stringify(r.data).includes(a1 as string))).toBe(true);
    expect(JSON.stringify(cancelRows)).not.toContain(p1);
    // another booking's attendee, an unknown one and a malformed id are one 404
    const other = await made({
      starts_at: at(day, '11:00'),
      resource_ids: [c],
      contact_ids: [await contact()],
    });
    const bodies = new Set<string>();
    for (const id of [other.attendees[0].id, uuidv7(), 'nope']) {
      const res = await post(front, url(id), undefined);
      expect(res.status).toBe(404);
      bodies.add(await res.text());
    }
    expect(bodies.size).toBe(1);
    // the only person on a booking cannot be taken out: the booking would hold the slot for no one
    const lone = await problem(
      await post(front, `/v1/bookings/${other.id}/attendees/${other.attendees[0].id}/cancel`, undefined),
      'bad_request',
    );
    expect(JSON.stringify(lone)).toContain('last_attendee');
    const stillThere = await ok(await get(front, `/v1/bookings/${other.id}`), 200);
    expect(stillThere.attendees[0].status).toBe('booked');
    // a cancelled booking refuses
    await ok(await post(front, `/v1/bookings/${b.id}/cancel`, { reason: 'closed' }), 200);
    await problem(await post(front, url(a1 as string), undefined), 'booking_cancelled');
  });
});

describe('an external Location (Unite)', () => {
  it('every write answers 422 and stores nothing; reads still work', async () => {
    const c = await t.db.withTenant(A.tenantId, async ({ db }) => {
      const r = await db
        .insertInto('platform.bookable_resource')
        .values({ name: 'Unite chair', location_id: locUnite, updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('platform.resource_working_hours')
        .values({
          resource_id: r.id,
          location_id: locUnite,
          weekday: 1,
          starts_at: '09:00',
          ends_at: '17:00',
        })
        .execute();
      return r.id;
    });
    // a booking that exists there (it came from the external system)
    const existing = await t.db.withTenant(A.tenantId, async ({ db }) => {
      const b = await db
        .insertInto('platform.booking')
        .values({
          location_id: locUnite,
          service_id: svc,
          starts_at: new Date(utc('2026-12-21', '10:00')),
          ends_at: new Date(utc('2026-12-21', '10:30')),
          capacity: 1,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const ct = await db
        .insertInto('contact.contact')
        .values({
          name: 'Synthetic Unite Person',
          location_id: locUnite,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const a = await db
        .insertInto('platform.booking_attendee')
        .values({ booking_id: b.id, contact_id: ct.id, updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { bookingId: b.id, attendeeId: a.id };
    });
    const w = (method: string, path: string, body?: unknown) => send(method, front, path, body);
    const E = 'field_owned_by_external_system' as const;
    await problem(
      await post(front, '/v1/bookings', {
        location_id: locUnite,
        service_id: svc,
        starts_at: at('2026-12-21', '11:00'),
        resource_ids: [c],
      }),
      E,
    );
    await problem(
      await w('POST', `/v1/bookings/${existing.bookingId}/reschedule`, {
        starts_at: at('2026-12-21', '12:00'),
      }),
      E,
    );
    await problem(await w('POST', `/v1/bookings/${existing.bookingId}/cancel`, { reason: 'x' }), E);
    await problem(
      await w('POST', `/v1/bookings/${existing.bookingId}/attendees`, { contact_id: await contact() }),
      E,
    );
    for (const step of ['confirm', 'attended', 'no-show', 'cancel'])
      await problem(
        await w('POST', `/v1/bookings/${existing.bookingId}/attendees/${existing.attendeeId}/${step}`),
        E,
      );
    await problem(
      await post(front, '/v1/slot-reservations', {
        location_id: locUnite,
        service_id: svc,
        resource_id: c,
        starts_at: at('2026-12-21', '11:00'),
      }),
      E,
    );
    const still = await ok(await get(viewer, `/v1/bookings/${existing.bookingId}`), 200);
    expect(still).toMatchObject({ status: 'booked', version: 1 });
    expect(
      (
        await ok(
          await get(
            viewer,
            `/v1/bookings?location_id=${locUnite}&from=${encodeURIComponent(at('2026-12-21', '00:00'))}&to=${encodeURIComponent(at('2026-12-22', '00:00'))}`,
          ),
          200,
        )
      ).data,
    ).toHaveLength(1);
  });
});

describe('who may do what, and what another tenant sees', () => {
  it('no right anywhere is 403; a viewer reads and cannot write; a manager of another Location cannot tell', async () => {
    const c = await chair();
    const day = '2026-12-22';
    const b = await made({ starts_at: at(day, '09:00'), resource_ids: [c] });
    await problem(await get(nobody, `/v1/bookings/${b.id}`), 'forbidden');
    await problem(
      await get(
        nobody,
        `/v1/bookings?from=${encodeURIComponent(at(day, '00:00'))}&to=${encodeURIComponent(at(day, '23:00'))}`,
      ),
      'forbidden',
    );
    await problem(await book(nobody, { starts_at: at(day, '10:00'), resource_ids: [c] }), 'forbidden');
    await problem(await book(viewer, { starts_at: at(day, '10:00'), resource_ids: [c] }), 'forbidden');
    await problem(await post(viewer, `/v1/bookings/${b.id}/cancel`, { reason: 'x' }), 'forbidden');
    // `scoped` holds both rights at the second Location only: this booking (first Location) is unknown to them
    const bodies = new Map<string, Set<string>>();
    const probe = async (label: string, res: Response) => {
      expect(res.status, label).toBe(404);
      bodies.set(label, (bodies.get(label) ?? new Set()).add(await res.text()));
    };
    for (const [cookie, id] of [
      [scoped, b.id],
      [adminB, b.id],
      [front, uuidv7()],
      [front, 'not-an-id'],
    ] as const) {
      await probe('GET', await get(cookie, `/v1/bookings/${id}`));
      await probe('cancel', await post(cookie, `/v1/bookings/${id}/cancel`, { reason: 'x' }));
      await probe(
        'reschedule',
        await post(cookie, `/v1/bookings/${id}/reschedule`, { starts_at: at(day, '12:00') }),
      );
      await probe('attendee', await post(cookie, `/v1/bookings/${id}/attendees`, { contact_id: uuidv7() }));
      await probe(
        'confirm',
        await post(cookie, `/v1/bookings/${id}/attendees/${uuidv7()}/confirm`, undefined),
      );
    }
    for (const [label, set] of bodies) expect(set.size, label).toBe(1);
    // creating at a Location the caller cannot see, or another tenant's, is the same 404
    const makeAt = async (cookie: string, location: string) => {
      const res = await send('POST', cookie, '/v1/bookings', {
        location_id: location,
        service_id: svc,
        starts_at: at(day, '10:00'),
        resource_ids: [c],
      });
      expect(res.status).toBe(404);
      return res.text();
    };
    const hidden = [await makeAt(scoped, loc), await makeAt(adminB, loc), await makeAt(front, uuidv7())];
    expect(new Set(hidden).size).toBe(1);
    // the list of a scoped caller holds only their Location
    const mine = await ok(
      await get(
        scoped,
        `/v1/bookings?from=${encodeURIComponent(at(day, '00:00'))}&to=${encodeURIComponent(at(day, '23:00'))}`,
      ),
      200,
    );
    expect(mine.data).toEqual([]);
    expect(
      (
        await get(
          scoped,
          `/v1/bookings?location_id=${loc}&from=${encodeURIComponent(at(day, '00:00'))}&to=${encodeURIComponent(at(day, '23:00'))}`,
        )
      ).status,
    ).toBe(404);
  });
});

describe('slot holds', () => {
  const hold = (cookie: string, c: string, day: string, hhmm: string) =>
    post(cookie, '/v1/slot-reservations', {
      location_id: loc,
      service_id: svc,
      resource_id: c,
      starts_at: at(day, hhmm),
    });
  it('a hold lasts 10 minutes, blocks the slot for the search and for bookings, and frees on release or lapse', async () => {
    const c = await chair();
    const day = '2026-12-23';
    const res = await hold(front, c, day, '09:00');
    const h = await ok(res, 201);
    validate('SlotReservation', h);
    expect(new Date(h.expires_at).getTime() - clock.now().getTime()).toBe(10 * 60_000);
    expect(await search(c, day)).not.toContain(utc(day, '09:00'));
    await problem(await book(front, { starts_at: at(day, '09:00'), resource_ids: [c] }), 'slot_conflict');
    await problem(await hold(front, c, day, '09:15'), 'slot_conflict');
    expect((await ok(await post(front, `/v1/slot-reservations/${h.id}/release`, undefined), 200)).id).toBe(
      h.id,
    );
    expect(await search(c, day)).toContain(utc(day, '09:00'));
    // releasing again changes nothing
    await ok(await post(front, `/v1/slot-reservations/${h.id}/release`, undefined), 200);
    // a lapsed hold stops counting even before the expiry item has run
    const h2 = await ok(await hold(front, c, day, '11:00'), 201);
    clock.advance(11 * 60_000);
    expect(await search(c, day)).toContain(utc(day, '11:00'));
    await ok(await book(front, { starts_at: at(day, '11:00'), resource_ids: [c] }), 201);
    expect(h2.id).toBeTruthy();
  });
  it('a hold must be an offered slot; rights and tenants as for bookings', async () => {
    const c = await chair();
    const day = '2026-12-24';
    await refused(await hold(front, c, day, '18:00'), 'slot_not_available');
    await problem(await hold(viewer, c, day, '09:00'), 'forbidden');
    const h = await ok(await hold(front, c, day, '09:00'), 201);
    const bodies = new Set<string>();
    for (const [cookie, id] of [
      [adminB, h.id],
      [front, uuidv7()],
      [front, 'nope'],
    ] as const) {
      const res = await post(cookie, `/v1/slot-reservations/${id}/release`, undefined);
      expect(res.status).toBe(404);
      bodies.add(await res.text());
    }
    expect(bodies.size).toBe(1);
    // a manager of another Location cannot release a hold on a chair of this one
    expect((await post(scoped, `/v1/slot-reservations/${h.id}/release`, undefined)).status).toBe(404);
  });
});

describe('idempotency, feed and audit', () => {
  it('the same key replays one booking; a different body is 422; no key is 400', async () => {
    const c = await chair();
    const key = uuidv7();
    const body = { starts_at: at('2026-12-28', '09:00'), resource_ids: [c] };
    const first = await book(front, body, { 'idempotency-key': key });
    const replay = await book(front, body, { 'idempotency-key': key });
    expect(first.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect((await replay.json()).id).toBe((await first.json()).id);
    const rows = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.booking_resource').select('id').where('resource_id', '=', c).execute(),
    );
    expect(rows).toHaveLength(1);
    await problem(
      await book(front, { ...body, starts_at: at('2026-12-28', '10:00') }, { 'idempotency-key': key }),
      'idempotency_key_reused',
    );
    const nokey = await fetch(`${api.base}/v1/bookings`, {
      method: 'POST',
      headers: { ...withSession(front).headers, 'content-type': 'application/json' },
      body: JSON.stringify({ location_id: loc, service_id: svc, ...body }),
    });
    await problem(nokey, 'idempotency_key_required');
  });
  it('writes leave change entries (entity booking) and audit rows with ids, versions and codes only', async () => {
    const c = await chair();
    const day = '2026-12-29';
    const b = await made({ starts_at: at(day, '09:00'), resource_ids: [c], overbook: undefined });
    await ok(await post(front, `/v1/bookings/${b.id}/reschedule`, { starts_at: at(day, '10:00') }), 200);
    await ok(await post(front, `/v1/bookings/${b.id}/cancel`, { reason: 'Synthetic secret reason' }), 200);
    const { feed, audits } = await t.db.withTenant(A.tenantId, async ({ db }) => ({
      feed: await db
        .selectFrom('platform.change_entry')
        .select(['entity_type', 'entity_version', 'op'])
        .where('entity_id', '=', b.id)
        .orderBy('entity_version')
        .execute(),
      audits: await db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('entity_id', '=', b.id)
        .execute(),
    }));
    expect(feed.map((f) => [f.entity_type, Number(f.entity_version), f.op])).toEqual([
      ['booking', 1, 'created'],
      ['booking', 2, 'updated'],
      ['booking', 3, 'updated'],
    ]);
    expect(audits.map((a) => a.action).sort()).toEqual([
      'booking.cancelled',
      'booking.created',
      'booking.rescheduled',
    ]);
    expect(JSON.stringify(audits)).not.toContain('secret');
  });
});

describe('audit follow-ups (isolation-auditor, M2-06)', () => {
  it('an overbooked booking cannot be moved (it would skip the constraint and the permission)', async () => {
    const c = await chair();
    const day = '2026-12-30';
    await made({ starts_at: at(day, '09:00'), resource_ids: [c] });
    const over = await made(
      { starts_at: at(day, '09:00'), resource_ids: [c], overbook: { reason: 'walk-in' } },
      overbooker,
    );
    // moving to the same time changes nothing (200); every real move is refused
    expect(
      (await post(front, `/v1/bookings/${over.id}/reschedule`, { starts_at: at(day, '09:00') })).status,
    ).toBe(200);
    for (const to of ['12:00', '09:15'])
      await refused(
        await post(front, `/v1/bookings/${over.id}/reschedule`, { starts_at: at(day, to) }),
        'overbooked_cannot_move',
      );
    // nothing moved, and the flag still protects nothing it should not: a normal booking cannot land on the freed time
    const still = await ok(await get(front, `/v1/bookings/${over.id}`), 200);
    expect(still).toMatchObject({ version: 1, starts_at: utc(day, '09:00') });
  });
  it('adding an attendee waits for a Contact merge or erasure that holds the Contact (FOR SHARE)', async () => {
    const c = await chair();
    const p = await contact();
    const b = await made({ starts_at: at('2026-12-31', '09:00'), resource_ids: [c], service_id: groupSvc });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const holder = t.db.withTenant(A.tenantId, async ({ db }) => {
      await db.selectFrom('contact.contact').select('id').where('id', '=', p).forUpdate().execute();
      await gate;
    });
    await new Promise((r) => setTimeout(r, 200));
    let settled = false;
    const req = post(front, `/v1/bookings/${b.id}/attendees`, { contact_id: p }).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(settled, 'the write must wait for the lock holder').toBe(false);
    release();
    await holder;
    expect((await req).status).toBe(201);
  });
  it('a reschedule of a booking whose resource no longer works at the Location is 400, not 404', async () => {
    const c = await chair();
    const day = '2027-01-04';
    const b = await made({ starts_at: at(day, '09:00'), resource_ids: [c] });
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db.deleteFrom('platform.resource_working_hours').where('resource_id', '=', c).execute(),
    );
    await refused(
      await post(front, `/v1/bookings/${b.id}/reschedule`, { starts_at: at(day, '10:00') }),
      'slot_not_available',
    );
  });
});

describe('who cancelled: the attendee cancellation reason (M6-04a)', () => {
  const urlOf = (bookingId: string, attendeeId: string) =>
    `/v1/bookings/${bookingId}/attendees/${attendeeId}/cancel`;
  const seat = (b: Json, id: string): Json => b.attendees.find((a: Json) => a.id === id);

  it('an attendee cancel with a reason_code stores it on that attendee; the read returns it, and a caller who cannot see the Contact reads null', async () => {
    const c = await chair();
    const [p1, p2] = [await contact(), await contact()] as string[];
    const b = await made({
      starts_at: at('2027-01-05', '09:00'),
      resource_ids: [c],
      service_id: groupSvc,
      contact_ids: [p1, p2],
    });
    const [a1, a2] = b.attendees.map((a: Json) => a.id) as string[];
    const gone = await ok(await post(front, urlOf(b.id, a1 as string), { reason_code: 'clinic' }), 200);
    validate('BookingAttendance', gone);
    const detail = await ok(await get(front, `/v1/bookings/${b.id}`), 200);
    validate('BookingDetail', detail);
    expect(seat(detail, a1 as string)).toMatchObject({ status: 'cancelled', cancel_reason_code: 'clinic' });
    expect(seat(detail, a2 as string)).toMatchObject({ status: 'booked', cancel_reason_code: null });
    expect(detail.status).toBe('booked');
    // the reason belongs to a person: a caller without the right to see Contacts sees the seat, not why it was given up
    const noContacts = await member(A.tenantId, ['bookings.view'], 'reason-blind');
    const blind = await ok(await get(noContacts, `/v1/bookings/${b.id}`), 200);
    expect(seat(blind, a1 as string)).toMatchObject({
      contact_id: null,
      status: 'cancelled',
      cancel_reason_code: null,
    });
    // the audit row carries no reason text and no code beyond what the action says
    const audits = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.audit_log').select('data').where('entity_id', '=', b.id).execute(),
    );
    expect(JSON.stringify(audits)).not.toContain('clinic');
  });

  it('cancelling the whole booking with a reason_code gives it to the seats that cancel; no code leaves them null', async () => {
    const c = await chair();
    const p = await contact();
    const withCode = await made({
      starts_at: at('2027-01-06', '09:00'),
      resource_ids: [c],
      contact_ids: [p],
    });
    const done = await ok(
      await post(front, `/v1/bookings/${withCode.id}/cancel`, {
        reason: 'Synthetic: closed',
        reason_code: 'patient',
      }),
      200,
    );
    validate('Booking', done);
    const after = await ok(await get(front, `/v1/bookings/${withCode.id}`), 200);
    expect(after.attendees.map((a: Json) => a.cancel_reason_code)).toEqual(['patient']);
    const plain = await made({
      starts_at: at('2027-01-06', '11:00'),
      resource_ids: [c],
      contact_ids: [await contact()],
    });
    await ok(await post(front, `/v1/bookings/${plain.id}/cancel`, { reason: 'Synthetic: closed' }), 200);
    const plainAfter = await ok(await get(front, `/v1/bookings/${plain.id}`), 200);
    expect(plainAfter.attendees.map((a: Json) => a.cancel_reason_code)).toEqual([null]);
  });

  it('an unknown code is a 400 and stores nothing; `rebooked` is not a code a caller may send', async () => {
    const c = await chair();
    const [p1, p2] = [await contact(), await contact()] as string[];
    const b = await made({
      starts_at: at('2027-01-07', '09:00'),
      resource_ids: [c],
      service_id: groupSvc,
      contact_ids: [p1, p2],
    });
    const a1 = b.attendees[0].id as string;
    for (const bad of ['rebooked', 'whim', '', 7]) {
      await problem(await post(front, urlOf(b.id, a1), { reason_code: bad }), 'bad_request');
      await problem(
        await post(front, `/v1/bookings/${b.id}/cancel`, { reason: 'Synthetic', reason_code: bad }),
        'bad_request',
      );
    }
    const detail = await ok(await get(front, `/v1/bookings/${b.id}`), 200);
    expect(detail.status).toBe('booked');
    expect(detail.attendees.map((a: Json) => [a.status, a.cancel_reason_code])).toEqual([
      ['booked', null],
      ['booked', null],
    ]);
  });

  it('a seat that is no longer cancelled never shows a leftover code; a cancelled seat in the same booking still does', async () => {
    const c = await chair();
    const [p1, p2] = [await contact(), await contact()] as string[];
    const b = await made({
      starts_at: at('2027-01-09', '09:00'),
      resource_ids: [c],
      service_id: groupSvc,
      contact_ids: [p1, p2],
    });
    const [a1, a2] = b.attendees.map((a: Json) => a.id) as string[];
    await ok(await post(front, urlOf(b.id, a1 as string), { reason_code: 'patient' }), 200);
    // The stale state is written directly: an older release's writer brings a person back without touching the code.
    await t.db.withTenant(A.tenantId, async (tx) => {
      await sql`update platform.booking_attendee set status = 'booked', cancel_reason_code = 'patient' where id = ${a1}`.execute(
        tx.db,
      );
    });
    await ok(await post(front, urlOf(b.id, a2 as string), { reason_code: 'clinic' }), 200);
    const detail = await ok(await get(front, `/v1/bookings/${b.id}`), 200);
    validate('BookingDetail', detail);
    expect(seat(detail, a1 as string)).toMatchObject({ status: 'booked', cancel_reason_code: null });
    expect(seat(detail, a2 as string)).toMatchObject({ status: 'cancelled', cancel_reason_code: 'clinic' });
  });

  it("another tenant's attendee answers 404 and is not changed; the other tenant can still cancel its own with a code", async () => {
    const c = await chair();
    const [p1, p2] = [await contact(), await contact()] as string[];
    const mine = await made({
      starts_at: at('2027-01-08', '09:00'),
      resource_ids: [c],
      service_id: groupSvc,
      contact_ids: [p1, p2],
    });
    const mineSeat = mine.attendees[0].id as string;
    // tenant B's own group booking, written directly (B has no chairs or hours of its own in this file)
    const theirs = await t.db.withTenant(B.tenantId, async ({ db }) => {
      const loc = B.locationIds[0] as string;
      const s = await db
        .insertInto('platform.booking_service')
        .values({ name: 'B Group', duration_minutes: 30, group_capacity: 2, updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow();
      const b = await db
        .insertInto('platform.booking')
        .values({
          location_id: loc,
          service_id: s.id,
          starts_at: new Date(utc('2027-01-08', '09:00')),
          ends_at: new Date(utc('2027-01-08', '09:30')),
          capacity: 2,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const ids: string[] = [];
      for (const n of ['One', 'Two']) {
        const ct = await db
          .insertInto('contact.contact')
          .values({
            name: `Synthetic B ${n}`,
            location_id: loc,
            created_at: new Date(),
            updated_at: new Date(),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        const a = await db
          .insertInto('platform.booking_attendee')
          .values({ booking_id: b.id, contact_id: ct.id, updated_at: new Date() })
          .returning('id')
          .executeTakeFirstOrThrow();
        ids.push(a.id);
      }
      return { bookingId: b.id, seats: ids };
    });
    // B cannot reach A's attendee, whatever the booking id it names: one 404, the same as an unknown id
    const bodies = new Set<string>();
    for (const [bookingId, attendeeId] of [
      [mine.id, mineSeat],
      [theirs.bookingId, mineSeat],
      [mine.id, uuidv7()],
    ] as const) {
      const res = await post(adminB, urlOf(bookingId, attendeeId), { reason_code: 'patient' });
      expect(res.status).toBe(404);
      bodies.add(await res.text());
    }
    expect(bodies.size).toBe(1);
    const untouched = await ok(await get(front, `/v1/bookings/${mine.id}`), 200);
    expect(seat(untouched, mineSeat)).toMatchObject({ status: 'booked', cancel_reason_code: null });
    // the control: B's own attendee works for B, with its code, and A cannot touch it
    expect(
      (await post(front, urlOf(theirs.bookingId, theirs.seats[0] as string), { reason_code: 'patient' }))
        .status,
    ).toBe(404);
    const own = await ok(
      await post(adminB, urlOf(theirs.bookingId, theirs.seats[0] as string), { reason_code: 'clinic' }),
      200,
    );
    expect(own.status).toBe('cancelled');
    const ownDetail = await ok(await get(adminB, `/v1/bookings/${theirs.bookingId}`), 200);
    expect(seat(ownDetail, theirs.seats[0] as string)).toMatchObject({
      status: 'cancelled',
      cancel_reason_code: 'clinic',
    });
  });
});
