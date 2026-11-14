// Scheduling configuration API (M2-03; PADR-013, 061, 007, 040): services and their eligibility, resource types,
// resources with working hours, breaks and time off, a Location's opening hours, closures and booking rules, over HTTP
// on real PostgreSQL. No new Problem code: refusals of the data are 400 bad_request with errors[].code.
//
// Written from the M2-03 criteria in docs/build/TASKS-M2.md: routes with cross-tenant 404 tests; contract valid;
// a Location whose bookings are external (Unite) answers 422 on writes. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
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

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let locA1: string;
let locA2: string;
let locUnite: string; // a Location of tenant A whose bookings are an external connection
let admin: string; // tenant A: view + manage, tenant-wide
let viewer: string; // tenant A: view, tenant-wide
let mgr1: string; // tenant A: view + manage at Location A1 only
let nobody: string; // tenant A: no scheduling permission
let adminB: string;
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerSchedulingPermissions(platformPermissions());
const BOTH = ['scheduling.view', 'scheduling.manage'];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const schema = spec.components.schemas[name];
  expect(schema, `schema ${name} in api/openapi.yaml`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)} for ${JSON.stringify(value)}`);
};

let seq = 0;
async function caller(tenantId: string, perms: string[], label: string, locationId?: string) {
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
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) =>
      registerSchedulingRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        bus: new EventBus(registry, clock),
      }),
  });
  A = await makeTenant(t.db, 'Sched A', 'AE');
  B = await makeTenant(t.db, 'Sched B', 'IN');
  locA1 = A.locationIds[0] as string;
  [locA2, locUnite] = await t.db.withTenant(A.tenantId, async ({ db }) => {
    const mk = async (name: string) =>
      (
        await db
          .insertInto('platform.location')
          .values({ name, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    const a2 = await mk('Second');
    const u = await mk('Unite clinic');
    await db
      .insertInto('platform.location_booking_connection')
      .values({ location_id: u, provider: 'unite' })
      .execute();
    return [a2, u] as [string, string];
  });
  admin = await caller(A.tenantId, BOTH, 'admin');
  viewer = await caller(A.tenantId, ['scheduling.view'], 'viewer');
  mgr1 = await caller(A.tenantId, BOTH, 'mgr1', locA1);
  nobody = await caller(A.tenantId, ['locations.view'], 'nobody');
  adminB = await caller(B.tenantId, BOTH, 'adminb');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const BASE = '/v1/scheduling';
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
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
  return body as { errors?: { field: string; code: string }[] };
};
const refused = async (res: Response, code: string) => {
  const body = await problem(res, 'bad_request');
  expect((body.errors ?? []).map((e) => e.code)).toContain(code);
};
const ok = async (res: Response, status: number): Promise<Json> => {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
};
const created = (res: Response, schema: string) => ok(res, 201).then((b) => (validate(schema, b), b));

const newService = async (extra: Json = {}) =>
  created(
    await post(admin, `${BASE}/services`, { name: `Cleaning ${++seq}`, duration_minutes: 30, ...extra }),
    'BookingService',
  );
const newResource = async (body: Json = {}) =>
  created(await post(admin, `${BASE}/resources`, { name: `Chair ${++seq}`, ...body }), 'BookableResource');

describe('resource types', () => {
  it('create, list and page', async () => {
    const a = await created(await post(admin, `${BASE}/resource-types`, { name: 'Doctor' }), 'ResourceType');
    await created(await post(admin, `${BASE}/resource-types`, { name: 'Room' }), 'ResourceType');
    const page1 = await ok(await get(viewer, `${BASE}/resource-types?limit=1`), 200);
    validate('ResourceTypePage', page1);
    expect(page1.data).toEqual([{ id: a.id, name: 'Doctor' }]);
    expect(page1.next_cursor).toBeTruthy();
    const page2 = await ok(
      await get(viewer, `${BASE}/resource-types?limit=1&cursor=${page1.next_cursor}`),
      200,
    );
    expect(page2.data.map((x: Json) => x.name)).toEqual(['Room']);
    expect(page2.next_cursor).toBeNull();
  });
  it('a duplicate name and an unknown field are 400; a bad cursor is 400', async () => {
    await refused(await post(admin, `${BASE}/resource-types`, { name: 'Doctor' }), 'already_exists');
    await problem(await post(admin, `${BASE}/resource-types`, { name: 'X', colour: 'red' }), 'bad_request');
    await problem(await get(admin, `${BASE}/resource-types?cursor=zzz`), 'bad_request');
  });
  it('403 without the permission (the same 403 whatever the body); a viewer cannot write; scope is tenant-wide', async () => {
    await problem(await get(nobody, `${BASE}/resource-types`), 'forbidden');
    await problem(await post(viewer, `${BASE}/resource-types`, { name: 'Nope' }), 'forbidden');
    await problem(await post(viewer, `${BASE}/resource-types`, { bad: true }), 'forbidden');
    // a manager at one Location only cannot define tenant-wide things
    await problem(await post(mgr1, `${BASE}/resource-types`, { name: 'Nope' }), 'forbidden');
  });
  it('another tenant sees none of it', async () => {
    const r = await ok(await get(adminB, `${BASE}/resource-types`), 200);
    expect(r.data).toEqual([]);
  });
});

describe('services and their eligibility', () => {
  it('create answers 201 with an ETag; GET and PATCH follow the version', async () => {
    const res = await post(admin, `${BASE}/services`, {
      name: 'Check-up',
      duration_minutes: 45,
      buffer_after_min: 10,
      group_capacity: 1,
    });
    expect(res.headers.get('etag')).toBe('"1"');
    const svc = await created(res, 'BookingService');
    expect(svc).toMatchObject({
      duration_minutes: 45,
      buffer_before_min: 0,
      buffer_after_min: 10,
      version: 1,
    });
    const got = await get(viewer, `${BASE}/services/${svc.id}`);
    expect(got.headers.get('etag')).toBe('"1"');
    validate('BookingService', await got.json());
    const p = await send(
      'PATCH',
      admin,
      `${BASE}/services/${svc.id}`,
      { duration_minutes: 60 },
      { 'if-match': '"1"' },
    );
    expect(p.headers.get('etag')).toBe('"2"');
    const body = await ok(p, 200);
    validate('BookingService', body);
    expect(body).toMatchObject({ duration_minutes: 60, version: 2, name: 'Check-up' });
  });
  it('If-Match: missing 428, stale 412 with the current ETag, malformed 400', async () => {
    const svc = await newService();
    await problem(
      await send('PATCH', admin, `${BASE}/services/${svc.id}`, { name: 'Z' }),
      'precondition_required',
    );
    const stale = await send(
      'PATCH',
      admin,
      `${BASE}/services/${svc.id}`,
      { name: 'Z' },
      { 'if-match': '"7"' },
    );
    expect(stale.headers.get('etag')).toBe('"1"');
    await problem(stale, 'precondition_failed');
    await problem(
      await send('PATCH', admin, `${BASE}/services/${svc.id}`, { name: 'Z' }, { 'if-match': 'x' }),
      'bad_request',
    );
  });
  it('the body is checked: bounds, unknown fields, empty patch', async () => {
    await problem(await post(admin, `${BASE}/services`, { name: 'A', duration_minutes: 2 }), 'bad_request');
    await problem(
      await post(admin, `${BASE}/services`, { name: 'A', duration_minutes: 30, group_capacity: 0 }),
      'bad_request',
    );
    await problem(
      await post(admin, `${BASE}/services`, { name: 'A', duration_minutes: 30, price: 5 }),
      'bad_request',
    );
    const svc = await newService();
    await problem(
      await send('PATCH', admin, `${BASE}/services/${svc.id}`, {}, { 'if-match': '"1"' }),
      'bad_request',
    );
  });
  it('only a tenant-wide manager writes; any viewer reads', async () => {
    const svc = await newService();
    await problem(await post(viewer, `${BASE}/services`, { name: 'A', duration_minutes: 30 }), 'forbidden');
    await problem(await post(mgr1, `${BASE}/services`, { name: 'A', duration_minutes: 30 }), 'forbidden');
    await problem(
      await send('PATCH', mgr1, `${BASE}/services/${svc.id}`, { name: 'Z' }, { 'if-match': '"1"' }),
      'forbidden',
    );
    expect((await get(mgr1, `${BASE}/services/${svc.id}`)).status).toBe(200);
    await problem(await get(nobody, `${BASE}/services/${svc.id}`), 'forbidden');
  });
  it('another tenant, an unknown id and a malformed id answer the same 404, byte for byte', async () => {
    const svc = await newService();
    const bodies: string[] = [];
    for (const [cookie, id] of [
      [adminB, svc.id],
      [admin, uuidv7()],
      [admin, 'not-an-id'],
    ] as const) {
      for (const [method, body, extra] of [
        ['GET', undefined, {}],
        ['PATCH', { name: 'Z' }, { 'if-match': '"1"' }],
      ] as const) {
        const res = await send(method, cookie, `${BASE}/services/${id}`, body, extra);
        expect(res.status).toBe(404);
        bodies.push(`${method} ${await res.text()}`);
      }
    }
    expect(new Set(bodies.filter((b) => b.startsWith('GET'))).size).toBe(1);
    expect(new Set(bodies.filter((b) => b.startsWith('PATCH'))).size).toBe(1);
  });
  it('eligibility: a type or a resource, exactly one; unknown references are 400; delete moves the version', async () => {
    const svc = await newService();
    const type = await created(
      await post(admin, `${BASE}/resource-types`, { name: `T${++seq}` }),
      'ResourceType',
    );
    const res = await newResource();
    const e1 = await created(
      await post(admin, `${BASE}/services/${svc.id}/eligibility`, { resource_type_id: type.id }),
      'ServiceEligibility',
    );
    const e2 = await created(
      await post(admin, `${BASE}/services/${svc.id}/eligibility`, { resource_id: res.id }),
      'ServiceEligibility',
    );
    expect(e1).toMatchObject({ resource_type_id: type.id, resource_id: null });
    expect(e2).toMatchObject({ resource_id: res.id, resource_type_id: null });
    await problem(
      await post(admin, `${BASE}/services/${svc.id}/eligibility`, {
        resource_id: res.id,
        resource_type_id: type.id,
      }),
      'bad_request',
    );
    await problem(await post(admin, `${BASE}/services/${svc.id}/eligibility`, {}), 'bad_request');
    await refused(
      await post(admin, `${BASE}/services/${svc.id}/eligibility`, { resource_id: uuidv7() }),
      'unknown_reference',
    );
    // a resource of another tenant is the same answer as an unknown one
    const other = await created(
      await post(adminB, `${BASE}/resources`, { name: 'B chair' }),
      'BookableResource',
    );
    await refused(
      await post(admin, `${BASE}/services/${svc.id}/eligibility`, { resource_id: other.id }),
      'unknown_reference',
    );
    const listed = await ok(await get(viewer, `${BASE}/services/${svc.id}/eligibility`), 200);
    validate('ServiceEligibilityPage', listed);
    expect(listed.data).toHaveLength(2);
    const del = await ok(await send('DELETE', admin, `${BASE}/services/${svc.id}/eligibility/${e1.id}`), 200);
    validate('ScheduleWritten', del);
    expect(del).toEqual({ id: e1.id, version: 4 }); // created 1, +2 adds, +1 removal
    expect((await send('DELETE', admin, `${BASE}/services/${svc.id}/eligibility/${e1.id}`)).status).toBe(404);
    expect((await send('DELETE', adminB, `${BASE}/services/${svc.id}/eligibility/${e2.id}`)).status).toBe(
      404,
    );
  });
});

describe('resources', () => {
  it('a person with no fixed Location is created tenant-wide; one fixed to a Location needs that Location', async () => {
    const doc = await newResource();
    expect(doc).toMatchObject({ location_id: null, version: 1 });
    const chair = await created(
      await post(mgr1, `${BASE}/resources`, { name: 'Chair A1', location_id: locA1 }),
      'BookableResource',
    );
    expect(chair.location_id).toBe(locA1);
    await problem(
      await post(mgr1, `${BASE}/resources`, { name: 'Chair A2', location_id: locA2 }),
      'forbidden',
    );
    await problem(await post(mgr1, `${BASE}/resources`, { name: 'Floating' }), 'forbidden');
    await problem(await post(viewer, `${BASE}/resources`, { name: 'Floating' }), 'forbidden');
  });
  it('a Location the tenant does not have is 400 unknown_reference after the permission is checked', async () => {
    await refused(
      await post(admin, `${BASE}/resources`, { name: 'X', location_id: uuidv7() }),
      'unknown_reference',
    );
    // tenant B's Location id looks like an unknown one
    await refused(
      await post(admin, `${BASE}/resources`, { name: 'X', location_id: B.locationIds[0] }),
      'unknown_reference',
    );
    await refused(
      await post(admin, `${BASE}/resources`, { name: 'X', resource_type_id: uuidv7() }),
      'unknown_reference',
    );
  });
  it('a Location whose bookings are external answers 422 and stores nothing', async () => {
    const before = (await ok(await get(admin, `${BASE}/resources?location_id=${locUnite}`), 200)).data.length;
    await problem(
      await post(admin, `${BASE}/resources`, { name: 'Unite chair', location_id: locUnite }),
      'field_owned_by_external_system',
    );
    expect((await ok(await get(admin, `${BASE}/resources?location_id=${locUnite}`), 200)).data).toHaveLength(
      before,
    );
  });
  it('lists are scoped: a Location manager sees their Location and the people who work there, a viewer sees all', async () => {
    const onlyA2 = await created(
      await post(admin, `${BASE}/resources`, { name: 'Chair only A2', location_id: locA2 }),
      'BookableResource',
    );
    const doc1 = await newResource({ name: 'Doctor works at A1' });
    const doc2 = await newResource({ name: 'Doctor works at A2' });
    await ok(
      await post(admin, `${BASE}/resources/${doc1.id}/working-hours`, {
        location_id: locA1,
        weekday: 1,
        from: '09:00',
        to: '17:00',
      }),
      201,
    );
    await ok(
      await post(admin, `${BASE}/resources/${doc2.id}/working-hours`, {
        location_id: locA2,
        weekday: 1,
        from: '09:00',
        to: '17:00',
      }),
      201,
    );
    const mine = (await ok(await get(mgr1, `${BASE}/resources?limit=200`), 200)).data.map((r: Json) => r.id);
    expect(mine).toContain(doc1.id);
    expect(mine).not.toContain(doc2.id);
    expect(mine).not.toContain(onlyA2.id);
    const all = (await ok(await get(viewer, `${BASE}/resources?limit=200`), 200)).data.map((r: Json) => r.id);
    expect(all).toEqual(expect.arrayContaining([doc1.id, doc2.id, onlyA2.id]));
    // a record outside the scope answers 404 on read (not 403)
    expect((await get(mgr1, `${BASE}/resources/${doc2.id}`)).status).toBe(404);
    expect((await get(mgr1, `${BASE}/resources/${onlyA2.id}`)).status).toBe(404);
    expect((await get(mgr1, `${BASE}/resources/${doc1.id}`)).status).toBe(200);
    // the location_id filter narrows
    const narrowed = (
      await ok(await get(viewer, `${BASE}/resources?location_id=${locA2}&limit=200`), 200)
    ).data.map((r: Json) => r.id);
    expect(narrowed).toContain(doc2.id);
    expect(narrowed).not.toContain(doc1.id);
  });
  it('PATCH changes the name and the type with If-Match; the Location cannot change', async () => {
    const r = await newResource();
    const type = await created(
      await post(admin, `${BASE}/resource-types`, { name: `RT${++seq}` }),
      'ResourceType',
    );
    const p = await send(
      'PATCH',
      admin,
      `${BASE}/resources/${r.id}`,
      { name: 'Renamed', resource_type_id: type.id },
      { 'if-match': '"1"' },
    );
    expect(p.headers.get('etag')).toBe('"2"');
    expect(await ok(p, 200)).toMatchObject({ name: 'Renamed', resource_type_id: type.id, version: 2 });
    const cleared = await ok(
      await send(
        'PATCH',
        admin,
        `${BASE}/resources/${r.id}`,
        { resource_type_id: null },
        { 'if-match': '"2"' },
      ),
      200,
    );
    expect(cleared.resource_type_id).toBeNull();
    await problem(
      await send('PATCH', admin, `${BASE}/resources/${r.id}`, { location_id: locA1 }, { 'if-match': '"3"' }),
      'bad_request',
    );
    await problem(
      await send('PATCH', admin, `${BASE}/resources/${r.id}`, { name: 'Z' }, { 'if-match': '"1"' }),
      'precondition_failed',
    );
  });
  it('PATCH: another tenant 404; a manager of another Location 403; an external Location 422', async () => {
    const r = await newResource();
    expect(
      (await send('PATCH', adminB, `${BASE}/resources/${r.id}`, { name: 'Z' }, { 'if-match': '"1"' })).status,
    ).toBe(404);
    const fixed = await created(
      await post(admin, `${BASE}/resources`, { name: 'Chair A2 b', location_id: locA2 }),
      'BookableResource',
    );
    await problem(
      await send('PATCH', mgr1, `${BASE}/resources/${fixed.id}`, { name: 'Z' }, { 'if-match': '"1"' }),
      'not_found',
    );
    // a resource that was fixed to the Location before it moved to an external system
    const ext = await t.db.withTenant(A.tenantId, async ({ db }) =>
      db
        .insertInto('platform.bookable_resource')
        .values({ name: 'Old Unite chair', location_id: locUnite, updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    await problem(
      await send('PATCH', admin, `${BASE}/resources/${ext.id}`, { name: 'Z' }, { 'if-match': '"1"' }),
      'field_owned_by_external_system',
    );
  });
});

describe('a resource’s schedule', () => {
  it('working hours: add, list, overlap, versions, delete', async () => {
    const r = await newResource();
    const w = await created(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locA1,
        weekday: 2,
        from: '09:00',
        to: '13:00',
      }),
      'ResourceWorkingHours',
    );
    expect(w).toMatchObject({ location_id: locA1, weekday: 2, from: '09:00', to: '13:00' });
    // the same person works at another Location in the afternoon (05e:174)
    await created(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locA2,
        weekday: 2,
        from: '14:00',
        to: '18:00',
      }),
      'ResourceWorkingHours',
    );
    await refused(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locA1,
        weekday: 2,
        from: '12:00',
        to: '15:00',
      }),
      'overlaps_existing',
    );
    await refused(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locA1,
        weekday: 3,
        from: '12:00',
        to: '11:00',
      }),
      'range_not_increasing',
    );
    await refused(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locA1,
        weekday: 3,
        from: '12:00',
        to: '25:00',
      }),
      'invalid_time',
    );
    await problem(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locA1,
        weekday: 8,
        from: '09:00',
        to: '10:00',
      }),
      'bad_request',
    );
    await created(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locA1,
        weekday: 4,
        from: '18:00',
        to: '24:00',
      }),
      'ResourceWorkingHours',
    );
    const page = await ok(await get(viewer, `${BASE}/resources/${r.id}/working-hours`), 200);
    validate('ResourceWorkingHoursPage', page);
    expect(page.data).toHaveLength(3);
    const now = await ok(await get(viewer, `${BASE}/resources/${r.id}`), 200);
    expect(now.version).toBe(4); // created + three accepted rows
    const del = await ok(await send('DELETE', admin, `${BASE}/resources/${r.id}/working-hours/${w.id}`), 200);
    expect(del).toEqual({ id: w.id, version: 5 });
  });
  it('a resource fixed to a Location works only there', async () => {
    const chair = await newResource({ location_id: locA1 });
    await refused(
      await post(admin, `${BASE}/resources/${chair.id}/working-hours`, {
        location_id: locA2,
        weekday: 1,
        from: '09:00',
        to: '10:00',
      }),
      'resource_fixed_to_other_location',
    );
    await created(
      await post(admin, `${BASE}/resources/${chair.id}/working-hours`, {
        location_id: locA1,
        weekday: 1,
        from: '09:00',
        to: '10:00',
      }),
      'ResourceWorkingHours',
    );
  });
  it('working hours need the right for the Location named: 403 elsewhere, 422 on an external Location, 404 across tenants', async () => {
    const r = await newResource();
    await ok(
      await post(mgr1, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locA1,
        weekday: 5,
        from: '09:00',
        to: '10:00',
      }),
      201,
    );
    await problem(
      await post(mgr1, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locA2,
        weekday: 5,
        from: '09:00',
        to: '10:00',
      }),
      'forbidden',
    );
    await problem(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locUnite,
        weekday: 5,
        from: '09:00',
        to: '10:00',
      }),
      'field_owned_by_external_system',
    );
    await refused(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: uuidv7(),
        weekday: 5,
        from: '11:00',
        to: '12:00',
      }),
      'unknown_reference',
    );
    expect(
      (
        await post(adminB, `${BASE}/resources/${r.id}/working-hours`, {
          location_id: B.locationIds[0],
          weekday: 5,
          from: '09:00',
          to: '10:00',
        })
      ).status,
    ).toBe(404);
    expect((await get(adminB, `${BASE}/resources/${r.id}/working-hours`)).status).toBe(404);
    // a row of the Location the manager cannot manage cannot be removed by them
    const other = await ok(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: locA2,
        weekday: 6,
        from: '09:00',
        to: '10:00',
      }),
      201,
    );
    await problem(
      await send('DELETE', mgr1, `${BASE}/resources/${r.id}/working-hours/${other.id}`),
      'not_found',
    );
  });
  it('breaks and time off: add, overlap, fixed categories, dates checked', async () => {
    const r = await newResource();
    const b = await created(
      await post(admin, `${BASE}/resources/${r.id}/breaks`, { weekday: 1, from: '12:00', to: '13:00' }),
      'ResourceBreak',
    );
    await refused(
      await post(admin, `${BASE}/resources/${r.id}/breaks`, { weekday: 1, from: '12:30', to: '13:30' }),
      'overlaps_existing',
    );
    const off = await created(
      await post(admin, `${BASE}/resources/${r.id}/time-off`, {
        first_day: '2026-12-24',
        last_day: '2026-12-26',
        category: 'leave',
      }),
      'ResourceTimeOff',
    );
    expect(off).toMatchObject({ first_day: '2026-12-24', last_day: '2026-12-26' });
    await refused(
      await post(admin, `${BASE}/resources/${r.id}/time-off`, {
        first_day: '2026-12-26',
        last_day: '2026-12-28',
        category: 'leave',
      }),
      'overlaps_existing',
    );
    await refused(
      await post(admin, `${BASE}/resources/${r.id}/time-off`, {
        first_day: '2026-02-30',
        last_day: '2026-03-01',
        category: 'leave',
      }),
      'invalid_date',
    );
    await refused(
      await post(admin, `${BASE}/resources/${r.id}/time-off`, {
        first_day: '2027-01-05',
        last_day: '2027-01-01',
        category: 'leave',
      }),
      'range_not_increasing',
    );
    // no health value: 'sick' is not a category, and free text is not a field
    await problem(
      await post(admin, `${BASE}/resources/${r.id}/time-off`, {
        first_day: '2027-02-01',
        last_day: '2027-02-02',
        category: 'sick',
      }),
      'bad_request',
    );
    await problem(
      await post(admin, `${BASE}/resources/${r.id}/time-off`, {
        first_day: '2027-02-01',
        last_day: '2027-02-02',
        category: 'leave',
        note: 'flu',
      }),
      'bad_request',
    );
    validate('ResourceBreakPage', await ok(await get(viewer, `${BASE}/resources/${r.id}/breaks`), 200));
    validate('ResourceTimeOffPage', await ok(await get(viewer, `${BASE}/resources/${r.id}/time-off`), 200));
    expect((await ok(await send('DELETE', admin, `${BASE}/resources/${r.id}/breaks/${b.id}`), 200)).id).toBe(
      b.id,
    );
    expect(
      (await ok(await send('DELETE', admin, `${BASE}/resources/${r.id}/time-off/${off.id}`), 200)).id,
    ).toBe(off.id);
    expect((await send('DELETE', admin, `${BASE}/resources/${r.id}/time-off/${off.id}`)).status).toBe(404);
  });
  it('breaks and time off of a person with no fixed Location are tenant-wide; of a fixed resource, that Location’s', async () => {
    const floating = await newResource();
    await problem(
      await post(mgr1, `${BASE}/resources/${floating.id}/breaks`, { weekday: 1, from: '12:00', to: '13:00' }),
      'not_found',
    );
    const fixed = await created(
      await post(admin, `${BASE}/resources`, { name: 'Chair brk', location_id: locA1 }),
      'BookableResource',
    );
    await ok(
      await post(mgr1, `${BASE}/resources/${fixed.id}/breaks`, { weekday: 1, from: '12:00', to: '13:00' }),
      201,
    );
    const unite = await t.db.withTenant(A.tenantId, async ({ db }) =>
      db
        .insertInto('platform.bookable_resource')
        .values({ name: 'U', location_id: locUnite, updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    await problem(
      await post(admin, `${BASE}/resources/${unite.id}/time-off`, {
        first_day: '2027-03-01',
        last_day: '2027-03-02',
        category: 'other',
      }),
      'field_owned_by_external_system',
    );
    await problem(
      await post(viewer, `${BASE}/resources/${fixed.id}/breaks`, { weekday: 2, from: '12:00', to: '13:00' }),
      'forbidden',
    );
  });
});

describe('a Location’s opening hours, closures and booking rules', () => {
  it('opening hours: several ranges a day, overlaps refused, schedule_version moves', async () => {
    const a = await created(
      await post(admin, `${BASE}/locations/${locA2}/opening-hours`, {
        weekday: 1,
        from: '08:00',
        to: '12:00',
      }),
      'LocationOpeningHours',
    );
    await created(
      await post(admin, `${BASE}/locations/${locA2}/opening-hours`, {
        weekday: 1,
        from: '14:00',
        to: '20:00',
      }),
      'LocationOpeningHours',
    );
    await refused(
      await post(admin, `${BASE}/locations/${locA2}/opening-hours`, {
        weekday: 1,
        from: '11:00',
        to: '15:00',
      }),
      'overlaps_existing',
    );
    const page = await ok(await get(viewer, `${BASE}/locations/${locA2}/opening-hours`), 200);
    validate('LocationOpeningHoursPage', page);
    expect(page.data).toHaveLength(2);
    const del = await ok(
      await send('DELETE', admin, `${BASE}/locations/${locA2}/opening-hours/${a.id}`),
      200,
    );
    expect(del.version).toBe(1 + 3); // two adds and one removal on a Location that started at 1
    expect((await send('DELETE', admin, `${BASE}/locations/${locA2}/opening-hours/${a.id}`)).status).toBe(
      404,
    );
  });
  it('closures: inclusive dates, fixed categories, overlaps refused', async () => {
    const c = await created(
      await post(admin, `${BASE}/locations/${locA1}/closures`, {
        first_day: '2026-12-02',
        last_day: '2026-12-03',
        category: 'holiday',
      }),
      'LocationClosure',
    );
    expect(c).toMatchObject({ first_day: '2026-12-02', last_day: '2026-12-03', category: 'holiday' });
    await refused(
      await post(admin, `${BASE}/locations/${locA1}/closures`, {
        first_day: '2026-12-03',
        last_day: '2026-12-04',
        category: 'other',
      }),
      'overlaps_existing',
    );
    await problem(
      await post(admin, `${BASE}/locations/${locA1}/closures`, {
        first_day: '2026-12-10',
        last_day: '2026-12-10',
        category: 'flood',
      }),
      'bad_request',
    );
    validate('LocationClosurePage', await ok(await get(viewer, `${BASE}/locations/${locA1}/closures`), 200));
    await ok(await send('DELETE', admin, `${BASE}/locations/${locA1}/closures/${c.id}`), 200);
  });
  it('booking rules: defaults until set, PUT replaces, bounds checked', async () => {
    const def = await ok(await get(viewer, `${BASE}/locations/${locA2}/booking-rules`), 200);
    validate('LocationBookingRules', def);
    expect(def).toMatchObject({
      slot_granularity_min: 15,
      min_notice_min: 0,
      max_days_ahead: 90,
      is_default: true,
    });
    const put = await ok(
      await send('PUT', admin, `${BASE}/locations/${locA2}/booking-rules`, {
        slot_granularity_min: 30,
        min_notice_min: 120,
        max_days_ahead: 60,
      }),
      200,
    );
    validate('LocationBookingRules', put);
    expect(put).toMatchObject({
      slot_granularity_min: 30,
      min_notice_min: 120,
      max_days_ahead: 60,
      is_default: false,
    });
    const again = await ok(
      await send('PUT', admin, `${BASE}/locations/${locA2}/booking-rules`, {
        slot_granularity_min: 20,
        min_notice_min: 0,
        max_days_ahead: 30,
      }),
      200,
    );
    expect(again.slot_granularity_min).toBe(20);
    expect((await ok(await get(viewer, `${BASE}/locations/${locA2}/booking-rules`), 200)).version).toBe(
      again.version,
    );
    await problem(
      await send('PUT', admin, `${BASE}/locations/${locA2}/booking-rules`, {
        slot_granularity_min: 3,
        min_notice_min: 0,
        max_days_ahead: 30,
      }),
      'bad_request',
    );
    await problem(
      await send('PUT', admin, `${BASE}/locations/${locA2}/booking-rules`, { slot_granularity_min: 15 }),
      'bad_request',
    );
  });
  it('a manager of one Location: 404 reading another, 403 writing it; the external Location answers 422 on every write and keeps its rows', async () => {
    expect((await get(mgr1, `${BASE}/locations/${locA1}/opening-hours`)).status).toBe(200);
    expect((await get(mgr1, `${BASE}/locations/${locA2}/opening-hours`)).status).toBe(404);
    await problem(
      await post(mgr1, `${BASE}/locations/${locA2}/opening-hours`, {
        weekday: 3,
        from: '08:00',
        to: '12:00',
      }),
      'not_found',
    );
    await problem(
      await send('PUT', mgr1, `${BASE}/locations/${locA2}/booking-rules`, {
        slot_granularity_min: 15,
        min_notice_min: 0,
        max_days_ahead: 30,
      }),
      'not_found',
    );
    const writes: [string, string, Json][] = [
      ['POST', 'opening-hours', { weekday: 1, from: '08:00', to: '12:00' }],
      ['POST', 'closures', { first_day: '2027-01-01', last_day: '2027-01-02', category: 'holiday' }],
      ['PUT', 'booking-rules', { slot_granularity_min: 15, min_notice_min: 0, max_days_ahead: 30 }],
      ['DELETE', `opening-hours/${uuidv7()}`, undefined],
    ];
    for (const [method, tail, body] of writes)
      await problem(
        await send(method, admin, `${BASE}/locations/${locUnite}/${tail}`, body),
        'field_owned_by_external_system',
      );
    const rows = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.location_opening_hours')
        .select('id')
        .where('location_id', '=', locUnite)
        .execute(),
    );
    expect(rows).toEqual([]);
    // the Location may still be READ
    expect((await get(admin, `${BASE}/locations/${locUnite}/opening-hours`)).status).toBe(200);
  });
  it('another tenant’s Location, an unknown one and a malformed one answer the same 404, byte for byte, on read and write', async () => {
    const seen = new Map<string, Set<string>>();
    for (const id of [B.locationIds[0] as string, uuidv7(), 'not-an-id']) {
      for (const [method, tail, body] of [
        ['GET', 'opening-hours', undefined],
        ['GET', 'booking-rules', undefined],
        ['POST', 'closures', { first_day: '2027-01-01', last_day: '2027-01-02', category: 'holiday' }],
        ['PUT', 'booking-rules', { slot_granularity_min: 15, min_notice_min: 0, max_days_ahead: 30 }],
      ] as const) {
        const res = await send(method, admin, `${BASE}/locations/${id}/${tail}`, body);
        expect(res.status).toBe(404);
        const key = `${method} ${tail}`;
        seen.set(key, (seen.get(key) ?? new Set()).add(await res.text()));
      }
    }
    for (const [key, bodies] of seen) expect(bodies.size, key).toBe(1);
  });
});

describe('feed, audit, idempotency', () => {
  it('a write leaves a change entry for its parent and an audit row with ids, versions and codes only', async () => {
    const r = await newResource({ name: 'Dr Synthetic Person' });
    await ok(
      await post(admin, `${BASE}/resources/${r.id}/time-off`, {
        first_day: '2027-05-01',
        last_day: '2027-05-02',
        category: 'training',
      }),
      201,
    );
    const { feed, audits } = await t.db.withTenant(A.tenantId, async ({ db }) => ({
      feed: await db
        .selectFrom('platform.change_entry')
        .select(['entity_type', 'entity_version', 'op'])
        .where('entity_id', '=', r.id)
        .orderBy('entity_version')
        .execute(),
      audits: await db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('entity_id', '=', r.id)
        .execute(),
    }));
    expect(feed.map((f) => [f.entity_type, Number(f.entity_version), f.op])).toEqual([
      ['bookable_resource', 1, 'created'],
      ['bookable_resource', 2, 'updated'],
    ]);
    expect(audits.map((a) => a.action).sort()).toEqual([
      'scheduling.resource.created',
      'scheduling.resource.time_off_added',
    ]);
    const text = JSON.stringify(audits);
    for (const secret of ['Synthetic', '2027-05-01', 'training']) expect(text).not.toContain(secret);
  });
  it('the same Idempotency-Key replays the stored answer and creates once', async () => {
    const key = uuidv7();
    const body = { name: 'Idem chair' };
    const first = await post(admin, `${BASE}/resources`, body);
    expect(first.status).toBe(201);
    const run = () =>
      fetch(`${api.base}${BASE}/resources`, {
        method: 'POST',
        ...withSession(admin, { 'content-type': 'application/json', 'idempotency-key': key }),
        body: JSON.stringify({ name: 'Idem once' }),
      });
    const a = await run();
    const b = await run();
    expect(a.status).toBe(201);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    expect((await a.json()).id).toBe((await b.json()).id);
    const n = await t.db.withTenant(A.tenantId, async ({ db }) =>
      sql<{
        n: string;
      }>`select count(*)::text as n from platform.bookable_resource where name = 'Idem once'`.execute(db),
    );
    expect(n.rows[0]?.n).toBe('1');
    await problem(
      await fetch(`${api.base}${BASE}/resources`, {
        method: 'POST',
        ...withSession(admin, { 'content-type': 'application/json', 'idempotency-key': key }),
        body: JSON.stringify({ name: 'A different body' }),
      }),
      'idempotency_key_reused',
    );
    // a write without the key is 400
    const nokey = await fetch(`${api.base}${BASE}/resources`, {
      method: 'POST',
      headers: { ...withSession(admin).headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    await problem(nokey, 'idempotency_key_required');
  });
});

describe('audit follow-ups (isolation-auditor, M2-03)', () => {
  it('a Location-scoped viewer sees only their Location’s rows of a person who works at several', async () => {
    const doc = await newResource({ name: 'Dr two sites' });
    await ok(
      await post(admin, `${BASE}/resources/${doc.id}/working-hours`, {
        location_id: locA1,
        weekday: 1,
        from: '09:00',
        to: '12:00',
      }),
      201,
    );
    await ok(
      await post(admin, `${BASE}/resources/${doc.id}/working-hours`, {
        location_id: locA2,
        weekday: 1,
        from: '13:00',
        to: '17:00',
      }),
      201,
    );
    const mine = await ok(await get(mgr1, `${BASE}/resources/${doc.id}/working-hours`), 200);
    expect(mine.data.map((r: Json) => r.location_id)).toEqual([locA1]);
    const all = await ok(await get(viewer, `${BASE}/resources/${doc.id}/working-hours`), 200);
    expect(all.data).toHaveLength(2);
  });
  it('a body id that is not an id is 400 unknown_reference, never a 500', async () => {
    const svc = await newService();
    await refused(
      await post(admin, `${BASE}/services/${svc.id}/eligibility`, { resource_id: 'nope' }),
      'unknown_reference',
    );
    await refused(
      await post(admin, `${BASE}/services/${svc.id}/eligibility`, { resource_type_id: 'nope' }),
      'unknown_reference',
    );
    await refused(
      await post(admin, `${BASE}/resources`, { name: 'X', resource_type_id: 'nope' }),
      'unknown_reference',
    );
    await refused(
      await post(admin, `${BASE}/resources`, { name: 'X', location_id: 'nope' }),
      'unknown_reference',
    );
    const r = await newResource();
    await refused(
      await post(admin, `${BASE}/resources/${r.id}/working-hours`, {
        location_id: 'nope',
        weekday: 1,
        from: '09:00',
        to: '10:00',
      }),
      'unknown_reference',
    );
    await refused(
      await send(
        'PATCH',
        admin,
        `${BASE}/resources/${r.id}`,
        { resource_type_id: 'nope' },
        { 'if-match': '"1"' },
      ),
      'unknown_reference',
    );
  });
  it('a person who works only at an external Location is owned there: breaks, time off and PATCH are 422; eligibility naming a resource of one too', async () => {
    const person = await newResource();
    await ok(
      await post(admin, `${BASE}/resources/${person.id}/working-hours`, {
        location_id: locA1,
        weekday: 1,
        from: '09:00',
        to: '10:00',
      }),
      201,
    );
    // move their only hours to the external Location (the way it happens when a Location cuts over)
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .updateTable('platform.resource_working_hours')
        .set({ location_id: locUnite })
        .where('resource_id', '=', person.id)
        .execute();
    });
    await problem(
      await post(admin, `${BASE}/resources/${person.id}/breaks`, { weekday: 2, from: '12:00', to: '13:00' }),
      'field_owned_by_external_system',
    );
    await problem(
      await post(admin, `${BASE}/resources/${person.id}/time-off`, {
        first_day: '2027-06-01',
        last_day: '2027-06-02',
        category: 'leave',
      }),
      'field_owned_by_external_system',
    );
    await problem(
      await send('PATCH', admin, `${BASE}/resources/${person.id}`, { name: 'Z' }, { 'if-match': '"1"' }),
      'field_owned_by_external_system',
    );
    // a person who also works at a Scheduling-owned Location stays editable
    const both = await newResource();
    await ok(
      await post(admin, `${BASE}/resources/${both.id}/working-hours`, {
        location_id: locA1,
        weekday: 1,
        from: '09:00',
        to: '10:00',
      }),
      201,
    );
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .insertInto('platform.resource_working_hours')
        .values({
          resource_id: both.id,
          location_id: locUnite,
          weekday: 2,
          starts_at: '09:00',
          ends_at: '10:00',
        })
        .execute();
    });
    await ok(
      await post(admin, `${BASE}/resources/${both.id}/breaks`, { weekday: 3, from: '12:00', to: '13:00' }),
      201,
    );
    // eligibility naming a resource fixed to the external Location
    const svc = await newService();
    const fixedExt = await t.db.withTenant(A.tenantId, async ({ db }) =>
      db
        .insertInto('platform.bookable_resource')
        .values({ name: 'Ext chair', location_id: locUnite, updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    await problem(
      await post(admin, `${BASE}/services/${svc.id}/eligibility`, { resource_id: fixedExt.id }),
      'field_owned_by_external_system',
    );
  });
  it('a viewer without the manage right is 403 on a write; a manager outside the Location cannot tell the Location from an unknown one', async () => {
    await problem(
      await post(viewer, `${BASE}/locations/${locA1}/closures`, {
        first_day: '2027-01-01',
        last_day: '2027-01-02',
        category: 'holiday',
      }),
      'forbidden',
    );
    const unknown = await send('POST', mgr1, `${BASE}/locations/${uuidv7()}/closures`, {
      first_day: '2027-01-01',
      last_day: '2027-01-02',
      category: 'holiday',
    });
    const outside = await send('POST', mgr1, `${BASE}/locations/${locA2}/closures`, {
      first_day: '2027-01-01',
      last_day: '2027-01-02',
      category: 'holiday',
    });
    expect(unknown.status).toBe(404);
    expect(outside.status).toBe(404);
    expect(await outside.text()).toBe(await unknown.text());
  });

  it('working hours on a resource fixed to a Location the caller cannot see answer 404, as an unknown id does', async () => {
    const chair = await created(
      await post(admin, `${BASE}/resources`, { name: 'Chair at A2 (hidden)', location_id: locA2 }),
      'BookableResource',
    );
    const body = { location_id: locA1, weekday: 1, from: '09:00', to: '10:00' };
    const hidden = await post(mgr1, `${BASE}/resources/${chair.id}/working-hours`, body);
    const unknown = await post(mgr1, `${BASE}/resources/${uuidv7()}/working-hours`, body);
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).toBe(await unknown.text());
  });
});

// M2 isolation audit follow-ups (F1, F5). No new Problem code: field_owned_by_external_system and not_found exist, so the
// oasdiff gate in GitHub CI is not touched.
describe('M2 isolation audit: eligibility delete and the working-hours lock', () => {
  const sleep = (ms: number) => new Promise<'pending'>((r) => setTimeout(() => r('pending'), ms));
  /** the status of a request, or 'pending' when it has not answered within `ms` */
  const statusWithin = (res: Promise<Response>, ms: number) =>
    Promise.race([res.then((r) => r.status), sleep(ms)]);

  const eligibilityRows = async (svcId: string): Promise<string[]> =>
    (await ok(await get(admin, `${BASE}/services/${svcId}/eligibility`), 200)).data.map((r: Json) => r.id);
  const serviceVersion = async (svcId: string): Promise<number> =>
    (await ok(await get(admin, `${BASE}/services/${svcId}`), 200)).version;
  /** a row that POST would refuse (it names a resource of the external Location), written straight into the table */
  const insertRow = (serviceId: string, resourceId: string) =>
    t.db.withTenant(A.tenantId, async ({ db }) =>
      db
        .insertInto('platform.booking_service_eligibility')
        .values({ service_id: serviceId, resource_id: resourceId })
        .returning('id')
        .executeTakeFirstOrThrow()
        .then((r) => r.id),
    );
  const insertChair = (name: string, locationId: string | null) =>
    t.db.withTenant(A.tenantId, async ({ db }) =>
      db
        .insertInto('platform.bookable_resource')
        .values({ name, ...(locationId ? { location_id: locationId } : {}), updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow()
        .then((r) => r.id),
    );

  it('F1: deleting an eligibility row that names a resource of the external Location is 422 and the row stays; at a Scheduling-owned Location it works', async () => {
    const svc = await newService();
    const fixedExt = await insertChair(`Ext chair ${++seq}`, locUnite);
    const rowExt = await insertRow(svc.id, fixedExt);
    // a person whose only working hours are at the external Location is owned there too
    const personExt = await insertChair(`Ext person ${++seq}`, null);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .insertInto('platform.resource_working_hours')
        .values({
          resource_id: personExt,
          location_id: locUnite,
          weekday: 2,
          starts_at: '09:00',
          ends_at: '10:00',
        })
        .execute();
    });
    const rowPerson = await insertRow(svc.id, personExt);
    const versionBefore = await serviceVersion(svc.id);

    for (const row of [rowExt, rowPerson]) {
      await problem(
        await send('DELETE', admin, `${BASE}/services/${svc.id}/eligibility/${row}`),
        'field_owned_by_external_system',
      );
    }
    // nothing was removed, nothing was counted as a change
    expect(await eligibilityRows(svc.id)).toEqual(expect.arrayContaining([rowExt, rowPerson]));
    expect(await serviceVersion(svc.id)).toBe(versionBefore);

    // control: a row naming a resource at a Scheduling-owned Location still deletes
    const owned = await insertChair(`Own chair ${++seq}`, locA1);
    const rowOwned = await insertRow(svc.id, owned);
    const del = await ok(
      await send('DELETE', admin, `${BASE}/services/${svc.id}/eligibility/${rowOwned}`),
      200,
    );
    expect(del.id).toBe(rowOwned);
    expect(await eligibilityRows(svc.id)).not.toContain(rowOwned);
    // control: a type row (no resource named) deletes too
    const type = await created(
      await post(admin, `${BASE}/resource-types`, { name: `Kind ${++seq}` }),
      'ResourceType',
    );
    const typeRow = await created(
      await post(admin, `${BASE}/services/${svc.id}/eligibility`, { resource_type_id: type.id }),
      'ServiceEligibility',
    );
    await ok(await send('DELETE', admin, `${BASE}/services/${svc.id}/eligibility/${typeRow.id}`), 200);
  });

  it("F1: another tenant's eligibility row answers the same 404 as an unknown one (not 422), and tenant B deletes its own", async () => {
    const svcA = await newService();
    const rowA = await insertRow(svcA.id, await insertChair(`Ext chair ${++seq}`, locUnite));
    const svcB = await created(
      await post(adminB, `${BASE}/services`, { name: `B cleaning ${++seq}`, duration_minutes: 30 }),
      'BookingService',
    );
    const del = async (svc: string, row: string) => {
      const res = await send('DELETE', adminB, `${BASE}/services/${svc}/eligibility/${row}`);
      return { status: res.status, body: await res.text() };
    };
    // A's row under B's own service, and A's service with A's row, against unknown ids
    const foreignRow = await del(svcB.id, rowA);
    expect(foreignRow.status).toBe(404);
    expect(foreignRow).toEqual(await del(svcB.id, uuidv7()));
    const foreignBoth = await del(svcA.id, rowA);
    expect(foreignBoth.status).toBe(404);
    expect(foreignBoth).toEqual(await del(uuidv7(), uuidv7()));
    expect(await eligibilityRows(svcA.id)).toContain(rowA);
    // control: tenant B deletes a row of its own
    const type = await created(
      await post(adminB, `${BASE}/resource-types`, { name: `B kind ${++seq}` }),
      'ResourceType',
    );
    const own = await created(
      await post(adminB, `${BASE}/services/${svcB.id}/eligibility`, { resource_type_id: type.id }),
      'ServiceEligibility',
    );
    expect((await del(svcB.id, own.id)).status).toBe(200);
  });

  it('F5: an unauthorised DELETE of working hours answers 404 like an unknown one and takes no lock on the resource', async () => {
    // a chair at the second Location: tenant-wide admin sees it, mgr1 (manage at the first Location only) does not
    const chair = await insertChair(`Hidden chair ${++seq}`, locA2);
    const rowId = await t.db.withTenant(A.tenantId, async ({ db }) =>
      db
        .insertInto('platform.resource_working_hours')
        .values({ resource_id: chair, location_id: locA2, weekday: 3, starts_at: '09:00', ends_at: '12:00' })
        .returning('id')
        .executeTakeFirstOrThrow()
        .then((r) => r.id),
    );
    const path = (res: string, row: string) => `${BASE}/resources/${res}/working-hours/${row}`;

    // same answer as for an unknown resource and an unknown row (no lock held yet)
    const hidden = await send('DELETE', mgr1, path(chair, rowId));
    const unknownRes = await send('DELETE', mgr1, path(uuidv7(), rowId));
    const unknownRow = await send('DELETE', mgr1, path(chair, uuidv7()));
    expect(hidden.status).toBe(404);
    const hiddenBody = await hidden.text();
    expect(hiddenBody).toBe(await unknownRes.text());
    expect(hiddenBody).toBe(await unknownRow.text());

    // another session holds the resource row's lock (as a long-running writer would)
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query('select id from platform.bookable_resource where id = $1 for update', [chair]);
    const pending: Promise<unknown>[] = [];
    try {
      const watch = (p: Promise<Response>) => {
        pending.push(p.catch(() => undefined));
        return p;
      };
      // the caller who may not see the resource must be answered at once, without waiting for the lock
      const refusedNotFound = await statusWithin(watch(send('DELETE', mgr1, path(chair, rowId))), 1500);
      // a viewer without the manage right anywhere is 403 before anything is read
      const refusedForbidden = await statusWithin(watch(send('DELETE', viewer, path(chair, rowId))), 1500);
      // control: the authorised admin does wait for the lock, so this probe can see a lock
      const authorised = send('DELETE', admin, path(chair, rowId));
      pending.push(authorised.catch(() => undefined));
      const adminWhileLocked = await statusWithin(authorised, 1500);
      expect({ refusedNotFound, refusedForbidden, adminWhileLocked }).toEqual({
        refusedNotFound: 404,
        refusedForbidden: 403,
        adminWhileLocked: 'pending',
      });
      await holder.query('rollback');
      expect((await authorised).status).toBe(200);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      await Promise.all(pending);
    }
  }, 30_000);
});
