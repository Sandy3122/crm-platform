// M11-16 part B: POST /v1/locations (the first-run checklist's "add a Location") over the capped createLocation of
// M11-03. Written from the approved plan (.orchestration/M11-16/03-plan-b.md item 2). Contract assumed:
//   POST /v1/locations  body { name, country_code, time_zone }  -> 201 the Location (the same shape GET answers)
// needs tenant-wide `locations.manage`, CSRF and an Idempotency-Key; over the plan's `locations` cap 403
// `plan_limit_reached` and nothing is created; one audit row with ids and the country code (never the name).
// No new Problem code. Real PostgreSQL 18 and the real HTTP server; synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { setTenantPlan } from '../src/platform/limits/admin.ts';
import {
  type ApiHarness,
  capture,
  csrfOf,
  grantPermissions,
  makeSession,
  stable,
  startApi,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { addStaffMember, testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const ROUTE = '/v1/locations';
const NEVER = '0194c1de-0000-7000-8000-000000000000';
const BODY = { name: 'Synthetic Marina clinic', country_code: 'AE', time_zone: 'Asia/Dubai' };

let t: TestDb;
let api: ApiHarness;
let seq = 0;
const newTenant = () => makeTenant(t.db, `Locations api ${++seq}`, 'AE');

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, new TestClock('2026-12-22T08:00:00Z'));
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const manager = (tenant: Tenant) =>
  makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, api.clock.now(), [
    'locations.view',
    'locations.manage',
  ]);
const headers = (cookie: string, key?: string) => ({
  cookie: `__Host-crm_session=${cookie}`,
  'x-csrf-token': csrfOf(cookie),
  ...(key === undefined ? {} : { 'idempotency-key': key, 'content-type': 'application/json' }),
});
const add = (cookie: string, body: unknown = BODY, key: string = crypto.randomUUID()) =>
  fetch(`${api.base}${ROUTE}`, { method: 'POST', headers: headers(cookie, key), body: JSON.stringify(body) });
const get = (cookie: string, path: string) => fetch(`${api.base}${path}`, { headers: headers(cookie) });
const countOf = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, async ({ db }) =>
    Number(
      (
        await db
          .selectFrom('platform.location')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    ),
  );
const listIds = async (cookie: string) =>
  ((await (await get(cookie, `${ROUTE}?limit=200`)).json()) as Json).data.map((l: Json) => l.id) as string[];

describe('POST /v1/locations', () => {
  it('201 with the Location, which the list and the read then show; one audit row without the name', async () => {
    const A = await newTenant();
    const cookie = await manager(A);
    const res = await add(cookie);
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const loc = (await res.json()) as Json;
    expect(loc).toMatchObject({
      name: BODY.name,
      country_code: 'AE',
      time_zone: 'Asia/Dubai',
      phone_country: 'AE',
    });
    expect(await listIds(cookie)).toContain(loc.id);
    const one = await get(cookie, `${ROUTE}/${loc.id}`);
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual(loc);
    const rows = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.audit_log').selectAll().where('entity_id', '=', loc.id).execute(),
    );
    expect(rows.map((r) => r.action)).toEqual(['location.created']);
    expect(JSON.stringify(rows)).not.toContain('Marina');
  });

  it("over the plan's locations cap: 403 plan_limit_reached and nothing is created", async () => {
    const A = await newTenant();
    const cookie = await manager(A);
    const before = await countOf(A);
    await setTenantPlan(t.db, {
      tenantId: A.tenantId,
      plan: 'plan1',
      overrides: { locations: before + 1 },
      actor: { operator: 'ops.handle', ticket: 'OPS-1616' },
      confirm: true,
      clock: api.clock,
    });
    expect((await add(cookie)).status).toBe(201);
    const refused = await add(cookie, { ...BODY, name: 'Synthetic one too many' });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as Json).code).toBe('plan_limit_reached');
    expect(await countOf(A)).toBe(before + 1);
  });

  it('a caller without locations.manage is refused 403 forbidden and nothing is created', async () => {
    const A = await newTenant();
    const plain = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: `viewer-${seq}@example.invalid`,
    });
    const cookie = await makeSession(t.db, A.tenantId, plain.membershipId, api.clock.now(), [
      'locations.view',
    ]);
    const before = await countOf(A);
    const res = await add(cookie);
    expect(res.status).toBe(403);
    expect(((await res.json()) as Json).code).toBe('forbidden');
    expect(await countOf(A)).toBe(before);
  });

  it('locations.manage granted for one Location only is not enough: 403 forbidden and nothing is created', async () => {
    const A = await newTenant();
    const scoped = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: `scoped-${seq}@example.invalid`,
    });
    const cookie = await makeSession(t.db, A.tenantId, scoped.membershipId, api.clock.now(), [
      'locations.view',
    ]);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: scoped.membershipId },
      ['locations.manage'],
      A.locationIds[0],
    );
    const before = await countOf(A);
    const res = await add(cookie);
    expect(res.status).toBe(403);
    expect(((await res.json()) as Json).code).toBe('forbidden');
    expect(await countOf(A)).toBe(before);
  });

  it('the same Idempotency-Key replays the first answer and creates one Location', async () => {
    const A = await newTenant();
    const cookie = await manager(A);
    const before = await countOf(A);
    const key = crypto.randomUUID();
    const first = await add(cookie, BODY, key);
    const again = await add(cookie, BODY, key);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(await again.json()).toEqual(await first.json());
    expect(await countOf(A)).toBe(before + 1);
  });

  it("isolation: tenant B never sees A's new Location; B's read answers exactly like an unknown id", async () => {
    const A = await newTenant();
    const B = await newTenant();
    const a = await manager(A);
    const b = await manager(B);
    const bBefore = await countOf(B);
    const loc = (await (await add(a)).json()) as Json;
    expect(await listIds(b)).not.toContain(loc.id);
    const foreign = stable(await capture(`${api.base}${ROUTE}/${loc.id}`, { headers: headers(b) }));
    const unknown = stable(await capture(`${api.base}${ROUTE}/${NEVER}`, { headers: headers(b) }));
    expect(foreign.status).toBe(404);
    expect(foreign).toEqual(unknown);
    expect(await countOf(B)).toBe(bBefore);
  });
});
