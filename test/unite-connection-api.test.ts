// Unite connection admin API (M3-05; PADR-079 decisions 7 and 10, PADR-015, 037, 061) over HTTP on real PostgreSQL:
// create a connection (credential to the secret store, never in a response or any table), list and read its health
// and bound Locations, rotate the credential, pause and resume, bind and unbind Locations (a planned cutover, never
// while live bookings exist in the system being left), and the visit-type and doctor maps.
//
// Written from the M3-05 criteria in docs/build/TASKS-M3.md: binding makes bookingSourceOfLocation external (the
// Scheduling routes answer 422 there); a second active binding is refused; a credential never appears in any
// response. Isolation: another tenant's, unknown and malformed ids answer the same 404 (status, headers and body).
// No new Problem code: refusals of the data are 400 bad_request with an errors[] code. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  registerIntegrationPermissions,
  registerIntegrationRoutes,
  registerUniteKinds,
} from '../src/modules/integration/index.ts';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
import { bookingSourceOfLocation } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { InMemorySecretStore, type SecretRef } from '../src/platform/secrets/index.ts';
import { firstDueAt } from '../src/platform/unite/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let t: TestDb;
let api: ApiHarness;
let bare: ApiHarness; // the same routes with no secret store configured
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let admin: string; // tenant A: integrations + scheduling + bookings, tenant-wide
let viewer: string; // tenant A: integrations.view only
let nobody: string; // tenant A: no integration permission
let adminB: string;
let locA1: string;
let locA2: string;
let locA3: string;
let locB: string;
const clock = new TestClock('2026-11-14T08:00:00Z');
const registry = new WorkRegistry();
const secrets = new InMemorySecretStore();
const permissions = registerIntegrationPermissions(registerSchedulingPermissions(platformPermissions()));
const ADMIN = [
  'integrations.view',
  'integrations.manage',
  'scheduling.view',
  'scheduling.manage',
  'bookings.view',
  'bookings.manage',
  'locations.view',
];
const BASE = '/v1/integrations/unite/connections';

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
async function caller(tenantId: string, perms: string[], label: string) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  return makeSession(t.db, tenantId, m.membershipId, clock.now(), perms);
}

const mkLocation = (tenantId: string, name: string) =>
  t.db.withTenant(tenantId, async ({ db }) =>
    db
      .insertInto('platform.location')
      .values({ name, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );

// The Postgres-side scan of erasure.test.ts: every row of every table, as text, holding one of the needles.
async function scan(needles: string[]): Promise<Record<string, number>> {
  const c = await t.raw('postgres');
  const tables = (
    await c.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  // binding enqueues the first poll of each window: the API's registry knows the kind (no secrets: nothing is called)
  registerUniteKinds(registry, { clock, bus: new EventBus(registry, clock) });
  const configure = (store: InMemorySecretStore | undefined) => (server: ApiServer) => {
    registerSchedulingRoutes(server.app, server.pipeline, {
      clock,
      registry,
      permissions,
      bus: new EventBus(registry, clock),
    });
    registerIntegrationRoutes(server.app, server.pipeline, {
      clock,
      registry,
      secrets: store,
      bus: new EventBus(registry, clock),
    });
  };
  api = await startApi(t.db, clock, { registry, permissions, configure: configure(secrets) });
  bare = await startApi(t.db, clock, { registry, permissions, configure: configure(undefined) });
  A = await makeTenant(t.db, 'Unite A', 'AE');
  B = await makeTenant(t.db, 'Unite B', 'IN');
  locA1 = A.locationIds[0] as string;
  locA2 = await mkLocation(A.tenantId, 'A second');
  locA3 = await mkLocation(A.tenantId, 'A third');
  locB = B.locationIds[0] as string;
  admin = await caller(A.tenantId, ADMIN, 'admin');
  viewer = await caller(A.tenantId, ['integrations.view'], 'viewer');
  nobody = await caller(A.tenantId, ['locations.view'], 'nobody');
  adminB = await caller(B.tenantId, ADMIN, 'adminb');
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await bare?.stop();
  await t?.dispose();
});

const req = (
  h: ApiHarness,
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  key: string = uuidv7(),
): Promise<Captured> =>
  capture(`${h.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': key }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (cookie: string, path: string) => req(api, 'GET', cookie, path);
const post = (cookie: string, path: string, body?: unknown, key?: string) =>
  req(api, 'POST', cookie, path, body, key);
const put = (cookie: string, path: string, body: unknown) => req(api, 'PUT', cookie, path, body);

const ok = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return JSON.parse(c.body);
};
const problem = (c: Captured, code: keyof typeof PROBLEMS) => {
  const body = JSON.parse(c.body);
  expect({ status: c.status, code: body.code }, c.body).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
  return body as { errors?: { field: string; code: string }[] };
};
const refused = (c: Captured, code: string) => {
  const body = problem(c, 'bad_request');
  expect((body.errors ?? []).map((e) => e.code)).toContain(code);
};

const appKeyOf = (n: number) => `zqk-test-key-${n}-${'x'.repeat(8)}`;
const appIdOf = (n: number) => `zqi-test-app-${n}`;
async function newConnection(cookie = admin, label = 'Clinic link'): Promise<Json> {
  const n = ++seq;
  const c = await post(cookie, BASE, {
    name: `${label} ${n}`,
    environment: 'sandbox',
    app_id: appIdOf(n),
    app_key: appKeyOf(n),
  });
  const body = ok(c, 201);
  validate('UniteConnection', body);
  return body;
}

const refOf = (tenantId: string, id: string) =>
  t.db.withTenant(tenantId, ({ db }) =>
    db
      .selectFrom('platform.unite_connection')
      .select('credential_ref')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
      .then((r) => r.credential_ref as SecretRef),
  );

const sourceOf = (tenantId: string, locationId: string) =>
  t.db.withTenant(tenantId, (tx) => bookingSourceOfLocation(tx, locationId));

async function serviceOf(tenantId: string): Promise<string> {
  return t.db.withTenant(tenantId, ({ db }) =>
    db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${++seq}`, duration_minutes: 30, updated_at: clock.now() })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );
}

/** A Scheduling booking at a Location, `startOffsetMin` from now; status booked unless cancelled. */
async function bookingAt(
  tenantId: string,
  locationId: string,
  startOffsetMin: number,
  status: 'booked' | 'cancelled' = 'booked',
): Promise<string> {
  const svc = await serviceOf(tenantId);
  const start = new Date(clock.now().getTime() + startOffsetMin * 60_000);
  return t.db.withTenant(tenantId, ({ db }) =>
    db
      .insertInto('platform.booking')
      .values({
        location_id: locationId,
        service_id: svc,
        starts_at: start,
        ends_at: new Date(start.getTime() + 30 * 60_000),
        capacity: 1,
        status,
        ...(status === 'cancelled' ? { cancel_reason: 'test' } : {}),
        updated_at: clock.now(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );
}

async function linkToUnite(tenantId: string, bookingId: string, connectionId: string, clinic: string) {
  await t.db.withTenant(tenantId, ({ db }) =>
    db
      .insertInto('platform.booking_external_link')
      .values({
        booking_id: bookingId,
        unite_connection_id: connectionId,
        clinic_id: clinic,
        appointment_id: `appt-${++seq}`,
        raw_start: '2026-11-20 10:00',
        raw_end: '2026-11-20 10:30',
        raw_status: 'AAC',
        fingerprint: `fp-${seq}`,
      })
      .execute(),
  );
}

const bind = (cookie: string, connId: string, locationId: string, clinic: string, extra: Json = {}) =>
  post(cookie, `${BASE}/${connId}/bind`, { location_id: locationId, external_clinic_id: clinic, ...extra });
const unbind = (cookie: string, connId: string, locationId: string, confirmed: unknown = true) =>
  post(cookie, `${BASE}/${connId}/unbind`, { location_id: locationId, cutover_confirmed: confirmed });

describe('create a connection', () => {
  it('201 with no credential in the response; the fallback service exists; the store holds the credential', async () => {
    const before = secrets.size;
    const n = ++seq;
    const c = await post(admin, BASE, {
      name: `Main clinic ${n}`,
      environment: 'production',
      app_id: appIdOf(n),
      app_key: appKeyOf(n),
    });
    const body = ok(c, 201);
    validate('UniteConnection', body);
    expect(body).toMatchObject({
      name: `Main clinic ${n}`,
      environment: 'production',
      state: 'active',
      health: 'healthy',
      version: 1,
    });
    for (const needle of [appIdOf(n), appKeyOf(n), 'sec_', 'credential'])
      expect(c.body).not.toContain(needle);
    expect(secrets.size).toBe(before + 1);
    // the stored value is the JSON the HTTP client reads (a test may reveal; src may not, test/secrets-boundary)
    const ref = await refOf(A.tenantId, body.id);
    expect(JSON.parse(await secrets.reveal(ref))).toEqual({ app_id: appIdOf(n), app_key: appKeyOf(n) });
    expect(secrets.refs(A.tenantId)).toContain(ref); // M12-06c: stored for this tenant
    // the one fallback service
    const svc = ok(await get(admin, `/v1/scheduling/services/${body.fallback_service_id}`), 200);
    expect(svc).toMatchObject({ name: `Unmapped visit type (Main clinic ${n})`, duration_minutes: 30 });
  });

  it('the app key and app id are in no row of any table; the reference is only on the connection row', async () => {
    const conn = await newConnection();
    const n = seq;
    // positive control: the scan finds what is there
    expect(await scan([conn.name])).toMatchObject({ 'platform.unite_connection': 1 });
    expect(await scan([appKeyOf(n), appIdOf(n)])).toEqual({});
    const ref = await refOf(A.tenantId, conn.id);
    expect(await scan([ref])).toEqual({ 'platform.unite_connection': 1 });
  });

  it('a duplicate name is 400 already_exists; a bad body is 400; an unknown field is 400', async () => {
    const conn = await newConnection();
    refused(
      await post(admin, BASE, { name: conn.name, environment: 'sandbox', app_id: 'a', app_key: 'b' }),
      'already_exists',
    );
    problem(
      await post(admin, BASE, { name: 'X', environment: 'staging', app_id: 'a', app_key: 'b' }),
      'bad_request',
    );
    problem(await post(admin, BASE, { name: 'X', environment: 'sandbox', app_id: 'a' }), 'bad_request');
    problem(
      await post(admin, BASE, { name: 'X', environment: 'sandbox', app_id: 'a', app_key: 'b', pin: '1' }),
      'bad_request',
    );
  });

  it('403 without integrations.manage (whatever the body), before anything is stored', async () => {
    const before = secrets.size;
    const body = { name: `Nope ${++seq}`, environment: 'sandbox', app_id: 'a', app_key: 'b' };
    problem(await post(viewer, BASE, body), 'forbidden');
    problem(await post(nobody, BASE, body), 'forbidden');
    problem(await post(viewer, BASE, { junk: true }), 'forbidden');
    problem(await get(nobody, BASE), 'forbidden');
    expect(secrets.size).toBe(before);
  });

  it('an idempotent replay returns the same answer and stores one secret and one connection', async () => {
    const key = uuidv7();
    const body = { name: `Replay ${++seq}`, environment: 'sandbox', app_id: 'rid', app_key: 'rkey-replay' };
    const first = await post(admin, BASE, body, key);
    const size = secrets.size;
    const again = await post(admin, BASE, body, key);
    expect(again.status).toBe(201);
    expect(JSON.parse(again.body)).toEqual(JSON.parse(first.body));
    expect(again.headers.find(([k]) => k === 'idempotent-replayed')?.[1]).toBe('true');
    expect(secrets.size).toBe(size);
    const named = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.unite_connection').select('id').where('name', '=', body.name).execute(),
    );
    expect(named).toHaveLength(1);
  });

  it('without a secret store: 503 and nothing stored', async () => {
    const name = `No store ${++seq}`;
    problem(
      await req(bare, 'POST', admin, BASE, { name, environment: 'sandbox', app_id: 'a', app_key: 'b' }),
      'database_unavailable',
    );
    const conn = await newConnection();
    problem(
      await req(bare, 'POST', admin, `${BASE}/${conn.id}/credentials`, { app_id: 'a', app_key: 'b' }),
      'database_unavailable',
    );
    const rows = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.unite_connection').select('id').where('name', '=', name).execute(),
    );
    expect(rows).toEqual([]);
  });

  it('the audit trail and the change feed carry the connection id and version only', async () => {
    const conn = await newConnection();
    const { audits, changes } = await t.db.withTenant(A.tenantId, async ({ db }) => ({
      audits: await db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('entity_id', '=', conn.id)
        .execute(),
      changes: await db
        .selectFrom('platform.change_entry')
        .select(['entity_type', 'op', 'entity_version'])
        .where('entity_id', '=', conn.id)
        .execute(),
    }));
    expect(audits).toEqual([{ action: 'integration.unite.connection_created', data: { version: 1 } }]);
    expect(changes.map((c) => ({ ...c, entity_version: Number(c.entity_version) }))).toEqual([
      { entity_type: 'unite_connection', op: 'created', entity_version: 1 },
    ]);
  });
});

describe('read, rotate, pause and resume', () => {
  it('list and detail never hold the credential; another tenant sees none of it', async () => {
    const conn = await newConnection();
    const list = ok(await get(viewer, `${BASE}?limit=200`), 200);
    validate('UniteConnectionPage', list);
    expect(list.data.map((c: Json) => c.id)).toContain(conn.id);
    const detail = ok(await get(viewer, `${BASE}/${conn.id}`), 200);
    validate('UniteConnectionDetail', detail);
    expect(detail.locations).toEqual([]);
    const listB = ok(await get(adminB, BASE), 200);
    expect(listB.data).toEqual([]);
    const page1 = ok(await get(viewer, `${BASE}?limit=1`), 200);
    expect(page1.data).toHaveLength(1);
    expect(page1.next_cursor).toBeTruthy();
    problem(await get(viewer, `${BASE}?cursor=zzz`), 'bad_request');
  });

  it('rotate replaces the value behind the same reference, moves the version, and leaves no trace in the tables', async () => {
    const conn = await newConnection();
    const ref = await refOf(A.tenantId, conn.id);
    const c = await post(admin, `${BASE}/${conn.id}/credentials`, {
      app_id: 'new-app',
      app_key: 'zqk-rotated-1',
    });
    const body = ok(c, 200);
    validate('UniteConnection', body);
    expect(body.version).toBe(2);
    expect(c.body).not.toContain('zqk-rotated-1');
    expect(await refOf(A.tenantId, conn.id)).toBe(ref);
    expect(JSON.parse(await secrets.reveal(ref))).toEqual({ app_id: 'new-app', app_key: 'zqk-rotated-1' });
    expect(await scan(['zqk-rotated-1', 'new-app'])).toEqual({});
    problem(await post(viewer, `${BASE}/${conn.id}/credentials`, { app_id: 'a', app_key: 'b' }), 'forbidden');
    problem(await post(admin, `${BASE}/${conn.id}/credentials`, { app_id: 'a' }), 'bad_request');
  });

  it("the vendor's first token is optional, stored with the credential, and in no response or row", async () => {
    const conn = await newConnection();
    const ref = await refOf(A.tenantId, conn.id);
    const c = await post(admin, `${BASE}/${conn.id}/credentials`, {
      app_id: 'app-with-token',
      app_key: 'zqk-with-token',
      initial_token: 'AT-zqk-first-token',
    });
    ok(c, 200);
    expect(c.body).not.toContain('AT-zqk-first-token');
    expect(JSON.parse(await secrets.reveal(ref))).toEqual({
      app_id: 'app-with-token',
      app_key: 'zqk-with-token',
      initial_token: 'AT-zqk-first-token',
    });
    expect(await scan(['AT-zqk-first-token'])).toEqual({});
  });

  it('pause sets health paused; resume sets it healthy with no failures', async () => {
    const conn = await newConnection();
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .updateTable('platform.unite_connection')
        .set({ consecutive_failures: 3 })
        .where('id', '=', conn.id)
        .execute(),
    );
    const paused = ok(await post(admin, `${BASE}/${conn.id}/pause`), 200);
    expect(paused).toMatchObject({ health: 'paused', version: 2 });
    const resumed = ok(await post(admin, `${BASE}/${conn.id}/resume`), 200);
    expect(resumed).toMatchObject({ health: 'healthy', consecutive_failures: 0, version: 3 });
    problem(await post(viewer, `${BASE}/${conn.id}/pause`), 'forbidden');
  });
});

describe('bind and unbind', () => {
  it('bind makes the Location external: Scheduling and Bookings writes answer 422 there, another Location still works', async () => {
    const conn = await newConnection();
    const loc = await mkLocation(A.tenantId, `Bound ${++seq}`);
    expect(await sourceOf(A.tenantId, loc)).toEqual({ kind: 'scheduling' });
    const c = await bind(admin, conn.id, loc, `clinic-${seq}`, { finance_clinic_id: `fin-${seq}` });
    const b = ok(c, 201);
    validate('UniteBinding', b);
    expect(b).toMatchObject({ connection_id: conn.id, location_id: loc, state: 'active' });
    expect(await sourceOf(A.tenantId, loc)).toEqual({ kind: 'external', connectionId: b.id });

    const hours = { weekday: 2, from: '09:00', to: '10:00' };
    problem(
      await post(admin, `/v1/scheduling/locations/${loc}/opening-hours`, hours),
      'field_owned_by_external_system',
    );
    problem(
      await post(admin, '/v1/bookings', {
        location_id: loc,
        service_id: uuidv7(),
        starts_at: '2026-11-20T10:00:00+04:00',
        resource_ids: [uuidv7()],
      }),
      'field_owned_by_external_system',
    );
    // control: an unbound Location of the same tenant still takes the same write
    ok(await post(admin, `/v1/scheduling/locations/${locA3}/opening-hours`, hours), 201);

    const detail = ok(await get(viewer, `${BASE}/${conn.id}`), 200);
    validate('UniteConnectionDetail', detail);
    expect(detail.locations).toEqual([b]);
    expect(detail.version).toBe(2);
  });

  it('bind creates the five polling windows of the Location, due at their first-due times, and one poll item each', async () => {
    const conn = await newConnection();
    const loc = await mkLocation(A.tenantId, `Windows ${++seq}`);
    ok(await bind(admin, conn.id, loc, `clinic-${seq}`), 201);
    const rows = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.unite_window_state')
        .select(['id', 'window_kind', 'next_due_at', 'unite_connection_id'])
        .where('location_id', '=', loc)
        .orderBy('window_kind')
        .execute(),
    );
    expect(rows.map((r) => r.window_kind)).toEqual(['far', 'near', 'nightly', 'recent', 'sweep']);
    for (const r of rows) {
      // first-due rule: now plus the window's own delay (the sweep waits half a day) plus a stable jitter
      expect(new Date(r.next_due_at).getTime()).toBe(firstDueAt(r.window_kind, clock.now(), loc).getTime());
      expect(r.unite_connection_id).toBe(conn.id);
    }
    // one ready poll item per window, naming the window row (ids only), due at the same time
    const items = await t.db.withTenant(
      A.tenantId,
      async ({ db }) =>
        (
          await sql<{ ref_id: string; not_before: Date; kind: string; state: string }>`
          select ref_id, not_before, kind, state from platform.work_item
           where kind = 'unite.poll' and ref_id = any(${rows.map((r) => r.id)}::uuid[])`.execute(db)
        ).rows,
    );
    expect(items).toHaveLength(5);
    for (const i of items) {
      expect(i.state).toBe('ready');
      const w = rows.find((r) => r.id === i.ref_id);
      expect(new Date(i.not_before).getTime()).toBe(new Date(w?.next_due_at as Date).getTime());
    }
  });

  it('a second active binding of one Location, or one clinic twice on a connection, is refused', async () => {
    const conn = await newConnection();
    const other = await newConnection();
    const loc = await mkLocation(A.tenantId, `Once ${++seq}`);
    const loc2 = await mkLocation(A.tenantId, `Twice ${++seq}`);
    const clinic = `clinic-${seq}`;
    ok(await bind(admin, conn.id, loc, clinic), 201);
    refused(await bind(admin, other.id, loc, 'clinic-other'), 'already_bound');
    refused(await bind(admin, conn.id, loc, `${clinic}-b`), 'already_bound');
    refused(await bind(admin, conn.id, loc2, clinic), 'already_bound');
    // the same clinic id on ANOTHER connection is another clinic
    ok(await bind(admin, other.id, loc2, clinic), 201);
  });

  it('bind is refused while the Location has live Scheduling bookings; past and cancelled ones do not count', async () => {
    const conn = await newConnection();
    const loc = await mkLocation(A.tenantId, `Live ${++seq}`);
    await bookingAt(A.tenantId, loc, -24 * 60); // yesterday
    await bookingAt(A.tenantId, loc, 60, 'cancelled');
    const live = await bookingAt(A.tenantId, loc, 60);
    refused(await bind(admin, conn.id, loc, `clinic-${seq}`), 'live_bookings_exist');
    expect(await sourceOf(A.tenantId, loc)).toEqual({ kind: 'scheduling' });
    // once the live booking is cancelled the cutover can go ahead
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .updateTable('platform.booking')
        .set({ status: 'cancelled', cancel_reason: 'moved' })
        .where('id', '=', live)
        .execute(),
    );
    ok(await bind(admin, conn.id, loc, `clinic-${seq}`), 201);
  });

  it('unbind needs cutover_confirmed true and no live Unite bookings; then Scheduling owns the Location again', async () => {
    const conn = await newConnection();
    const loc = await mkLocation(A.tenantId, `Leave ${++seq}`);
    const clinic = `clinic-${seq}`;
    ok(await bind(admin, conn.id, loc, clinic), 201);
    problem(await unbind(admin, conn.id, loc, false), 'bad_request');
    problem(await post(admin, `${BASE}/${conn.id}/unbind`, { location_id: loc }), 'bad_request');
    const live = await bookingAt(A.tenantId, loc, 120);
    await linkToUnite(A.tenantId, live, conn.id, clinic);
    refused(await unbind(admin, conn.id, loc), 'live_bookings_exist');
    expect((await sourceOf(A.tenantId, loc)).kind).toBe('external');
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .updateTable('platform.booking')
        .set({ status: 'cancelled', cancel_reason: 'moved' })
        .where('id', '=', live)
        .execute(),
    );
    const done = ok(await unbind(admin, conn.id, loc), 200);
    validate('UniteBinding', done);
    expect(done.state).toBe('disabled');
    expect(await sourceOf(A.tenantId, loc)).toEqual({ kind: 'scheduling' });
    // not bound any more: 404; bind again works (the windows are reused, due now)
    problem(await unbind(admin, conn.id, loc), 'not_found');
    ok(await bind(admin, conn.id, loc, clinic), 201);
    problem(await unbind(viewer, conn.id, loc), 'forbidden');
  });
});

describe('visit types and doctors', () => {
  async function visitType(tenantId: string, connId: string, raw: string): Promise<string> {
    return t.db.withTenant(tenantId, ({ db }) =>
      db
        .insertInto('platform.unite_visit_type_map')
        .values({ unite_connection_id: connId, raw_value: raw })
        .returning('id')
        .executeTakeFirstOrThrow()
        .then((r) => r.id),
    );
  }

  it('lists the raw values; maps one to a service and clears it; a foreign or unknown service is the same 404', async () => {
    const conn = await newConnection();
    const vt = await visitType(A.tenantId, conn.id, 'Consultation');
    const list = ok(await get(viewer, `${BASE}/${conn.id}/visit-types`), 200);
    validate('UniteVisitTypePage', list);
    expect(list.data.map((v: Json) => [v.id, v.raw_value, v.service_id])).toEqual([
      [vt, 'Consultation', null],
    ]);

    const svc = await serviceOf(A.tenantId);
    const mapped = ok(await put(admin, `${BASE}/${conn.id}/visit-types/${vt}`, { service_id: svc }), 200);
    validate('UniteVisitType', mapped);
    expect(mapped.service_id).toBe(svc);
    const cleared = ok(await put(admin, `${BASE}/${conn.id}/visit-types/${vt}`, { service_id: null }), 200);
    expect(cleared.service_id).toBeNull();

    const svcB = await serviceOf(B.tenantId);
    const foreign = await put(admin, `${BASE}/${conn.id}/visit-types/${vt}`, { service_id: svcB });
    const unknown = await put(admin, `${BASE}/${conn.id}/visit-types/${vt}`, { service_id: uuidv7() });
    const malformed = await put(admin, `${BASE}/${conn.id}/visit-types/${vt}`, { service_id: 'not-an-id' });
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(stable(malformed)).toEqual(stable(unknown));
    problem(await put(viewer, `${BASE}/${conn.id}/visit-types/${vt}`, { service_id: null }), 'forbidden');

    // a visit type of another connection of the same tenant is not found under this one
    const other = await newConnection();
    const vtOther = await visitType(A.tenantId, other.id, 'Consultation');
    problem(await put(admin, `${BASE}/${conn.id}/visit-types/${vtOther}`, { service_id: null }), 'not_found');
  });

  it('doctors: an empty list first, then what the sync recorded', async () => {
    const conn = await newConnection();
    const empty = ok(await get(viewer, `${BASE}/${conn.id}/doctors`), 200);
    validate('UniteDoctorPage', empty);
    expect(empty).toEqual({ data: [], next_cursor: null });
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      const r = await db
        .insertInto('platform.bookable_resource')
        .values({ name: `Dr Test ${++seq}`, location_id: locA1, updated_at: clock.now() })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('platform.unite_doctor_map')
        .values({
          unite_connection_id: conn.id,
          doctor_id: 'D-1',
          external_name: 'Dr Test',
          resource_id: r.id,
        })
        .execute();
    });
    const one = ok(await get(viewer, `${BASE}/${conn.id}/doctors`), 200);
    validate('UniteDoctorPage', one);
    expect(one.data.map((d: Json) => d.doctor_id)).toEqual(['D-1']);
  });
});

describe('isolation: another tenant, unknown and malformed ids answer the same 404', () => {
  type Route = { name: string; method: string; path: (id: string) => string; body?: () => Json };
  const routes: Route[] = [
    { name: 'get', method: 'GET', path: (id) => `${BASE}/${id}` },
    {
      name: 'rotate',
      method: 'POST',
      path: (id) => `${BASE}/${id}/credentials`,
      body: () => ({ app_id: 'a', app_key: 'b' }),
    },
    { name: 'pause', method: 'POST', path: (id) => `${BASE}/${id}/pause` },
    { name: 'resume', method: 'POST', path: (id) => `${BASE}/${id}/resume` },
    {
      name: 'bind',
      method: 'POST',
      path: (id) => `${BASE}/${id}/bind`,
      body: () => ({ location_id: locB, external_clinic_id: `iso-${++seq}` }),
    },
    {
      name: 'unbind',
      method: 'POST',
      path: (id) => `${BASE}/${id}/unbind`,
      body: () => ({ location_id: locB, cutover_confirmed: true }),
    },
    { name: 'visit-types', method: 'GET', path: (id) => `${BASE}/${id}/visit-types` },
    { name: 'doctors', method: 'GET', path: (id) => `${BASE}/${id}/doctors` },
  ];

  it.each(routes)('$name: a connection of tenant A, an unknown and a malformed id', async (r) => {
    const connA = await newConnection(admin);
    const connB = await newConnection(adminB);
    const call = (id: string) => req(api, r.method, adminB, r.path(id), r.body?.());
    const foreign = await call(connA.id);
    const unknown = await call(uuidv7());
    const malformed = await call('not-an-id');
    expect(foreign.status, `${r.name}: ${foreign.body}`).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(stable(malformed)).toEqual(stable(unknown));
    expect(foreign.body).not.toContain(connA.id);
    expect(foreign.body).not.toContain(A.tenantId);
    // control: the same request on tenant B's own connection is not a 404 (unbind: B's Location is not bound: 404)
    const ctrl = await call(connB.id);
    if (r.name === 'unbind') expect(ctrl.status).toBe(404);
    else expect(ctrl.status, `${r.name} control: ${ctrl.body}`).toBeLessThan(300);
    // nothing of tenant A's moved
    const after = ok(await get(admin, `${BASE}/${connA.id}`), 200);
    expect(after.version).toBe(1);
  });

  it('bind: a Location of tenant A, an unknown and a malformed Location answer tenant B the same 404', async () => {
    const connB = await newConnection(adminB);
    const call = (loc: string) => bind(adminB, connB.id, loc, `iso-${++seq}`);
    const foreign = await call(locA2);
    const unknown = await call(uuidv7());
    const malformed = await call('not-an-id');
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(stable(malformed)).toEqual(stable(unknown));
    expect(await sourceOf(A.tenantId, locA2)).toEqual({ kind: 'scheduling' });
  });

  it('visit-type PUT: a visit type of tenant A, an unknown and a malformed one answer the same 404', async () => {
    const connA = await newConnection(admin);
    const connB = await newConnection(adminB);
    const vtA = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .insertInto('platform.unite_visit_type_map')
        .values({ unite_connection_id: connA.id, raw_value: 'Implant' })
        .returning('id')
        .executeTakeFirstOrThrow()
        .then((r) => r.id),
    );
    const call = (conn: string, vt: string) =>
      req(api, 'PUT', adminB, `${BASE}/${conn}/visit-types/${vt}`, { service_id: null });
    const unknown = await call(connB.id, uuidv7());
    for (const c of [
      await call(connB.id, vtA),
      await call(connB.id, 'not-an-id'),
      await call(connA.id, vtA),
      await call('not-an-id', vtA),
    ])
      expect(stable(c)).toEqual(stable(unknown));
    expect(unknown.status).toBe(404);
  });
});

describe('when the connection is synced (M3-19): continuous, at set times, or only on request', () => {
  const windowsOf = (tenantId: string, connectionId: string) =>
    t.db.withTenant(tenantId, async (tx) => {
      const r = await sql<{ window_kind: string; next_due_at: Date; item_not_before: Date | null }>`
        select w.window_kind, w.next_due_at,
               (select i.not_before from platform.work_item i
                 where i.kind = 'unite.poll' and i.ref_id = w.id and i.state = 'ready') as item_not_before
          from platform.unite_window_state w
         where w.unite_connection_id = ${connectionId}
         order by w.window_kind`.execute(tx.db);
      return r.rows;
    });
  async function boundConnection(): Promise<{ id: string; location: string }> {
    const conn = await newConnection(admin);
    const location = await mkLocation(A.tenantId, `Sync ${++seq}`);
    ok(
      await post(admin, `${BASE}/${conn.id}/bind`, { location_id: location, external_clinic_id: `C-${seq}` }),
      201,
    );
    return { id: conn.id, location };
  }
  const nextRun = '2026-11-16T04:00:00.000Z'; // Monday 08:00 in Dubai (the test clock is Saturday 2026-11-14 12:00 there)

  it('a new connection keeps in step all day by default, with no times set and no manual sync yet', async () => {
    const conn = await newConnection(admin);
    expect(conn).toMatchObject({
      sync_mode: 'continuous',
      sync_times: [],
      sync_days: [1, 2, 3, 4, 5, 6, 7],
      last_manual_sync_at: null,
    });
    const detail = ok(await get(admin, `${BASE}/${conn.id}`), 200);
    expect(detail.next_sync_at).toBeNull(); // no Location bound: nothing is planned
  });

  it('at set times: every window of the bound Location moves to the next planned time at once, with its queued poll', async () => {
    const { id } = await boundConnection();
    const saved = ok(
      await post(admin, `${BASE}/${id}/sync-schedule`, {
        mode: 'scheduled',
        times: ['18:30', '08:00'],
        days: [1, 2, 3, 4, 5],
      }),
      200,
    );
    validate('UniteConnection', saved);
    expect(saved).toMatchObject({
      sync_mode: 'scheduled',
      sync_times: ['08:00', '18:30'],
      sync_days: [1, 2, 3, 4, 5],
    });
    const windows = await windowsOf(A.tenantId, id);
    expect(windows).toHaveLength(5);
    for (const w of windows) {
      expect(w.next_due_at.toISOString(), w.window_kind).toBe(nextRun);
      expect(w.item_not_before?.toISOString(), `${w.window_kind} queued poll`).toBe(nextRun);
    }
    const detail = ok(await get(admin, `${BASE}/${id}`), 200);
    validate('UniteConnectionDetail', detail);
    expect(detail.next_sync_at).toBe(nextRun);
  });

  it('only on request: the windows are parked far ahead and the detail shows no planned sync', async () => {
    const { id } = await boundConnection();
    ok(await post(admin, `${BASE}/${id}/sync-schedule`, { mode: 'manual' }), 200);
    for (const w of await windowsOf(A.tenantId, id))
      expect(w.next_due_at.getTime() - clock.now().getTime(), w.window_kind).toBeGreaterThanOrEqual(
        29 * 86_400_000,
      );
    expect(ok(await get(admin, `${BASE}/${id}`), 200).next_sync_at).toBeNull();
  });

  it('"Sync now": every window is due now; once in five minutes; the audit trail says who asked', async () => {
    const { id } = await boundConnection();
    ok(await post(admin, `${BASE}/${id}/sync-schedule`, { mode: 'manual' }), 200);
    const synced = ok(await post(admin, `${BASE}/${id}/sync-now`), 200);
    validate('UniteConnection', synced);
    expect(synced.last_manual_sync_at).toBe(clock.now().toISOString());
    for (const w of await windowsOf(A.tenantId, id)) {
      expect(w.next_due_at.toISOString(), w.window_kind).toBe(clock.now().toISOString());
      expect(w.item_not_before?.toISOString(), `${w.window_kind} queued poll`).toBe(
        clock.now().toISOString(),
      );
    }
    // pressed again at once: refused with a stable code (no new Problem code)
    refused(await post(admin, `${BASE}/${id}/sync-now`), 'sync_too_soon');
    clock.advance(6 * 60_000);
    ok(await post(admin, `${BASE}/${id}/sync-now`), 200);
    const audited = await t.db.withTenant(
      A.tenantId,
      async (tx) =>
        (
          await sql<{ n: string }>`select count(*)::text as n from platform.audit_log
                                  where entity_id = ${id} and action = 'integration.unite.sync_requested'`.execute(
            tx.db,
          )
        ).rows[0]?.n,
    );
    expect(Number(audited)).toBe(2);
  });

  it('back to keeping in step: every window is due as at a first bind again (the nightly first, the sweep half a day on)', async () => {
    const { id, location } = await boundConnection();
    ok(await post(admin, `${BASE}/${id}/sync-schedule`, { mode: 'manual' }), 200);
    ok(await post(admin, `${BASE}/${id}/sync-schedule`, { mode: 'continuous' }), 200);
    for (const w of await windowsOf(A.tenantId, id)) {
      const kind = w.window_kind as Parameters<typeof firstDueAt>[0];
      expect(w.next_due_at.toISOString(), w.window_kind).toBe(
        firstDueAt(kind, clock.now(), location).toISOString(),
      );
      expect(w.item_not_before?.toISOString(), `${w.window_kind} queued poll`).toBe(
        w.next_due_at.toISOString(),
      );
    }
  });

  it('a poll that is RUNNING when a schedule change or Sync now arrives: no second ready item, and the running one can go back to ready', async () => {
    const { id } = await boundConnection();
    const root = await t.raw('postgres');
    const itemsOfNear = async () =>
      (
        await root.query<{ state: string }>(
          `select i.state from platform.work_item i
             join platform.unite_window_state w on w.id = i.ref_id
            where i.kind = 'unite.poll' and w.unite_connection_id = $1 and w.window_kind = 'near'
            order by i.created_at`,
          [id],
        )
      ).rows.map((r) => r.state);
    // the poll of the near window is claimed by a worker (it is reading Unite)
    await root.query(
      `update platform.work_item set state = 'claimed', claimed_by = 'test', claimed_at = now(),
                                     lease_until = now() + interval '1 hour', attempt = attempt + 1
        where kind = 'unite.poll' and ref_id = (select id from platform.unite_window_state
                                                 where unite_connection_id = $1 and window_kind = 'near')`,
      [id],
    );
    expect(await itemsOfNear()).toEqual(['claimed']);
    ok(await post(admin, `${BASE}/${id}/sync-schedule`, { mode: 'manual' }), 200);
    ok(await post(admin, `${BASE}/${id}/sync-now`), 200);
    clock.advance(6 * 60_000);
    ok(await post(admin, `${BASE}/${id}/sync-schedule`, { mode: 'continuous' }), 200);
    // still exactly one item for the window: the running one (a second READY item with the same key would make the
    // running item's return to ready fail on the unique index and loop the poll for ever)
    expect(await itemsOfNear()).toEqual(['claimed']);
    // the worker finishes and puts the item back on the queue: no unique violation
    await root.query(
      `update platform.work_item set state = 'ready', claimed_by = null, claimed_at = null, lease_until = null
        where kind = 'unite.poll' and state = 'claimed' and ref_id = (select id from platform.unite_window_state
                                                                       where unite_connection_id = $1 and window_kind = 'near')`,
      [id],
    );
    expect(await itemsOfNear()).toEqual(['ready']);
  });

  it('unbind then bind again under "only on request": the first load is not left waiting behind the old parked item', async () => {
    const { id, location } = await boundConnection();
    ok(await post(admin, `${BASE}/${id}/sync-schedule`, { mode: 'manual' }), 200);
    expect(ok(await unbind(admin, id, location), 200)).toBeDefined();
    ok(
      await post(admin, `${BASE}/${id}/bind`, {
        location_id: location,
        external_clinic_id: `C-again-${++seq}`,
      }),
      201,
    );
    for (const w of await windowsOf(A.tenantId, id)) {
      const kind = w.window_kind as Parameters<typeof firstDueAt>[0];
      const due = firstDueAt(kind, clock.now(), location).toISOString();
      expect(w.next_due_at.toISOString(), w.window_kind).toBe(due);
      expect(w.item_not_before?.toISOString(), `${w.window_kind} queued poll`).toBe(due);
    }
  });

  it('refused: a paused connection, no Location bound, and bad schedules (a field and a stable code)', async () => {
    const lonely = await newConnection(admin);
    refused(await post(admin, `${BASE}/${lonely.id}/sync-now`), 'no_locations');
    const { id } = await boundConnection();
    ok(await post(admin, `${BASE}/${id}/pause`), 200);
    refused(await post(admin, `${BASE}/${id}/sync-now`), 'not_healthy');
    ok(await post(admin, `${BASE}/${id}/resume`), 200);
    const schedule = (body: unknown) => post(admin, `${BASE}/${id}/sync-schedule`, body);
    refused(await schedule({ mode: 'scheduled' }), 'required');
    refused(await schedule({ mode: 'scheduled', times: ['25:00'] }), 'invalid');
    refused(await schedule({ mode: 'scheduled', times: ['08:00'], days: [] }), 'required');
    expect((await schedule({ mode: 'weekly' })).status).toBe(400);
    expect((await schedule({ mode: 'scheduled', times: ['08:00'], days: [0] })).status).toBe(400);
    expect((await schedule({ mode: 'manual', extra: 1 })).status).toBe(400);
    // nothing was changed by the refusals
    expect(ok(await get(admin, `${BASE}/${id}`), 200).sync_mode).toBe('continuous');
  });

  it('who may: integrations.manage only; viewing is not enough', async () => {
    const { id } = await boundConnection();
    for (const who of [viewer, nobody]) {
      expect((await post(who, `${BASE}/${id}/sync-schedule`, { mode: 'manual' })).status).toBe(403);
      expect((await post(who, `${BASE}/${id}/sync-now`)).status).toBe(403);
    }
    expect(ok(await get(viewer, `${BASE}/${id}`), 200).sync_mode).toBe('continuous');
  });

  it("another tenant's, unknown and malformed ids answer the same 404 on both routes", async () => {
    const { id } = await boundConnection();
    for (const [path, body] of [
      ['sync-schedule', { mode: 'manual' }],
      ['sync-now', undefined],
    ] as const) {
      const unknown = await post(adminB, `${BASE}/${uuidv7()}/${path}`, body);
      expect(unknown.status).toBe(404);
      expect(stable(await post(adminB, `${BASE}/${id}/${path}`, body))).toEqual(stable(unknown));
      expect(stable(await post(adminB, `${BASE}/not-an-id/${path}`, body))).toEqual(stable(unknown));
    }
    expect(ok(await get(admin, `${BASE}/${id}`), 200).sync_mode).toBe('continuous');
  });
});
