// Overbooking report (M2-07; PADR-061, 05e:187): GET /v1/reports/overbooking lists the overbooked slots and seats that
// still stand, with the reason and who allowed each; it matches the bookings; no revenue; rights per Location; another
// tenant sees nothing. Real PostgreSQL over HTTP. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions, registerContactRoutes } from '../src/modules/contact/index.ts';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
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

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let keys: IdentityKeys;
let loc: string;
let loc2: string;
let overbooker: { cookie: string; id: string };
let reporter: string; // reports.view, tenant-wide
let scoped: string; // reports.view at loc2 only
let nobody: string;
let adminB: string;
let svc: string;
let groupSvc: string;
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerSchedulingPermissions(registerContactPermissions(platformPermissions()));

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
    return {
      id: m.membershipId,
      cookie: await makeSession(t.db, tenantId, m.membershipId, api.clock.now(), []),
    };
  }
  return {
    id: m.membershipId,
    cookie: await makeSession(t.db, tenantId, m.membershipId, api.clock.now(), perms),
  };
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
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
  A = await makeTenant(t.db, 'Report A', 'AE');
  B = await makeTenant(t.db, 'Report B', 'IN');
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
      .values(
        [1, 2, 3, 4, 5, 6, 7].flatMap((d) =>
          [loc, loc2].map((l) => ({ location_id: l, weekday: d, opens_at: '09:00', closes_at: '17:00' })),
        ),
      )
      .execute();
    const mk = async (name: string, cap: number) =>
      (
        await db
          .insertInto('platform.booking_service')
          .values({ name, duration_minutes: 30, group_capacity: cap, updated_at: new Date() })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    svc = await mk('Plain', 1);
    groupSvc = await mk('Group', 1);
  });
  overbooker = await member(
    A.tenantId,
    [
      'scheduling.view',
      'bookings.view',
      'bookings.manage',
      'scheduling.overbook',
      'contacts.view',
      'contacts.manage',
    ],
    'overbooker',
  );
  reporter = (await member(A.tenantId, ['reports.view'], 'reporter')).cookie;
  scoped = (await member(A.tenantId, ['reports.view'], 'scoped', loc2)).cookie;
  nobody = (await member(A.tenantId, ['bookings.view'], 'nobody')).cookie;
  adminB = (await member(B.tenantId, ['reports.view'], 'adminb')).cookie;
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const send = (method: string, cookie: string, path: string, body?: unknown) =>
  fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const get = (cookie: string, path: string) => fetch(`${api.base}${path}`, { ...withSession(cookie) });
const ok = async (res: Response, status: number): Promise<Json> => {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
};
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
  return b;
};
const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+04:00`;
const chair = async (locationId: string): Promise<string> =>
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
const contact = async () =>
  (
    await ok(
      await send('POST', overbooker.cookie, '/v1/contacts', {
        name: `Synthetic Person ${++seq}`,
        location_id: loc,
      }),
      201,
    )
  ).id as string;
const book = async (o: Json, locationId = loc, service = svc): Promise<Json> =>
  ok(
    await send('POST', overbooker.cookie, '/v1/bookings', {
      location_id: locationId,
      service_id: service,
      ...o,
    }),
    201,
  );
const report = (cookie: string, day: string, extra = '') =>
  get(
    cookie,
    `/v1/reports/overbooking?from=${encodeURIComponent(at(day, '00:00'))}&to=${encodeURIComponent(at(day, '23:59'))}${extra}`,
  );

describe('overbooking report', () => {
  it('lists an overbooked slot and an overbooked seat with reason and who allowed them, and not ordinary bookings', async () => {
    const day = '2026-12-14';
    const c1 = await chair(loc);
    const first = await book({ starts_at: at(day, '10:00'), resource_ids: [c1] });
    const over = await book({
      starts_at: at(day, '10:00'),
      resource_ids: [c1],
      overbook: { reason: 'walk-in Synthetic' },
    });
    const c2 = await chair(loc);
    const [p1, p2] = [await contact(), await contact()] as string[];
    const group = await book(
      { starts_at: at(day, '11:00'), resource_ids: [c2], contact_ids: [p1] },
      loc,
      groupSvc,
    );
    await ok(
      await send('POST', overbooker.cookie, `/v1/bookings/${group.id}/attendees`, {
        contact_id: p2,
        overbook: { reason: 'family Synthetic' },
      }),
      201,
    );
    const body = await ok(await report(reporter, day), 200);
    validate('OverbookingReport', body);
    expect(body.truncated).toBe(false);
    const byKind = Object.fromEntries(body.data.map((r: Json) => [r.kind, r]));
    expect(body.data).toHaveLength(2);
    expect(byKind.slot).toMatchObject({
      booking_id: over.id,
      location_id: loc,
      resource_id: c1,
      starts_at: new Date(at(day, '10:00')).toISOString(),
      reason: 'walk-in Synthetic',
      allowed_by: { actor_type: 'membership', actor_id: overbooker.id },
    });
    expect(byKind.seat).toMatchObject({
      booking_id: group.id,
      resource_id: null,
      reason: 'family Synthetic',
      allowed_by: { actor_type: 'membership', actor_id: overbooker.id },
    });
    expect(byKind.slot.allowed_at).toBeTruthy();
    // the ordinary bookings are not in it
    expect(body.data.map((r: Json) => r.booking_id)).not.toContain(first.id);
    // and there is no revenue anywhere
    expect(JSON.stringify(body)).not.toMatch(/revenue|amount|price/);
  });
  it('matches the bookings: every overbooked row in the tables is in the report, nothing else', async () => {
    const day = '2026-12-15';
    const c = await chair(loc);
    await book({ starts_at: at(day, '09:00'), resource_ids: [c] });
    await book({ starts_at: at(day, '09:00'), resource_ids: [c], overbook: { reason: 'one' } });
    await book({ starts_at: at(day, '09:00'), resource_ids: [c], overbook: { reason: 'two' } });
    const stored = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.resource_occupancy as o')
        .innerJoin('platform.booking_resource as br', 'br.id', 'o.booking_resource_id')
        .select(['br.booking_id', 'o.overbook_reason'])
        .where('o.resource_id', '=', c)
        .where('o.overbooked', '=', true)
        .where('o.active', '=', true)
        .execute(),
    );
    const body = await ok(await report(reporter, day, `&location_id=${loc}`), 200);
    expect(body.data.map((r: Json) => [r.booking_id, r.reason]).sort()).toEqual(
      stored.map((s) => [s.booking_id, s.overbook_reason]).sort(),
    );
    expect(body.data).toHaveLength(2);
  });
  it('a cancelled overbooked booking is no longer in it', async () => {
    const day = '2026-12-16';
    const c = await chair(loc);
    await book({ starts_at: at(day, '09:00'), resource_ids: [c] });
    const over = await book({
      starts_at: at(day, '09:00'),
      resource_ids: [c],
      overbook: { reason: 'will cancel' },
    });
    expect((await ok(await report(reporter, day), 200)).data).toHaveLength(1);
    await ok(
      await send('POST', overbooker.cookie, `/v1/bookings/${over.id}/cancel`, { reason: 'changed mind' }),
      200,
    );
    expect((await ok(await report(reporter, day), 200)).data).toEqual([]);
  });
  it('rights per Location: a reporter of one Location sees only it; a hidden Location is 404; none is 403; another tenant sees nothing', async () => {
    const day = '2026-12-17';
    for (const l of [loc, loc2]) {
      const c = await chair(l);
      await book({ starts_at: at(day, '09:00'), resource_ids: [c] }, l);
      await book(
        {
          starts_at: at(day, '09:00'),
          resource_ids: [c],
          overbook: { reason: `at ${l === loc ? 'one' : 'two'}` },
        },
        l,
      );
    }
    const all = await ok(await report(reporter, day), 200);
    expect(all.data.map((r: Json) => r.location_id).sort()).toEqual([loc, loc2].sort());
    const mine = await ok(await report(scoped, day), 200);
    expect(mine.data.map((r: Json) => r.location_id)).toEqual([loc2]);
    const hidden = await report(scoped, day, `&location_id=${loc}`);
    const unknown = await report(scoped, day, `&location_id=${uuidv7()}`);
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).toBe(await unknown.text());
    await problem(await report(nobody, day), 'forbidden');
    expect((await ok(await report(adminB, day), 200)).data).toEqual([]);
    expect((await report(adminB, day, `&location_id=${loc}`)).status).toBe(404);
  });
  it('the range is checked', async () => {
    const f = encodeURIComponent(at('2026-12-18', '00:00'));
    for (const q of [
      `from=${f}&to=${encodeURIComponent(at('2026-12-17', '00:00'))}`,
      `from=${f}&to=${encodeURIComponent(at('2027-04-01', '00:00'))}`,
      'from=2026-12-18T00:00:00&to=2026-12-19T00:00:00',
    ])
      await problem(await get(reporter, `/v1/reports/overbooking?${q}`), 'bad_request');
  });
});
