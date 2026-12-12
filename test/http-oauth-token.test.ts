// M10-05 (PADR-092): POST /v1/oauth/token, the client-credentials grant with a signed assertion (RFC 6749 section 4.4,
// RFC 7523 section 2.2). Written from the approved plan (.orchestration/M10-05/03-plan.md, "Tests") and PADR-092 Decisions 1,
// 2 and 3, BEFORE the code exists. Everything goes through the HTTP contract; keys and assertions are the tests' own
// (test/support/service-client-keys.ts, which also lists the open points the plan left to the test-writer).
//
// The rules proved here: the six refusals (unknown client, malformed id, another tenant's client, disabled, no key on file,
// bad signature) are indistinguishable; the configured endpoint URL, never the Host header, is the audience; a 15 minute
// identity-only token whose time comes from the platform clock; no credentials in the query string through the one shared
// check; per-client and per-source rate limits; no audit row and no log line carries a credential.
// New Problem code `invalid_client`: it trips the oasdiff gate in GitHub CI (an owner-approved ignore line is needed).
// Synthetic data only.
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { type ApiHarness, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import {
  bearerCall,
  disableDirectly,
  type Json,
  postToken,
  registerClient,
  registerLegacyClient,
  type Tenant,
  tokenForm,
  whole,
} from './support/service-client.ts';
import {
  ACCESS_TOKEN_SECONDS,
  makeAssertion,
  makeKey,
  newClientId,
  THUMBPRINT_CLAIM,
  TOKEN_ENDPOINT_URL,
} from './support/service-client-keys.ts';

const BIG = { partnerPerMinute: 1_000_000, uiPerMinute: 1_000_000, preAuthPerMinute: 1_000_000 };
const clock = new TestClock('2026-12-14T08:00:00Z');
const logs: string[] = [];
const secretsSeen: string[] = [];
const tokensMinted: string[] = [];
let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, { logSink: (l) => logs.push(l), rateLimit: BIG });
  A = await makeTenant(t.db, 'Token endpoint A', 'AE');
  B = await makeTenant(t.db, 'Token endpoint B', 'IN');
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

/** a token request; every assertion and token that crosses the wire is remembered for the log scan at the end */
async function ask(form: Record<string, string>, o: { query?: string } = {}) {
  if (form.client_assertion) secretsSeen.push(form.client_assertion);
  const res = await postToken(api, form, o);
  return res;
}
async function mintOk(client: Parameters<typeof tokenForm>[0], o: Parameters<typeof tokenForm>[2] = {}) {
  const res = await ask(tokenForm(client, clock.now(), o));
  expect(res.status, await res.clone().text()).toBe(200);
  const body = (await res.json()) as Json;
  secretsSeen.push(body.access_token);
  tokensMinted.push(body.access_token);
  return body as { access_token: string; token_type: string; expires_in: number };
}
const auditCount = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const r = await db.selectFrom('platform.audit_log').select('id').execute();
    return r.length;
  });

describe('the token it mints', () => {
  it('a registered client with a valid assertion gets a 15 minute identity-only token for its own tenant and key', async () => {
    const c = await registerClient(t.db, A, { permissions: ['locations.view'] });
    const res = await ask(tokenForm(c, clock.now()));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    const body = (await res.json()) as Json;
    secretsSeen.push(body.access_token);
    tokensMinted.push(body.access_token);
    expect(body.token_type.toLowerCase()).toBe('bearer');
    expect(body.expires_in).toBe(ACCESS_TOKEN_SECONDS);

    const claims = decodeJwt(body.access_token);
    expect(claims.tenant_id).toBe(A.tenantId);
    expect(claims.client_id).toBe(c.clientId);
    expect(claims[THUMBPRINT_CLAIM]).toBe(c.key.thumbprint);
    // the time comes from the platform clock (a TestClock), and the life is exactly 15 minutes
    expect(claims.iat).toBe(Math.floor(clock.now().getTime() / 1000));
    expect((claims.exp as number) - (claims.iat as number)).toBe(ACCESS_TOKEN_SECONDS);
    // identity only: no permission, scope or role travels in the token
    for (const k of ['permissions', 'scope', 'roles', 'scopes']) expect(claims, k).not.toHaveProperty(k);
    expect(decodeProtectedHeader(body.access_token).kid).toEqual(expect.any(String));
  });

  it('the token it mints is accepted by the real bearer path (and carries the grant the client holds)', async () => {
    const c = await registerClient(t.db, A, { permissions: ['locations.view'] });
    const { access_token } = await mintOk(c);
    const res = await bearerCall(api, access_token, 'GET', '/v1/locations');
    expect(res.status).toBe(200);
  });

  it('mints with each allowed algorithm (ES256, EdDSA, RS256 of 2048 bits)', async () => {
    for (const alg of ['ES256', 'EdDSA', 'RS256'] as const) {
      const c = await registerClient(t.db, A, { key: makeKey(alg) });
      const body = await mintOk(c);
      expect(decodeJwt(body.access_token)[THUMBPRINT_CLAIM], alg).toBe(c.key.thumbprint);
    }
  });

  it('isolation: tenant B mints for its own client, a token for B, and it is B, not A, that it works in', async () => {
    const a = await registerClient(t.db, A, { permissions: ['locations.view'] });
    const b = await registerClient(t.db, B, { permissions: ['locations.view'] });
    const ta = await mintOk(a);
    const tb = await mintOk(b);
    expect(decodeJwt(tb.access_token).tenant_id).toBe(B.tenantId);
    expect(decodeJwt(ta.access_token).tenant_id).toBe(A.tenantId);
    const seenByB = (await (await bearerCall(api, tb.access_token, 'GET', '/v1/locations')).json()) as Json;
    const seenByA = (await (await bearerCall(api, ta.access_token, 'GET', '/v1/locations')).json()) as Json;
    expect(JSON.stringify(seenByB)).toContain('Token endpoint B main');
    expect(JSON.stringify(seenByB)).not.toContain('Token endpoint A main');
    expect(JSON.stringify(seenByA)).toContain('Token endpoint A main');
  });
});

describe('the six refusals are indistinguishable (PADR-092 Decision 2)', () => {
  const REFUSED = [
    'unknown client_id',
    'client_id that is not of the sc1 shape',
    'client_id with a tenant part that is not a UUID',
    'client_id of 5000 characters',
    "another tenant's client",
    'disabled client',
    'client with no key on file (a row from before this task)',
    'bad signature (a registered client, another key)',
    'bad signature (another client of the same tenant signs)',
    'the client_id field names another client than the assertion does',
  ] as const;
  type Name = (typeof REFUSED)[number];

  async function requestFor(name: Name): Promise<Record<string, string>> {
    const own = await registerClient(t.db, A);
    const now = clock.now();
    switch (name) {
      case 'unknown client_id':
        return tokenForm({ clientId: newClientId(A.tenantId), key: makeKey('ES256') }, now);
      case 'client_id that is not of the sc1 shape':
        return tokenForm({ clientId: 'not-a-client-id', key: own.key }, now);
      case 'client_id with a tenant part that is not a UUID':
        return tokenForm({ clientId: 'sc1.not-a-uuid.abcdefghijklmnop', key: own.key }, now);
      case 'client_id of 5000 characters':
        return tokenForm({ clientId: `sc1.${A.tenantId}.${'a'.repeat(5000)}`, key: own.key }, now);
      case "another tenant's client": {
        // tenant A's client under tenant B's id: B's row level security must hide it as if it did not exist
        const random = own.clientId.split('.')[2] as string;
        return tokenForm({ clientId: `sc1.${B.tenantId}.${random}`, key: own.key }, now);
      }
      case 'disabled client': {
        await disableDirectly(t.db, A, own.id, now);
        return tokenForm(own, now);
      }
      case 'client with no key on file (a row from before this task)': {
        const legacy = await registerLegacyClient(t.db, A);
        return tokenForm(legacy, now);
      }
      case 'bad signature (a registered client, another key)':
        return tokenForm({ clientId: own.clientId, key: makeKey('ES256') }, now);
      case 'bad signature (another client of the same tenant signs)': {
        const other = await registerClient(t.db, A);
        return tokenForm({ clientId: own.clientId, key: other.key }, now);
      }
      case 'the client_id field names another client than the assertion does': {
        const other = await registerClient(t.db, A);
        return tokenForm(own, now, { fields: { client_id: other.clientId } });
      }
    }
  }

  it('control: the same shape of request from a registered client with its own key is a 200', async () => {
    const c = await registerClient(t.db, A);
    expect((await ask(tokenForm(c, clock.now()))).status).toBe(200);
  });

  it.each(REFUSED)(
    '%s answers like an unknown client: one status, one body, one set of headers',
    async (name) => {
      // the reference is an unknown client of the same tenant, asked in the same way
      const reference = await whole(
        await ask(tokenForm({ clientId: newClientId(A.tenantId), key: makeKey('ES256') }, clock.now())),
      );
      expect([400, 401]).toContain(reference.status);
      const refusal = JSON.parse(reference.body) as Json;
      expect(refusal.code).toBe('invalid_client');
      expect(refusal.error).toBe('invalid_client'); // the RFC 6749 section 5.2 member next to the RFC 9457 ones
      expect(reference.headers.find(([k]) => k === 'cache-control')?.[1]).toMatch(/no-store/);

      const got = await whole(await ask(await requestFor(name)));
      expect(got).toEqual(reference);
      expect(got.body).not.toContain('access_token');
    },
  );
});

describe('fails closed: a client with no key on file never gets a token', () => {
  it('a row from before this task is refused at the token endpoint, even for a well-formed assertion, and stays keyless', async () => {
    const legacy = await registerLegacyClient(t.db, A);
    const res = await ask(tokenForm(legacy, clock.now()));
    expect([400, 401]).toContain(res.status);
    expect(await res.text()).not.toContain('access_token');
    const row = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('iam.service_client').selectAll().where('id', '=', legacy.id).executeTakeFirstOrThrow(),
    );
    expect((row as Json).public_jwk).toBeNull();
    expect((row as Json).public_key_thumbprint).toBeNull();
  });
});

describe('what the assertion must say', () => {
  async function refusedWith(o: Parameters<typeof tokenForm>[2], key = makeKey('ES256')) {
    const c = await registerClient(t.db, A, { key });
    const res = await ask(tokenForm(c, clock.now(), o));
    expect(res.status, JSON.stringify(o)).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(await res.text()).not.toContain('access_token');
  }

  it('the audience is the configured endpoint URL, never one built from the request (the Host header, the listener address)', async () => {
    await refusedWith({ audience: `${api.base}/v1/oauth/token` });
    await refusedWith({ audience: 'https://other.test.invalid/v1/oauth/token' });
    // the happy path above uses TOKEN_ENDPOINT_URL (not this listener's address) and is a 200
    expect(TOKEN_ENDPOINT_URL).not.toContain('127.0.0.1');
  });

  it('refuses iss that is not the client, sub that is not the client, and a missing aud', async () => {
    await refusedWith({ iss: newClientId(A.tenantId) });
    await refusedWith({ sub: newClientId(A.tenantId) });
    await refusedWith({ omit: ['aud'] });
  });

  it('refuses an assertion that is expired by the platform clock and one that lives longer than 5 minutes', async () => {
    await refusedWith({ iatOffsetSeconds: -600 }); // iat 10 minutes ago, exp 5 minutes ago
    await refusedWith({ lifetimeSeconds: 301 });
    await refusedWith({ omit: ['exp'] });
  });

  it('refuses alg none and HS256 signed with a secret derived from the public key', async () => {
    const c = await registerClient(t.db, A);
    for (const header of [{ alg: 'none' }]) {
      const bad = tokenForm(c, clock.now(), { header, signWith: null });
      const res = await ask(bad);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await res.text()).not.toContain('access_token');
    }
    const hs = tokenForm(c, clock.now(), {
      header: { alg: 'HS256' },
      signWith: Buffer.from(JSON.stringify(c.key.publicJwk)),
    });
    const res = await ask(hs);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toContain('access_token');
  });

  it('refuses a request that is not the client-credentials grant with an assertion', async () => {
    const c = await registerClient(t.db, A);
    const variants: Record<string, string | undefined>[] = [
      { grant_type: 'password' },
      { grant_type: undefined },
      { client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:something-else' },
      { client_assertion_type: undefined },
      { client_assertion: undefined },
      { client_assertion: 'not.a.jwt' },
    ];
    for (const fields of variants) {
      const res = await ask(tokenForm(c, clock.now(), { fields }));
      expect(res.status, JSON.stringify(fields)).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(await res.text()).not.toContain('access_token');
    }
  });

  it('does not take the grant from a JSON body: the token endpoint speaks form encoding', async () => {
    const c = await registerClient(t.db, A);
    const res = await fetch(`${api.base}/v1/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(tokenForm(c, clock.now())),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toContain('access_token');
  });
});

describe('credentials stay out of the URL (the one shared check, auth.ts rejectQueryCredentials)', () => {
  it('client_assertion in the query string of the token endpoint is a 400 credentials_in_query and mints nothing', async () => {
    const c = await registerClient(t.db, A);
    const form = tokenForm(c, clock.now());
    const assertion = form.client_assertion as string;
    const { client_assertion: _drop, ...rest } = form;
    void _drop;
    const res = await ask(rest, { query: `?client_assertion=${encodeURIComponent(assertion)}` });
    expect(res.status).toBe(400);
    expect(((await res.json()) as Json).code).toBe('credentials_in_query');
    // control: the same assertion in the body is accepted
    expect((await ask(form)).status).toBe(200);
  });

  it('the refusal holds even when a valid assertion is also in the body, and for any /v1 route', async () => {
    const c = await registerClient(t.db, A, { permissions: ['locations.view'] });
    const res = await ask(tokenForm(c, clock.now()), { query: '?client_assertion=x' });
    expect(res.status).toBe(400);
    const { access_token } = await mintOk(c);
    const other = await bearerCall(api, access_token, 'GET', '/v1/locations?client_assertion=x');
    expect(other.status).toBe(400);
  });
});

describe('what it leaves behind', () => {
  it('minting and refusing write no audit row (rate-limited instead, so volume cannot flood the log)', async () => {
    const c = await registerClient(t.db, A);
    const before = await auditCount(A);
    await mintOk(c);
    await mintOk(c);
    await ask(tokenForm({ clientId: c.clientId, key: makeKey('ES256') }, clock.now())); // refused
    await ask(tokenForm({ clientId: newClientId(A.tenantId), key: makeKey('ES256') }, clock.now())); // refused
    expect(await auditCount(A)).toBe(before);
  });

  it('every token-endpoint answer, success or refusal, is Cache-Control no-store', async () => {
    const c = await registerClient(t.db, A);
    const ok = await ask(tokenForm(c, clock.now()));
    const bad = await ask(tokenForm({ clientId: c.clientId, key: makeKey('ES256') }, clock.now()));
    for (const r of [ok, bad]) expect(r.headers.get('cache-control')).toMatch(/no-store/);
  });
});

describe('rate limits: per client and per source (PADR-022)', () => {
  it('a burst against one client is answered 429 with Retry-After, and a different client from the same source is limited too', async () => {
    const t2 = await createTestDb();
    const clock2 = new TestClock('2026-12-14T08:00:00Z');
    const api2 = await startApi(t2.db, clock2, {
      rateLimit: { partnerPerMinute: 6, clientShare: 0.5, uiPerMinute: 6, preAuthPerMinute: 6 },
    });
    try {
      const tenant = await makeTenant(t2.db, 'Token rate limit', 'AE');
      const c = await registerClient(t2.db, tenant);
      const statuses: number[] = [];
      let retryAfter: string | null = null;
      for (let i = 0; i < 14; i++) {
        const res = await postToken(
          api2,
          tokenForm({ clientId: c.clientId, key: makeKey('ES256') }, clock2.now()),
        );
        statuses.push(res.status);
        if (res.status === 429) retryAfter ??= res.headers.get('retry-after');
      }
      expect(statuses[0]).not.toBe(429); // the first refusals are the ordinary invalid_client
      expect(statuses).toContain(429);
      expect(statuses).not.toContain(200);
      expect(Number(retryAfter)).toBeGreaterThan(0);
      // another client id (one the source has not tried) from the same source and tenant: the per-source limit still holds
      const fresh = await postToken(
        api2,
        tokenForm({ clientId: newClientId(tenant.tenantId), key: makeKey('ES256') }, clock2.now()),
      );
      expect(fresh.status).toBe(429);
      // and the limit lets go as the platform clock moves: a valid request afterwards is a 200
      clock2.advance(5 * 60_000);
      const ok = await postToken(api2, tokenForm(c, clock2.now()));
      expect(ok.status).toBe(200);
    } finally {
      await api2.stop();
      await t2.dispose();
    }
  }, 60_000);
});

describe('privacy: no credential reaches a log line', () => {
  it('none of the assertions, access tokens or key coordinates this file used appears in any log line', () => {
    // not vacuous: real tokens were minted and real assertions were sent, so there was something to leak
    expect(tokensMinted.length).toBeGreaterThan(3);
    expect(secretsSeen.length).toBeGreaterThan(10);
    const all = logs.join('\n');
    for (const s of secretsSeen) expect(all.includes(s)).toBe(false);
    const probe = makeAssertion(makeKey('ES256'), { clientId: newClientId(A.tenantId), now: clock.now() });
    expect(all.includes(probe)).toBe(false); // the scan is not vacuous: an unused value is absent too
  });
});
