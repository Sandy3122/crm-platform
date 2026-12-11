// M9-09 backend half: the routes the IP Restrictions screen calls to list, add and remove allow-list entries.
// M9-07 built the table and M9-08 the enforcement; neither built a management API, so this task does. Written from the
// task's criteria BEFORE the routes exist. The contract these tests assume (the builder adds it to api/openapi.yaml; a
// name that must change is changed here with a reason):
//   GET    /v1/security/ip-allowlist        -> 200 { data: [{ id, cidr, label|null, created_at }], caller_ip }
//   POST   /v1/security/ip-allowlist        body { cidr, label?, acknowledge_lockout? } -> 201 the entry
//   DELETE /v1/security/ip-allowlist/{id}[?acknowledge_lockout=true] -> 204
// all three need the permission `security.manage` (held by the Tenant admin role through the catalogue), and the usual
// write rules (CSRF, Idempotency-Key). Lock-out: a change that leaves the CALLER's own address (req.ip as made trustworthy
// by trustProxyHops) outside a NON-EMPTY list is refused 409 `ip_lockout` unless acknowledged; an empty list is
// unrestricted, so emptying it never needs the acknowledgement. A new Problem code: it trips the oasdiff gate in GitHub
// CI (the owner approves the line) and every test that pins the code count at 57 moves to 58 with it.
// Synthetic addresses only (documentation ranges, RFC 5737 / RFC 3849).
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { listIpAllowlist } from '../src/platform/security/ip-allowlist.ts';
import { type ApiHarness, csrfOf, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { addStaffMember, testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const ROUTE = '/v1/security/ip-allowlist';
const CALLER = '192.0.2.77'; // the address the balancer reports for the signed-in admin
const HOME = '192.0.2.0/24'; // holds CALLER
const OTHER = '198.51.100.0/24'; // does not
const THIRD = '203.0.113.0/24'; // does not
const OUTSIDE = '233.252.0.9'; // in no list

let t: TestDb;
let api: ApiHarness;
let seq = 0;
const newTenant = () => makeTenant(t.db, `Allowlist admin ${++seq}`, 'AE');

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, new TestClock(), { trustProxyHops: 1 });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

/** The tenant's first admin, signed in with `security.manage` (provisioning grants no role; tests grant the permission directly). */
async function admin(tenant: Tenant) {
  const cookie = await makeSession(
    t.db,
    tenant.tenantId,
    tenant.adminMembershipId as string,
    api.clock.now(),
    ['security.manage'],
  );
  return cookie;
}
const call = (
  cookie: string,
  method: string,
  path: string,
  init: { body?: unknown; ip?: string; key?: string | null } = {},
) =>
  fetch(`${api.base}${path}`, {
    method,
    headers: {
      cookie: `__Host-crm_session=${cookie}`,
      'x-csrf-token': csrfOf(cookie),
      'x-forwarded-for': init.ip ?? CALLER,
      ...(method === 'GET' || init.key === null
        ? {}
        : { 'idempotency-key': init.key ?? crypto.randomUUID() }),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
const stored = (tenant: Tenant) => t.db.withTenant(tenant.tenantId, ({ db }) => listIpAllowlist(db));
const rowsOf = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db.selectFrom('platform.tenant_ip_allowlist').select(['id', 'cidr', 'label']).orderBy('cidr').execute(),
  );
const problem = async (res: Response) =>
  (await res.json()) as { code: string; status: number; errors?: { field: string; code: string }[] };

describe('the contract and the permission', () => {
  it('api/openapi.yaml documents the three operations, and the new problem code is registered with its status', () => {
    const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
      paths: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(spec.paths[ROUTE] ?? {})).toEqual(expect.arrayContaining(['get', 'post']));
    expect(Object.keys(spec.paths[`${ROUTE}/{id}`] ?? {})).toContain('delete');
    expect((PROBLEMS as Record<string, { status: number }>).ip_lockout?.status).toBe(409);
    expect(readFileSync('api/openapi.yaml', 'utf8')).toMatch(/^\s+- ip_lockout$/m); // Problem.code enum (oasdiff gate in GitHub CI)
  });

  it('security.manage is in the platform catalogue, so the Tenant admin role holds it', () => {
    expect(platformPermissions().has('security.manage')).toBe(true);
  });

  it('a signed-in member without security.manage is refused 403 forbidden on all three routes and changes nothing', async () => {
    const tenant = await newTenant();
    const adminCookie = await admin(tenant);
    expect((await call(adminCookie, 'POST', ROUTE, { body: { cidr: HOME } })).status).toBe(201);
    const [seed] = await rowsOf(tenant);
    const plain = await addStaffMember(t.db, testKeys(), {
      tenantId: tenant.tenantId,
      email: 'plain@example.com',
    });
    const cookie = await makeSession(t.db, tenant.tenantId, plain.membershipId, api.clock.now()); // locations.view only
    for (const [method, path, body] of [
      ['GET', ROUTE, undefined],
      ['POST', ROUTE, { cidr: OTHER, acknowledge_lockout: true }],
      ['DELETE', `${ROUTE}/${seed?.id}?acknowledge_lockout=true`, undefined],
    ] as const) {
      const res = await call(cookie, method, path, body === undefined ? {} : { body });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect((await problem(res)).code).toBe('forbidden');
    }
    expect((await stored(tenant)).map((e) => e.cidr)).toEqual([HOME]);
  });

  it('an unauthenticated call is the plain 401', async () => {
    expect((await fetch(`${api.base}${ROUTE}`)).status).toBe(401);
  });
});

describe('list, add and remove', () => {
  it("GET lists the tenant's entries with their label and the caller's own trusted address; an empty list is an empty array", async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    const empty = await call(cookie, 'GET', ROUTE);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ data: [], caller_ip: CALLER });
    expect((await call(cookie, 'POST', ROUTE, { body: { cidr: HOME, label: 'Head office' } })).status).toBe(
      201,
    );
    const body = (await (await call(cookie, 'GET', ROUTE)).json()) as {
      data: { id: string; cidr: string; label: string | null; created_at: string }[];
      caller_ip: string;
    };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ cidr: HOME, label: 'Head office' });
    expect(body.data[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isNaN(Date.parse(body.data[0]?.created_at ?? ''))).toBe(false);
    // the address is the balancer's entry, never one the caller typed to its left
    const spoofed = await call(cookie, 'GET', ROUTE, { ip: `${OUTSIDE}, ${CALLER}` });
    expect(((await spoofed.json()) as { caller_ip: string }).caller_ip).toBe(CALLER);
  });

  it('POST adds a canonical entry (201, listed, stored once); the same range again is not stored twice', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    const res = await call(cookie, 'POST', ROUTE, {
      body: { cidr: ` ${HOME.toUpperCase()} `, label: 'Head office' },
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ cidr: HOME, label: 'Head office' });
    const again = await call(cookie, 'POST', ROUTE, { body: { cidr: HOME } });
    expect(again.status).not.toBe(201);
    expect(again.status).toBeLessThan(500);
    expect(await rowsOf(tenant)).toHaveLength(1);
    expect((await rowsOf(tenant))[0]?.label).toBe('Head office'); // the first label stays
  });

  it('POST refuses a bad range with 400 field errors, stores nothing, and does not echo the address', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    for (const [cidr, code] of [
      ['not-a-range', 'invalid'],
      ['192.0.2.5/24', 'host_bits_set'],
      ['192.0.2.0/33', 'invalid'],
      ['', 'invalid'],
    ] as const) {
      const res = await call(cookie, 'POST', ROUTE, { body: { cidr, acknowledge_lockout: true } });
      expect(res.status, cidr).toBe(400);
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ errors: [{ field: 'cidr', code }] });
      if (cidr) expect(text).not.toContain(cidr);
    }
    expect(
      (await call(cookie, 'POST', ROUTE, { body: { cidr: HOME, label: '   ', acknowledge_lockout: true } }))
        .status,
    ).toBe(400);
    expect(await rowsOf(tenant)).toHaveLength(0);
  });

  it('a write without an Idempotency-Key or without the CSRF token is refused and changes nothing', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    expect((await call(cookie, 'POST', ROUTE, { body: { cidr: HOME }, key: null })).status).toBe(400);
    const noCsrf = await fetch(`${api.base}${ROUTE}`, {
      method: 'POST',
      headers: {
        cookie: `__Host-crm_session=${cookie}`,
        'x-forwarded-for': CALLER,
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cidr: HOME }),
    });
    expect(noCsrf.status).toBe(403);
    expect(await rowsOf(tenant)).toHaveLength(0);
  });

  it('DELETE removes one entry (204) and an unknown id is 404', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    await call(cookie, 'POST', ROUTE, { body: { cidr: HOME } });
    await call(cookie, 'POST', ROUTE, { body: { cidr: OTHER } });
    const [home, other] = await rowsOf(tenant);
    const gone = await call(cookie, 'DELETE', `${ROUTE}/${other?.id}`);
    expect(gone.status).toBe(204);
    expect((await stored(tenant)).map((e) => e.cidr)).toEqual([HOME]);
    expect((await call(cookie, 'DELETE', `${ROUTE}/${other?.id}`)).status).toBe(404); // already gone
    expect((await call(cookie, 'DELETE', `${ROUTE}/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await stored(tenant)).map((e) => e.cidr)).toEqual([home?.cidr]);
  });
});

describe('the lock-out rule: a change that leaves the caller outside a non-empty list needs an explicit acknowledgement', () => {
  it('the first range of an empty list that excludes the caller: 409 ip_lockout, nothing stored; acknowledged it is stored, and the caller is then really locked out', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    const refused = await call(cookie, 'POST', ROUTE, { body: { cidr: OTHER } });
    expect(refused.status).toBe(409);
    const text = await refused.text();
    expect(JSON.parse(text).code).toBe('ip_lockout');
    expect(text).not.toContain('198.51.100'); // field codes only, no address
    expect(await rowsOf(tenant)).toHaveLength(0);
    expect((await call(cookie, 'GET', ROUTE)).status).toBe(200); // still unrestricted: the refusal changed nothing

    const accepted = await call(cookie, 'POST', ROUTE, { body: { cidr: OTHER, acknowledge_lockout: true } });
    expect(accepted.status).toBe(201);
    expect((await stored(tenant)).map((e) => e.cidr)).toEqual([OTHER]);
    // why the guard exists: the same session from the same address is now refused by the M9-08 gate
    const after = await call(cookie, 'GET', ROUTE);
    expect(after.status).toBe(403);
    expect((await problem(after)).code).toBe('ip_not_allowed');
  });

  it('a range that holds the caller needs no acknowledgement, on an empty list or a non-empty one', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    expect((await call(cookie, 'POST', ROUTE, { body: { cidr: HOME } })).status).toBe(201);
    expect((await call(cookie, 'POST', ROUTE, { body: { cidr: OTHER } })).status).toBe(201); // caller still inside via HOME
    expect((await stored(tenant)).map((e) => e.cidr).sort()).toEqual([HOME, OTHER]);
  });

  it('a mutation: acknowledge_lockout: false and a non-boolean are not an acknowledgement', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    for (const flag of [false, 'true', 1, null]) {
      const res = await call(cookie, 'POST', ROUTE, { body: { cidr: OTHER, acknowledge_lockout: flag } });
      expect([400, 409], String(flag)).toContain(res.status);
      expect(await rowsOf(tenant)).toHaveLength(0);
    }
  });

  it('removing the only entry that holds the caller (others remain) is 409 ip_lockout until acknowledged; removing one that does not hold the caller, or the last entry, never is', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    await call(cookie, 'POST', ROUTE, { body: { cidr: HOME } });
    await call(cookie, 'POST', ROUTE, { body: { cidr: OTHER } });
    await call(cookie, 'POST', ROUTE, { body: { cidr: THIRD } });
    const by = Object.fromEntries((await rowsOf(tenant)).map((r) => [r.cidr, r.id]));
    // a range that does not hold the caller goes without a question
    expect((await call(cookie, 'DELETE', `${ROUTE}/${by[THIRD]}`)).status).toBe(204);
    // the one that holds the caller: refused, kept
    const refused = await call(cookie, 'DELETE', `${ROUTE}/${by[HOME]}`);
    expect(refused.status).toBe(409);
    expect((await problem(refused)).code).toBe('ip_lockout');
    expect((await stored(tenant)).map((e) => e.cidr).sort()).toEqual([HOME, OTHER]);
    // acknowledged: removed (the caller is now outside the one that is left)
    expect((await call(cookie, 'DELETE', `${ROUTE}/${by[HOME]}?acknowledge_lockout=true`)).status).toBe(204);
    expect((await stored(tenant)).map((e) => e.cidr)).toEqual([OTHER]);
  });

  it('removing the last entry empties the list (unrestricted), so it never needs the acknowledgement even when it holds the caller', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    await call(cookie, 'POST', ROUTE, { body: { cidr: HOME } });
    const [only] = await rowsOf(tenant);
    expect((await call(cookie, 'DELETE', `${ROUTE}/${only?.id}`)).status).toBe(204);
    expect(await rowsOf(tenant)).toHaveLength(0);
    expect((await call(cookie, 'GET', ROUTE, { ip: OUTSIDE })).status).toBe(200); // unrestricted again
  });
});

describe("isolation: one tenant's list is invisible to and untouchable by another", () => {
  it("B lists only its own entries (and is not empty), cannot delete A's entry (404 byte-identical to an unknown id), and A's entry stays", async () => {
    const A = await newTenant();
    const B = await newTenant();
    const cookieA = await admin(A);
    const cookieB = await admin(B);
    await call(cookieA, 'POST', ROUTE, { body: { cidr: HOME, label: 'A office' } });
    await call(cookieB, 'POST', ROUTE, { body: { cidr: HOME, label: 'B office' } }); // the same range in two tenants is fine
    await call(cookieB, 'POST', ROUTE, { body: { cidr: OTHER } });
    const listed = (await (await call(cookieB, 'GET', ROUTE)).json()) as {
      data: { cidr: string; label: string | null }[];
    };
    expect(listed.data.map((e) => e.label ?? e.cidr).sort()).toEqual([OTHER, 'B office']);
    expect(JSON.stringify(listed)).not.toContain('A office');

    const [aRow] = await rowsOf(A);
    const cross = await call(cookieB, 'DELETE', `${ROUTE}/${aRow?.id}?acknowledge_lockout=true`);
    const unknown = await call(cookieB, 'DELETE', `${ROUTE}/${crypto.randomUUID()}?acknowledge_lockout=true`);
    expect(cross.status).toBe(404);
    expect(unknown.status).toBe(404);
    const strip = (s: string) => JSON.parse(s) as Record<string, unknown>;
    const { type: _t1, ...c } = strip(await cross.text());
    const { type: _t2, ...u } = strip(await unknown.text());
    expect(c).toEqual(u);
    expect((await stored(A)).map((e) => e.cidr)).toEqual([HOME]);
    expect((await stored(B)).map((e) => e.cidr).sort()).toEqual([HOME, OTHER]);
  });

  it("the lock-out check reads only the caller's own tenant: another tenant's range never counts as holding the caller", async () => {
    const A = await newTenant();
    const B = await newTenant();
    const cookieA = await admin(A);
    const cookieB = await admin(B);
    await call(cookieB, 'POST', ROUTE, { body: { cidr: HOME } }); // B lists the range that holds CALLER
    const refused = await call(cookieA, 'POST', ROUTE, { body: { cidr: OTHER } }); // A: empty list, excludes the caller
    expect(refused.status).toBe(409);
    expect(await rowsOf(A)).toHaveLength(0);
  });
});
