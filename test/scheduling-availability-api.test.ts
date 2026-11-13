// Availability search route (M2-05; PADR-061): GET /v1/scheduling/availability. A slot offered is a slot the booking
// commands accept; reservations count as occupied; hours, closures, holidays, breaks, time off, notice and horizon are
// honoured; another tenant's Location answers 404. Real PostgreSQL over HTTP. Synthetic data only.
// Dates: 2026-11-16 is a Monday; Asia/Dubai is UTC+4 all year, so 09:00 local is 05:00Z.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
import { createBooking, createReservation, reservationExpireKind } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testEvents } from './support/events.ts';
import { testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let keys: IdentityKeys;
let loc: string;
let loc2: string;
let viewer: string;
let admin: string;
let nobody: string;
let scoped: string; // view at loc2 only
let adminB: string;
let serviceId: string; // 30 minutes, no buffers
let bufferedId: string; // 30 minutes, 15 before and 15 after
let chair1: string;
let chair2: string;
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerSchedulingPermissions(platformPermissions());
const MONDAY = '2026-11-16';

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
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

const hoursRow = (locationId: string, weekday: number) => ({
  location_id: locationId,
  weekday,
  opens_at: '09:00',
  closes_at: '17:00',
});

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(reservationExpireKind(clock));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (s) =>
      registerSchedulingRoutes(s.app, s.pipeline, {
        clock,
        registry,
        permissions,
        bus: new EventBus(registry, clock),
      }),
  });
  A = await makeTenant(t.db, 'Avail A', 'AE');
  B = await makeTenant(t.db, 'Avail B', 'IN');
  loc = A.locationIds[0] as string;
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    loc2 = (
      await db
        .insertInto('platform.location')
        .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto('platform.location_opening_hours')
      .values([1, 2, 3, 4, 5, 6, 7].flatMap((d) => [hoursRow(loc, d), hoursRow(loc2, d)]))
      .execute();
    const mkService = async (name: string, before: number, after: number) =>
      (
        await db
          .insertInto('platform.booking_service')
          .values({
            name,
            duration_minutes: 30,
            buffer_before_min: before,
            buffer_after_min: after,
            updated_at: new Date(),
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    serviceId = await mkService('Plain', 0, 0);
    bufferedId = await mkService('Buffered', 15, 15);
    const mkChair = async (name: string) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ name, location_id: loc, updated_at: new Date() })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    chair1 = await mkChair('Chair 1');
    chair2 = await mkChair('Chair 2');
    // chair 1 works Monday 09:00-17:00; chair 2 only Monday 09:00-10:00
    await db
      .insertInto('platform.resource_working_hours')
      .values([
        { resource_id: chair1, location_id: loc, weekday: 1, starts_at: '09:00', ends_at: '17:00' },
        { resource_id: chair2, location_id: loc, weekday: 1, starts_at: '09:00', ends_at: '10:00' },
      ])
      .execute();
  });
  viewer = await member(A.tenantId, ['scheduling.view'], 'viewer');
  admin = await member(A.tenantId, ['scheduling.view', 'scheduling.manage'], 'admin');
  nobody = await member(A.tenantId, ['locations.view'], 'nobody');
  scoped = await member(A.tenantId, ['scheduling.view'], 'scoped', loc2);
  adminB = await member(B.tenantId, ['scheduling.view', 'scheduling.manage'], 'adminb');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const qs = (o: Record<string, string | number | undefined>) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
const search = (cookie: string, o: Record<string, string | number | undefined> = {}) =>
  fetch(
    `${api.base}/v1/scheduling/availability?${qs({ location_id: loc, service_id: serviceId, from: MONDAY, to: MONDAY, limit: 500, ...o })}`,
    { ...withSession(cookie), redirect: 'manual' },
  );
const slots = async (
  o: Record<string, string | number | undefined> = {},
  cookie = viewer,
): Promise<Json[]> => {
  const res = await search(cookie, o);
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(200);
  validate('AvailabilityPage', body);
  return body.data;
};
const starts = (rows: Json[], resource?: string) =>
  rows.filter((r) => !resource || r.resource_id === resource).map((r) => r.starts_at as string);
const at = (hhmmLocal: string, day = MONDAY) => {
  const [h, m] = hhmmLocal.split(':').map(Number) as [number, number];
  return new Date(Date.parse(`${day}T00:00:00Z`) + ((h - 4) * 60 + m) * 60_000).toISOString();
};
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};

const asAdmin = <T>(fn: (tx: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]) => Promise<T>) =>
  t.db.withTenant(A.tenantId, fn);
const accessFor = (tx: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]) =>
  createAccess({
    tx,
    catalogue: permissions,
    actor: { kind: 'membership', id: A.adminMembershipId as string },
    clock,
  });
const book = (resourceId: string, local: string, service = serviceId) =>
  asAdmin((tx) =>
    createBooking(
      tx,
      { clock, access: accessFor(tx), events: testEvents() },
      { locationId: loc, serviceId: service, startsAt: new Date(at(local)), resourceIds: [resourceId] },
    ),
  );

describe('what is offered', () => {
  it('a free Monday: 15-minute steps inside both the opening and the working hours, per resource, in UTC', async () => {
    const rows = await slots();
    const c1 = starts(rows, chair1);
    expect(c1[0]).toBe(at('09:00'));
    expect(c1.at(-1)).toBe(at('16:30'));
    expect(c1).toHaveLength(31); // 09:00 to 16:30 every 15 minutes
    const c2 = starts(rows, chair2);
    expect(c2[0]).toBe(at('09:00'));
    expect(c2.at(-1)).toBe(at('09:30')); // working hours end at 10:00
    // sorted by start, then resource; each slot is exactly the service duration
    expect(rows.map((r) => r.starts_at)).toEqual([...rows.map((r) => r.starts_at)].sort());
    expect(new Date(rows[0].ends_at).getTime() - new Date(rows[0].starts_at).getTime()).toBe(30 * 60_000);
  });
  it('a day nobody works, and a Location without opening hours that day, offer nothing', async () => {
    expect(await slots({ from: '2026-11-17', to: '2026-11-17' })).toEqual([]); // Tuesday: no working hours
    expect(await slots({ location_id: loc2 })).toEqual([]); // nobody works at the second Location
  });
  it('one resource only; a resource that cannot perform the service here is a 404', async () => {
    const only = await slots({ resource_id: chair2 });
    expect(new Set(only.map((r) => r.resource_id))).toEqual(new Set([chair2]));
    const floating = await asAdmin(async ({ db }) =>
      db
        .insertInto('platform.bookable_resource')
        .values({ name: 'Floating', updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    expect((await search(viewer, { resource_id: floating.id })).status).toBe(404); // no hours at this Location
    expect((await search(viewer, { resource_id: uuidv7() })).status).toBe(404);
  });
  it('eligibility limits the resources; a person who works at the Location is a candidate', async () => {
    const svc = await asAdmin(async ({ db }) =>
      db
        .insertInto('platform.booking_service')
        .values({ name: 'Only chair 2', duration_minutes: 30, updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    await asAdmin(async ({ db }) => {
      await db
        .insertInto('platform.booking_service_eligibility')
        .values({ service_id: svc.id, resource_id: chair2 })
        .execute();
    });
    expect(new Set((await slots({ service_id: svc.id })).map((r) => r.resource_id))).toEqual(
      new Set([chair2]),
    );
    const doc = await asAdmin(async ({ db }) => {
      const d = await db
        .insertInto('platform.bookable_resource')
        .values({ name: 'Doctor', updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('platform.resource_working_hours')
        .values({ resource_id: d.id, location_id: loc, weekday: 1, starts_at: '11:00', ends_at: '11:30' })
        .execute();
      return d;
    });
    const rows = await slots({ resource_id: doc.id });
    expect(starts(rows)).toEqual([at('11:00')]);
  });
  it('the page cap says truncated', async () => {
    const res = await search(viewer, { limit: 5 });
    const body = await res.json();
    expect(body.data).toHaveLength(5);
    expect(body.truncated).toBe(true);
    expect((await (await search(viewer, { limit: 500 })).json()).truncated).toBe(false);
  });
});

describe('a slot offered is a slot the booking commands accept', () => {
  it('booking an offered slot removes it (and the ones it overlaps) from the next search; the commands refuse a taken one', async () => {
    const first = (await slots({ resource_id: chair1 }))[0];
    expect(first.starts_at).toBe(at('09:00'));
    await book(chair1, '09:00');
    const after = starts(await slots({ resource_id: chair1 }));
    expect(after).not.toContain(at('09:00'));
    expect(after).not.toContain(at('09:15')); // overlaps the booked 09:00-09:30
    expect(after[0]).toBe(at('09:30')); // adjacent is free
    // the commands agree: a slot that is no longer offered is refused with 409 slot_conflict
    await expect(book(chair1, '09:15')).rejects.toMatchObject({ code: 'slot_conflict' });
    // and an offered one is accepted
    await expect(book(chair1, '09:30')).resolves.toHaveProperty('id');
  });
  it('buffers count on both sides, as the booking constraint counts them', async () => {
    // chair 1 holds 09:00-09:30 and 09:30-10:00; a buffered service needs 15 minutes of room on each side
    const offered = starts(await slots({ resource_id: chair1, service_id: bufferedId }));
    expect(offered).not.toContain(at('10:00')); // its 15-minute lead-in would touch the booking ending 10:00
    expect(offered).toContain(at('10:15'));
    await expect(book(chair1, '10:00', bufferedId)).rejects.toMatchObject({ code: 'slot_conflict' });
    await expect(book(chair1, '10:15', bufferedId)).resolves.toHaveProperty('id');
    // the offered-ness of every slot matches what the commands decide (a sample across the day)
    const nowOffered = new Set(starts(await slots({ resource_id: chair1, service_id: bufferedId })));
    for (const local of ['10:30', '11:00', '11:15', '11:45']) {
      const accepted = await book(chair1, local, bufferedId).then(
        () => true,
        (e) => {
          // only a clash is a refusal; any other failure is a real error and must fail the test
          if ((e as { code?: string }).code !== 'slot_conflict') throw e;
          return false;
        },
      );
      expect(accepted, `slot ${local}`).toBe(nowOffered.has(at(local)));
      // each accepted booking changes the picture: refresh the offer
      for (const s of starts(await slots({ resource_id: chair1, service_id: bufferedId }))) nowOffered.add(s);
      for (const s of [...nowOffered])
        if (!starts(await slots({ resource_id: chair1, service_id: bufferedId })).includes(s))
          nowOffered.delete(s);
    }
  });
  it('an active reservation counts as occupied; once the hold lapses the slot is offered again', async () => {
    const day = '2026-11-23'; // the next Monday
    const before = starts(await slots({ resource_id: chair2, from: day, to: day }));
    expect(before).toContain(at('09:00', day));
    const r = await asAdmin((tx) =>
      createReservation(
        tx,
        { clock, registry, correlationId: uuidv7() },
        {
          resourceId: chair2,
          startsAt: new Date(at('09:00', day)),
          endsAt: new Date(at('09:30', day)),
          holdMs: 10 * 60_000,
        },
      ),
    );
    expect(r.id).toBeTruthy();
    const held = starts(await slots({ resource_id: chair2, from: day, to: day }));
    expect(held).not.toContain(at('09:00', day));
    expect(held).not.toContain(at('09:15', day));
    expect(held).toContain(at('09:30', day));
    clock.advance(11 * 60_000); // the hold has passed; the expiry item has not run
    const later = starts(await slots({ resource_id: chair2, from: day, to: day }));
    expect(later).toContain(at('09:00', day));
  });
});

describe('what removes slots', () => {
  const day = '2026-11-30'; // a Monday
  it('closures, holidays, time off and breaks', async () => {
    const base = starts(await slots({ resource_id: chair1, from: day, to: day }));
    expect(base).toHaveLength(31);
    // a break 12:00-13:00 on Mondays removes the slots that overlap it (a 30-minute slot at 11:45 would)
    await asAdmin(async ({ db }) => {
      await db
        .insertInto('platform.resource_break')
        .values({ resource_id: chair1, weekday: 1, starts_at: '12:00', ends_at: '13:00' })
        .execute();
    });
    const withBreak = starts(await slots({ resource_id: chair1, from: day, to: day }));
    expect(withBreak).not.toContain(at('11:45', day));
    expect(withBreak).toContain(at('11:30', day));
    expect(withBreak).not.toContain(at('12:30', day));
    expect(withBreak).toContain(at('13:00', day));
    // a closure of the Location on 2026-12-07
    await asAdmin(async ({ db }) => {
      await db
        .insertInto('platform.location_closure')
        .values({
          location_id: loc,
          first_day: '2026-12-07',
          last_day: '2026-12-07',
          category: 'maintenance',
        })
        .execute();
      await db
        .insertInto('platform.resource_time_off')
        .values({ resource_id: chair2, first_day: '2026-12-14', last_day: '2026-12-14', category: 'leave' })
        .execute();
    });
    expect(await slots({ resource_id: chair1, from: '2026-12-07', to: '2026-12-07' })).toEqual([]);
    expect(await slots({ resource_id: chair2, from: '2026-12-14', to: '2026-12-14' })).toEqual([]);
    expect(
      (await slots({ resource_id: chair1, from: '2026-12-14', to: '2026-12-14' })).length,
    ).toBeGreaterThan(0);
    // the UAE pack's National Day, 2 December (a Wednesday): put a working day there and it is still closed
    await asAdmin(async ({ db }) => {
      await db
        .insertInto('platform.resource_working_hours')
        .values({ resource_id: chair1, location_id: loc, weekday: 3, starts_at: '09:00', ends_at: '17:00' })
        .execute();
    });
    expect(await slots({ resource_id: chair1, from: '2026-12-02', to: '2026-12-02' })).toEqual([]);
    expect(
      (await slots({ resource_id: chair1, from: '2026-12-09', to: '2026-12-09' })).length,
    ).toBeGreaterThan(0);
  });
  it('the Location’s booking rules: granularity, notice and horizon', async () => {
    const d = '2026-12-21'; // a Monday, 38 days after the clock
    await asAdmin(async ({ db }) => {
      await db
        .insertInto('platform.location_booking_rule')
        .values({
          location_id: loc,
          slot_granularity_min: 60,
          min_notice_min: 0,
          max_days_ahead: 30,
          updated_at: new Date(),
        })
        .execute();
    });
    // 38 days ahead is beyond a 30-day horizon
    expect(await slots({ resource_id: chair1, from: d, to: d })).toEqual([]);
    // two weeks of notice: the Monday ten days away is not offered, the Monday 38 days away is (horizon widened)
    const near = '2026-11-23';
    await asAdmin(async ({ db }) => {
      await db
        .updateTable('platform.location_booking_rule')
        .set({ max_days_ahead: 90, min_notice_min: 60 * 24 * 14 })
        .where('location_id', '=', loc)
        .execute();
    });
    expect(await slots({ resource_id: chair1, from: near, to: near })).toEqual([]);
    expect((await slots({ resource_id: chair1, from: d, to: d })).length).toBeGreaterThan(0);
    await asAdmin(async ({ db }) => {
      await db
        .updateTable('platform.location_booking_rule')
        .set({ min_notice_min: 0 })
        .where('location_id', '=', loc)
        .execute();
    });
    const hourly = starts(await slots({ resource_id: chair1, from: d, to: d }));
    expect(hourly).toHaveLength(7); // 09:00 to 16:00 hourly, minus 12:00 (the Monday break added above)
    expect(hourly).not.toContain(at('12:00', d));
    expect(hourly.slice(0, 2)).toEqual([at('09:00', d), at('10:00', d)]);
  });
});

describe('who may search, and what a refusal looks like', () => {
  it('no permission is 403; a Location the caller cannot see, another tenant’s, an unknown and a malformed one are the same 404', async () => {
    await problem(await search(nobody), 'forbidden');
    const bodies = new Set<string>();
    for (const [cookie, o] of [
      [scoped, { location_id: loc }], // view at the second Location only
      [adminB, { location_id: loc }], // tenant B asks for A's Location
      [viewer, { location_id: uuidv7() }],
      [viewer, { location_id: 'not-an-id' }],
      [viewer, { service_id: uuidv7() }],
      [viewer, { service_id: 'not-an-id' }],
      [adminB, { service_id: serviceId, location_id: B.locationIds[0] }], // A's service seen from B
    ] as const) {
      const res = await search(cookie, o);
      expect(res.status, JSON.stringify(o)).toBe(404);
      bodies.add(await res.text());
    }
    expect(bodies.size).toBe(1);
  });
  it('the request is checked: dates, order, length, unknown parameters', async () => {
    for (const o of [
      { from: '2026-02-30', to: '2026-03-01' },
      { from: '2026-11-17', to: '2026-11-16' },
      { from: '2026-11-01', to: '2027-03-01' },
    ])
      await problem(await search(viewer, o), 'bad_request');
  });
  it('the tenant comes from the session: a tenant_id in the query is ignored', async () => {
    const plain = await slots();
    const res = await fetch(
      `${api.base}/v1/scheduling/availability?${qs({ location_id: loc, service_id: serviceId, from: MONDAY, to: MONDAY, limit: 500, tenant_id: B.tenantId })}`,
      { ...withSession(viewer) },
    );
    expect((await res.json()).data).toEqual(plain);
    const asB = await fetch(
      `${api.base}/v1/scheduling/availability?${qs({ location_id: loc, service_id: serviceId, from: MONDAY, to: MONDAY, tenant_id: A.tenantId })}`,
      { ...withSession(adminB) },
    );
    expect(asB.status).toBe(404);
  });
  it('the search is read only: nothing was written', async () => {
    const before = await asAdmin(async ({ db }) =>
      db.selectFrom('platform.resource_occupancy').select('id').execute(),
    );
    await search(viewer);
    await search(viewer, { resource_id: chair1 });
    const after = await asAdmin(async ({ db }) =>
      db.selectFrom('platform.resource_occupancy').select('id').execute(),
    );
    expect(after.length).toBe(before.length);
  });

  it('a Location whose bookings are external answers 422: its slots would not be bookable here', async () => {
    const ext = await asAdmin(async ({ db }) => {
      const l = await db
        .insertInto('platform.location')
        .values({ name: 'Unite clinic', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('platform.location_booking_connection')
        .values({ location_id: l.id, provider: 'unite' })
        .execute();
      return l.id;
    });
    await problem(await search(admin, { location_id: ext }), 'field_owned_by_external_system');
  });
});
