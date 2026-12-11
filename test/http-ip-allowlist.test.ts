// M9-08: the tenant's IP allow-list is enforced on authenticated requests (PADR-017, owner decision 5).
// A tenant with at least one entry in platform.tenant_ip_allowlist refuses an authenticated request whose client
// address is outside every entry (403, a problem+json the caller can act on: this is a security control, unlike the
// tenant-isolation 404). An empty list is unrestricted. The client address is `req.ip` as made trustworthy by
// `trustProxyHops`, never an entry the caller typed. Health checks and webhook receivers are out of scope.
// Synthetic addresses only (documentation ranges, RFC 5737 / RFC 3849).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { Database } from '../src/platform/db/index.ts';
import { LIVENESS_PATH, READINESS_PATH } from '../src/platform/http/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { META_WEBHOOK_PATH } from '../src/platform/http/routes/webhooks.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { addIpAllowlistEntry } from '../src/platform/security/ip-allowlist.ts';
import { type ApiHarness, csrfOf, makeServiceClient, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const VERIFY = 'test-meta-verify-token-not-real-0008';
const APP_SECRET = 'test-meta-app-secret-not-real-0008-padded';

// Tenant A: two IPv4 blocks and one IPv6 block. Tenant C: a different, non-overlapping block. Tenant B: no list.
const A_BLOCK = '192.0.2.0/24';
const A_HOST = '198.51.100.7/32';
const A_V6 = '2001:db8::/32';
const C_BLOCK = '203.0.113.0/24';
const IN_A = '192.0.2.77';
const OUTSIDE_ALL = '233.252.0.9'; // in neither tenant's list

let t: TestDb;
let behindOne: ApiHarness; // one balancer: X-Forwarded-For's last entry is the client
let direct: ApiHarness; // no trusted balancer: the socket peer (127.0.0.1) is the client
let A: Tenant;
let B: Tenant;
let C: Tenant;
const cookies: Record<'A' | 'B' | 'C', string> = { A: '', B: '', C: '' };
const tokens: Record<'A' | 'B' | 'C', string> = { A: '', B: '', C: '' };

async function list(tenant: Tenant, entries: { cidr: string; label?: string }[]) {
  for (const e of entries)
    await t.db.withTenant(tenant.tenantId, async ({ db }) => {
      await addIpAllowlistEntry(db, { cidr: e.cidr, label: e.label ?? null }, behindOne.clock);
    });
}

beforeAll(async () => {
  t = await createTestDb();
  const clock = new TestClock();
  const registry = buildRuntime(clock).registry;
  behindOne = await startApi(t.db, clock, {
    trustProxyHops: 1,
    webhooks: { appSecret: APP_SECRET, verifyToken: VERIFY },
    registry,
  });
  direct = await startApi(new Database(t.config));
  A = await makeTenant(t.db, 'Allowlist A', 'AE');
  B = await makeTenant(t.db, 'Allowlist B', 'IN');
  C = await makeTenant(t.db, 'Allowlist C', 'AE');
  for (const [key, tenant] of [
    ['A', A],
    ['B', B],
    ['C', C],
  ] as const) {
    cookies[key] = await makeSession(
      t.db,
      tenant.tenantId,
      tenant.adminMembershipId as string,
      behindOne.clock.now(),
    );
    await makeServiceClient(t.db, tenant.tenantId, `svc-${key.toLowerCase()}`);
    tokens[key] = await behindOne.token({ tenantId: tenant.tenantId, clientId: `svc-${key.toLowerCase()}` });
  }
  await list(A, [
    { cidr: A_BLOCK, label: 'Head office' },
    { cidr: A_HOST, label: 'Branch router' },
    { cidr: A_V6 },
  ]);
  await list(C, [{ cidr: C_BLOCK, label: 'Other clinic' }]);
}, 60_000);
afterAll(async () => {
  await direct?.stop();
  await behindOne?.stop();
  await t?.dispose();
});

const asSession = (key: 'A' | 'B' | 'C', ip: string) => ({
  headers: {
    cookie: `__Host-crm_session=${cookies[key]}`,
    'x-csrf-token': csrfOf(cookies[key]),
    'x-forwarded-for': ip,
  },
});
const asBearer = (key: 'A' | 'B' | 'C', ip: string) => ({
  headers: { authorization: `Bearer ${tokens[key]}`, 'x-forwarded-for': ip },
});
const locations = (api: ApiHarness, init: RequestInit) => fetch(`${api.base}/v1/locations`, init);

describe('a tenant with an empty allow-list is unaffected (the opt-in default)', () => {
  it('any address succeeds for a tenant with no list, by session and by bearer token', async () => {
    for (const ip of [IN_A, OUTSIDE_ALL, '2001:db8:ffff::1', '10.255.255.254']) {
      expect((await locations(behindOne, asSession('B', ip))).status).toBe(200);
      expect((await locations(behindOne, asBearer('B', ip))).status).toBe(200);
    }
  });
});

describe('a request from outside a configured allow-list is refused with 403', () => {
  it('session and bearer token from an outside address: 403 problem+json, not a silent 404', async () => {
    for (const init of [asSession('A', OUTSIDE_ALL), asBearer('A', OUTSIDE_ALL)]) {
      const res = await locations(behindOne, init);
      expect(res.status).toBe(403);
      expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
      const body = (await res.json()) as { status: number; code: string };
      expect(body.status).toBe(403);
      // a registered Problem code (a new one needs the oasdiff line approved in GitHub CI), and it is not the isolation 404
      expect(body.code).not.toBe('not_found');
      // exactly the allow-list code, not the generic `forbidden` (also 403)
      expect(body.code).toBe('ip_not_allowed');
      expect(PROBLEMS[body.code as keyof typeof PROBLEMS]?.status).toBe(403);
    }
  });

  it('the refusal does not echo the caller address or the tenant list', async () => {
    const res = await locations(behindOne, asSession('A', OUTSIDE_ALL));
    expect(res.status).toBe(403);
    const text = await res.text();
    for (const secret of [OUTSIDE_ALL, '192.0.2.', '198.51.100.', '2001:db8', 'Head office', 'Branch router'])
      expect(text).not.toContain(secret);
  });

  it('the refusal holds for every route behind authentication, and for writes', async () => {
    const get = await fetch(
      `${behindOne.base}/v1/locations/${A.locationIds[0]}`,
      asSession('A', OUTSIDE_ALL),
    );
    expect(get.status).toBe(403);
    // PATCH /v1/members/{id} is a real write route: the gate answers before the handler looks at the body
    const patch = (ip: string) =>
      fetch(`${behindOne.base}/v1/members/${A.adminMembershipId}`, {
        method: 'PATCH',
        headers: { ...asSession('A', ip).headers, 'content-type': 'application/json' },
        body: '{}',
      });
    expect((await patch(OUTSIDE_ALL)).status).toBe(403);
    // from inside the list the same route is reached (whatever it then answers, it is not the allow-list refusal)
    const inside = await patch(IN_A);
    expect(inside.status).not.toBe(403);
  });

  it('an unauthenticated request from an outside address is still the plain 401: the gate never names a tenant', async () => {
    const res = await locations(behindOne, { headers: { 'x-forwarded-for': OUTSIDE_ALL } });
    expect(res.status).toBe(401);
    const bad = await locations(behindOne, {
      headers: { authorization: 'Bearer not.a.jwt', 'x-forwarded-for': OUTSIDE_ALL },
    });
    expect(bad.status).toBe(401);
  });
});

describe('a request from inside the allow-list succeeds', () => {
  it('an address inside a block, the block edges, a single-host block and an IPv6 block', async () => {
    for (const ip of [
      IN_A,
      '192.0.2.0',
      '192.0.2.255',
      '198.51.100.7',
      '2001:db8::5',
      '2001:db8:ffff:ffff::1',
    ]) {
      expect((await locations(behindOne, asSession('A', ip))).status, ip).toBe(200);
      expect((await locations(behindOne, asBearer('A', ip))).status, ip).toBe(200);
    }
  });

  it('an address just outside each block is refused (the match is exact, not a prefix guess)', async () => {
    for (const ip of [
      '192.0.1.255',
      '192.0.3.0',
      '198.51.100.6',
      '198.51.100.8',
      '2001:db9::1',
      '2001:db7:ffff::1',
    ])
      expect((await locations(behindOne, asSession('A', ip))).status, ip).toBe(403);
  });
});

describe('the address checked is req.ip as made trustworthy by trustProxyHops', () => {
  it('an allowed address typed by the caller to the left of the balancer entry does not open the gate', async () => {
    // the balancer wrote OUTSIDE_ALL; the client prepended an address from tenant A's block
    const res = await locations(behindOne, asSession('A', `${IN_A}, ${OUTSIDE_ALL}`));
    expect(res.status).toBe(403);
    // and the other way round: the balancer wrote an allowed address, the left entry is ignored
    const ok = await locations(behindOne, asSession('A', `${OUTSIDE_ALL}, ${IN_A}`));
    expect(ok.status).toBe(200);
  });

  it('with no trusted balancer, X-Forwarded-For is ignored and the socket peer is the client', async () => {
    const A2 = await makeTenant(t.db, 'Allowlist direct', 'AE');
    const cookie = await makeSession(t.db, A2.tenantId, A2.adminMembershipId as string, direct.clock.now());
    const call = () =>
      locations(direct, {
        headers: {
          cookie: `__Host-crm_session=${cookie}`,
          'x-csrf-token': csrfOf(cookie),
          'x-forwarded-for': IN_A,
        },
      });
    expect((await call()).status).toBe(200); // no list yet
    await t.db.withTenant(A2.tenantId, async ({ db }) => {
      await addIpAllowlistEntry(db, { cidr: A_BLOCK, label: null }, direct.clock);
    });
    // the header claims an allowed address, the peer is 127.0.0.1: refused
    expect((await call()).status).toBe(403);
    await t.db.withTenant(A2.tenantId, async ({ db }) => {
      await addIpAllowlistEntry(db, { cidr: '127.0.0.1/32', label: null }, direct.clock);
    });
    expect((await call()).status).toBe(200); // the real peer is now listed
  });
});

describe('health checks and webhook receivers are untouched by the gate', () => {
  it('from an address outside a tenant list: the same server refuses /v1 (403) yet serves liveness, readiness and the Meta handshake', async () => {
    const headers = { 'x-forwarded-for': OUTSIDE_ALL };
    // the gate is live on this server for this address ...
    expect((await locations(behindOne, asSession('A', OUTSIDE_ALL))).status).toBe(403);
    // ... and does not cover these routes
    expect((await fetch(`${behindOne.base}${LIVENESS_PATH}`, { headers })).status).toBe(200);
    expect((await fetch(`${behindOne.base}${READINESS_PATH}`, { headers })).status).toBe(200);
    const q = new URLSearchParams({
      'hub.mode': 'subscribe',
      'hub.verify_token': VERIFY,
      'hub.challenge': '4402',
    });
    const handshake = await fetch(`${behindOne.base}${META_WEBHOOK_PATH}?${q.toString()}`, { headers });
    expect(handshake.status).toBe(200);
    expect(await handshake.text()).toBe('4402');
  });

  it('a webhook POST from an outside address is judged by its own signature check (401), not by the allow-list (403)', async () => {
    const res = await fetch(`${behindOne.base}${META_WEBHOOK_PATH}`, {
      method: 'POST',
      headers: { 'x-forwarded-for': OUTSIDE_ALL, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe('unauthenticated');
    // the gate is live for the same address on /v1
    expect((await locations(behindOne, asSession('A', OUTSIDE_ALL))).status).toBe(403);
  });
});

describe('isolation: one tenant list never affects another tenant', () => {
  it('the same address is refused for tenant A and served for tenant B (no list) and tenant C (it lists it)', async () => {
    expect((await locations(behindOne, asSession('A', '203.0.113.9'))).status).toBe(403);
    expect((await locations(behindOne, asSession('B', '203.0.113.9'))).status).toBe(200);
    expect((await locations(behindOne, asSession('C', '203.0.113.9'))).status).toBe(200);
    expect((await locations(behindOne, asBearer('A', '203.0.113.9'))).status).toBe(403);
    expect((await locations(behindOne, asBearer('B', '203.0.113.9'))).status).toBe(200);
    expect((await locations(behindOne, asBearer('C', '203.0.113.9'))).status).toBe(200);
  });

  it('the reverse: an address tenant A lists is refused for tenant C, whose own list excludes it', async () => {
    expect((await locations(behindOne, asSession('A', IN_A))).status).toBe(200);
    expect((await locations(behindOne, asSession('C', IN_A))).status).toBe(403);
    expect((await locations(behindOne, asSession('B', IN_A))).status).toBe(200);
  });

  it('concurrent requests from several tenants and addresses each get their own tenant answer, repeated', async () => {
    for (let round = 0; round < 5; round++) {
      const plan: ['A' | 'B' | 'C', string, number][] = [
        ['A', OUTSIDE_ALL, 403],
        ['B', OUTSIDE_ALL, 200],
        ['C', OUTSIDE_ALL, 403],
        ['A', IN_A, 200],
        ['B', IN_A, 200],
        ['C', IN_A, 403],
        ['A', '203.0.113.9', 403],
        ['C', '203.0.113.9', 200],
      ];
      const got = await Promise.all(plan.map(([k, ip]) => locations(behindOne, asSession(k, ip))));
      expect(got.map((r) => r.status)).toEqual(plan.map((p) => p[2]));
    }
  });
});
