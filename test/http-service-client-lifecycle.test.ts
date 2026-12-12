// M10-05 (PADR-092 Decision 4 and 5): a service client's key lifecycle takes effect at the TOKEN'S NEXT REQUEST, not only at
// the next mint. Written from the approved plan (.orchestration/M10-05/03-plan.md, "src/platform/http/auth.ts" and "Tests")
// BEFORE the code exists. Every case that matters has the same shape: obtain a token that is itself still valid, THEN change
// the key's state (rotation expiry, ending the overlap, disable), THEN prove that same token is refused on a plain
// authenticated call (GET /v1/locations through auth.ts), so a bug that enforces the rule only when a token is minted fails.
// Time is the platform's TestClock: 24 hours are advanced, never waited for. Synthetic data only.
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { type ApiHarness, grantPermissions, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { sfCall } from './support/second-factor.ts';
import {
  adminCookie,
  BASE,
  bearerCall,
  type Client,
  type Json,
  makeCookieSecondFactorFresh,
  postToken,
  registerClient,
  registerLegacyClient,
  type Tenant,
  tokenForm,
} from './support/service-client.ts';
import { makeKey, OVERLAP_MS, type TestKey, THUMBPRINT_CLAIM } from './support/service-client-keys.ts';

const BIG = { partnerPerMinute: 1_000_000, uiPerMinute: 1_000_000, preAuthPerMinute: 1_000_000 };
const MIN = 60_000;
const clock = new TestClock('2026-12-14T08:00:00Z');
let t: TestDb;
let api: ApiHarness;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, { rateLimit: BIG });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

interface World {
  tenant: Tenant;
  client: Client;
  /** an admin session that has passed the second factor (for create and rotate) */
  stepped(): Promise<string>;
  /** an admin session with NO second factor on file (disable and ending an overlap must not need one) */
  plain(): Promise<string>;
}
async function world(): Promise<World> {
  const tenant = await makeTenant(t.db, `Lifecycle ${++seq}`, 'AE');
  const client = await registerClient(t.db, tenant, { permissions: ['locations.view'] });
  return {
    tenant,
    client,
    async stepped() {
      const c = await adminCookie(t.db, tenant, clock);
      await makeCookieSecondFactorFresh(t, c, clock.now());
      return c;
    },
    plain: () => adminCookie(t.db, tenant, clock),
  };
}

const mintWith = (c: Client, key: TestKey) =>
  postToken(api, tokenForm({ clientId: c.clientId, key }, clock.now()));
async function mintToken(c: Client, key: TestKey = c.key): Promise<string> {
  const res = await mintWith(c, key);
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as Json).access_token as string;
}
const use = (token: string) => bearerCall(api, token, 'GET', '/v1/locations');

async function etagOf(cookie: string, id: string): Promise<string> {
  const res = await sfCall(api, cookie, 'GET', `${BASE}/${id}`);
  expect(res.status).toBe(200);
  return res.headers.get('etag') as string;
}
async function rotateTo(cookie: string, c: Client, next: TestKey): Promise<Response> {
  return sfCall(
    api,
    cookie,
    'POST',
    `${BASE}/${c.id}/rotate-key`,
    { public_jwk: next.publicJwk },
    {
      'if-match': await etagOf(cookie, c.id),
    },
  );
}
const revokeOverlap = async (cookie: string, c: Client) =>
  sfCall(api, cookie, 'POST', `${BASE}/${c.id}/previous-key/revoke`, undefined, {
    'if-match': await etagOf(cookie, c.id),
  });
const disable = async (cookie: string, c: Client) =>
  sfCall(api, cookie, 'POST', `${BASE}/${c.id}/disable`, undefined, {
    'if-match': await etagOf(cookie, c.id),
  });
const refusedAtEndpoint = async (res: Response) => {
  expect([400, 401]).toContain(res.status);
  expect(((await res.json()) as Json).code).toBe('invalid_client');
};

describe('the key thumbprint claim (identity.ts requires it, auth.ts compares it)', () => {
  it('a bearer token with no thumbprint claim is refused; the same token with it is accepted', async () => {
    const w = await world();
    const withClaim = await api.token({ tenantId: w.tenant.tenantId, clientId: w.client.clientId });
    const without = await api.token({
      tenantId: w.tenant.tenantId,
      clientId: w.client.clientId,
      thumbprint: null,
    });
    expect((await use(withClaim)).status).toBe(200);
    expect((await use(without)).status).toBe(401);
  });

  it("a token that names a thumbprint other than the client's key (random, or another client's) is refused", async () => {
    const w = await world();
    const other = await registerClient(t.db, w.tenant, { permissions: ['locations.view'] });
    for (const thumbprint of [makeKey('ES256').thumbprint, other.key.thumbprint, 'x'.repeat(43)]) {
      const token = await api.token({ tenantId: w.tenant.tenantId, clientId: w.client.clientId, thumbprint });
      expect((await use(token)).status, thumbprint).toBe(401);
    }
    // control: the other client's own token is fine, so the refusal above is the thumbprint and nothing else
    expect((await use(await mintToken(other))).status).toBe(200);
  });

  it('a client with no key on file is refused on every request, whatever thumbprint the token names (fails closed)', async () => {
    const w = await world();
    const legacy = await registerLegacyClient(t.db, w.tenant);
    await grantPermissions(t.db, w.tenant.tenantId, { kind: 'service_client', id: legacy.id }, [
      'locations.view',
    ]);
    const token = await api.token({
      tenantId: w.tenant.tenantId,
      clientId: legacy.clientId,
      thumbprint: legacy.key.thumbprint,
    });
    expect((await use(token)).status).toBe(401);
  });
});

describe('a registered client works end to end (create through the API, sign, mint, call)', () => {
  it('create -> mint with the registered key -> a call with the granted permission', async () => {
    const w = await world();
    const cookie = await w.stepped();
    const key = makeKey('EdDSA');
    const res = await sfCall(api, cookie, 'POST', BASE, {
      name: 'Calendar sync',
      purpose: 'Reads locations for the calendar bridge',
      owner_membership_id: w.tenant.adminMembershipId,
      public_jwk: key.publicJwk,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const made = (await res.json()) as Json;
    expect(made.public_key_thumbprint).toBe(key.thumbprint);
    await grantPermissions(t.db, w.tenant.tenantId, { kind: 'service_client', id: made.id }, [
      'locations.view',
    ]);
    const token = await mintToken({ id: made.id, clientId: made.client_id, key }, key);
    expect((await use(token)).status).toBe(200);
  });
});

describe('rotation: the new key at once, the old key for 24 hours, then never', () => {
  it('after a rotation the new key mints at once, and a token issued before it keeps working through the overlap', async () => {
    const w = await world();
    const before = await mintToken(w.client);
    const admin = await w.stepped();
    const next = makeKey('ES256');
    const startedAt = clock.now().getTime();
    const res = await rotateTo(admin, w.client, next);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as Json;
    expect(body.public_key_thumbprint).toBe(next.thumbprint);
    expect(body.previous_key_thumbprint).toBe(w.client.key.thumbprint);
    expect(new Date(body.previous_key_expires_at).getTime()).toBe(startedAt + OVERLAP_MS);

    expect((await use(before)).status).toBe(200); // signed with the old key, still inside the overlap
    const fresh = await mintToken(w.client, next);
    expect(decodeJwt(fresh)[THUMBPRINT_CLAIM]).toBe(next.thumbprint);
    expect((await use(fresh)).status).toBe(200);
    expect((await mintWith(w.client, w.client.key)).status).toBe(200); // the old key still mints inside the overlap
  });

  it('a token minted with the old key at 23h50m is refused at its next request after 24h01m, though the token itself is unexpired', async () => {
    const w = await world();
    const admin = await w.stepped();
    const next = makeKey('ES256');
    const rotatedAt = clock.now().getTime();
    expect((await rotateTo(admin, w.client, next)).status).toBe(200);

    clock.advance(OVERLAP_MS - 10 * MIN); // 23h50m into the overlap
    const lateToken = await mintToken(w.client, w.client.key);
    expect((await use(lateToken)).status).toBe(200);

    clock.advance(11 * MIN); // 24h01m: the overlap is over
    expect(clock.now().getTime()).toBe(rotatedAt + OVERLAP_MS + MIN);
    // the token's own 15 minutes are NOT what refuses it: it was minted 11 minutes ago
    expect((decodeJwt(lateToken).exp as number) * 1000).toBeGreaterThan(clock.now().getTime());
    expect((await use(lateToken)).status).toBe(401); // auth.ts per request, not the token endpoint

    await refusedAtEndpoint(await mintWith(w.client, w.client.key)); // and no new token with the old key
    const good = await mintToken(w.client, next); // the new key is untouched by the old key's end
    expect((await use(good)).status).toBe(200);
  });

  it('the overlap ends exactly at 24 hours: one second before the old key still works, at 24h it does not', async () => {
    const w = await world();
    const admin = await w.stepped();
    expect((await rotateTo(admin, w.client, makeKey('ES256'))).status).toBe(200);
    clock.advance(OVERLAP_MS - 1000);
    const lastGood = await mintToken(w.client, w.client.key);
    expect((await use(lastGood)).status).toBe(200);
    clock.advance(1000); // exactly previous_key_expires_at
    await refusedAtEndpoint(await mintWith(w.client, w.client.key));
    expect((await use(lastGood)).status).toBe(401);
  });

  it('only one generation back is ever valid: after a second rotation the first key is refused at the endpoint and per request', async () => {
    const w = await world();
    const k2 = makeKey('ES256');
    const k3 = makeKey('EdDSA');
    const oldToken = await mintToken(w.client);
    const admin = await w.stepped();
    expect((await rotateTo(admin, w.client, k2)).status).toBe(200);
    expect((await revokeOverlap(await w.plain(), w.client)).ok).toBe(true); // ends the overlap so a second rotation is allowed
    expect((await rotateTo(admin, w.client, k3)).status).toBe(200);
    // the first key is two generations back: refused for minting and for the token it signed earlier
    await refusedAtEndpoint(await mintWith(w.client, w.client.key));
    expect((await use(oldToken)).status).toBe(401);
    // the second key is the previous one now, and still works inside the new overlap
    expect((await use(await mintToken(w.client, k2))).status).toBe(200);
    expect((await use(await mintToken(w.client, k3))).status).toBe(200);
  });
});

describe('ending the overlap now (the path for a compromised key)', () => {
  it('a still-valid token signed with the old key is refused at its very next request, with no step-up needed; the new key is untouched', async () => {
    const w = await world();
    const next = makeKey('ES256');
    expect((await rotateTo(await w.stepped(), w.client, next)).status).toBe(200);
    const oldToken = await mintToken(w.client, w.client.key); // during the overlap
    const newToken = await mintToken(w.client, next);
    expect((await use(oldToken)).status).toBe(200);

    const res = await revokeOverlap(await w.plain(), w.client); // a session with no second factor at all
    expect([200, 204], await res.clone().text()).toContain(res.status);

    expect((await use(oldToken)).status).toBe(401); // the token itself has ~15 minutes left
    expect((decodeJwt(oldToken).exp as number) * 1000).toBeGreaterThan(clock.now().getTime());
    expect((await use(newToken)).status).toBe(200);
    await refusedAtEndpoint(await mintWith(w.client, w.client.key));
    expect((await mintWith(w.client, next)).status).toBe(200);
  });
});

describe('disable', () => {
  it('a token minted before is refused at its next request, a new token is refused, and no second factor was needed', async () => {
    const w = await world();
    const sibling = await registerClient(t.db, w.tenant, { permissions: ['locations.view'] });
    const token = await mintToken(w.client);
    const siblingToken = await mintToken(sibling);
    expect((await use(token)).status).toBe(200);

    const res = await disable(await w.plain(), w.client);
    expect([200, 204], await res.clone().text()).toContain(res.status);

    expect((await use(token)).status).toBe(401);
    await refusedAtEndpoint(await mintWith(w.client, w.client.key));
    expect((await use(siblingToken)).status).toBe(200); // another client of the tenant is untouched
    const row = await t.db.withTenant(w.tenant.tenantId, ({ db }) =>
      db.selectFrom('iam.service_client').selectAll().where('id', '=', w.client.id).executeTakeFirstOrThrow(),
    );
    expect((row as Json).status).toBe('disabled');
    expect((row as Json).disabled_at).not.toBeNull();
  });

  it('is one way: there is no route that enables a client again, and a rotation does not revive a disabled one', async () => {
    const w = await world();
    const admin = await w.stepped();
    expect((await disable(admin, w.client)).ok).toBe(true);
    for (const path of ['enable', 'reactivate', 'restore']) {
      const res = await sfCall(api, admin, 'POST', `${BASE}/${w.client.id}/${path}`);
      expect(res.status, path).toBe(404);
    }
    const patch = await sfCall(
      api,
      admin,
      'PATCH',
      `${BASE}/${w.client.id}`,
      { status: 'active' },
      {
        'content-type': 'application/merge-patch+json',
        'if-match': '"x"',
      },
    );
    expect([404, 405]).toContain(patch.status);
    // a rotation attempt on the disabled client (if the route accepts it) never makes it mint again
    await rotateTo(admin, w.client, makeKey('ES256'));
    await refusedAtEndpoint(await mintWith(w.client, w.client.key));
    const row = await t.db.withTenant(w.tenant.tenantId, ({ db }) =>
      db
        .selectFrom('iam.service_client')
        .select('status')
        .where('id', '=', w.client.id)
        .executeTakeFirstOrThrow(),
    );
    expect(row.status).toBe('disabled');
  });
});
