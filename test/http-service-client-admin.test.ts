// M10-05 (PADR-092): the service-client admin API, create / rotate / end the overlap / disable / grants. Written from the
// approved plan (.orchestration/M10-05/03-plan.md, "Tests") and PADR-092 Decisions 3 to 9, BEFORE the code exists. Everything
// goes through the HTTP contract (field names: header of test/support/service-client.ts; keys: service-client-keys.ts).
//
// What is proved: create and rotate need a fresh second factor and disable and ending an overlap do not; a stale If-Match is a
// 412 and an active overlap is a 409 `key_overlap_active` (two distinct cases); two rotations at the same moment give exactly
// one success; the permission `service_clients.manage` and a Membership caller are required on every route; another tenant's
// client answers byte-identically to an unknown one on every route and its row is left unchanged while the other tenant
// still sees its own; exactly four audit actions, with no key material in any audit row or log line.
// New Problem codes `invalid_client`, `key_overlap_active`, `invalid_jwk` trip the oasdiff gate in GitHub CI: the owner
// approves that ignore line. Synthetic data only.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { SUPPORTED_SCHEMA } from '../src/platform/db/schema-version.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { loadGrants } from '../src/platform/policy/grants.ts';
import { ensureTenantAdminRole, platformPermissions } from '../src/platform/policy/index.ts';
import { type ApiHarness, grantPermissions, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { setStamp, sfCall } from './support/second-factor.ts';
import {
  adminCookie,
  BASE,
  bearerCall,
  type Json,
  MANAGE,
  makeCookieSecondFactorFresh,
  NEVER,
  postToken,
  registerClient,
  registerLegacyClient,
  type Tenant,
  tokenForm,
  whole,
} from './support/service-client.ts';
import { makeKey, OVERLAP_MS, type TestKey } from './support/service-client-keys.ts';

const BIG = { partnerPerMinute: 1_000_000, uiPerMinute: 1_000_000, preAuthPerMinute: 1_000_000 };
const MIN = 60_000;
const clock = new TestClock('2026-12-14T08:00:00Z');
const logs: string[] = [];
const keyMaterialSeen: string[] = [];
let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let seq = 0;
let root: ReturnType<TestDb['raw']>;

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, { logSink: (l) => logs.push(l), rateLimit: BIG });
  A = await makeTenant(t.db, 'Service client admin A', 'AE');
  B = await makeTenant(t.db, 'Service client admin B', 'IN');
  root = t.raw('postgres');
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---------- helpers ----------

const fresh = async (tenant: Tenant, perms?: string[]) => {
  const cookie = await adminCookie(t.db, tenant, clock, perms);
  await makeCookieSecondFactorFresh(t, cookie, clock.now());
  return cookie;
};
const plain = (tenant: Tenant, perms?: string[]) => adminCookie(t.db, tenant, clock, perms);
const newTenant = () => makeTenant(t.db, `Service client admin X${++seq}`, 'AE');

function bodyFor(tenant: Tenant, key: TestKey = makeKey('ES256'), over: Json = {}) {
  keyMaterialSeen.push(String(key.publicJwk.x ?? key.publicJwk.n), String(key.privateJwk.d ?? ''));
  return {
    name: `Calendar bridge ${++seq}`,
    purpose: 'Reads appointments for the calendar bridge',
    owner_membership_id: tenant.adminMembershipId,
    public_jwk: key.publicJwk,
    ...over,
  };
}
const create = (cookie: string, body: Json, headers: Record<string, string> = {}) =>
  sfCall(api, cookie, 'POST', BASE, body, headers);
const detail = (cookie: string, id: string) => sfCall(api, cookie, 'GET', `${BASE}/${id}`);
const etagOf = async (cookie: string, id: string) => {
  const res = await detail(cookie, id);
  expect(res.status, await res.clone().text()).toBe(200);
  return res.headers.get('etag') as string;
};
const rotate = async (cookie: string, id: string, key: TestKey, ifMatch?: string) => {
  keyMaterialSeen.push(String(key.publicJwk.x ?? key.publicJwk.n));
  return sfCall(
    api,
    cookie,
    'POST',
    `${BASE}/${id}/rotate-key`,
    { public_jwk: key.publicJwk },
    { 'if-match': ifMatch ?? (await etagOf(cookie, id)) },
  );
};
const revoke = async (cookie: string, id: string) =>
  sfCall(api, cookie, 'POST', `${BASE}/${id}/previous-key/revoke`, undefined, {
    'if-match': await etagOf(cookie, id),
  });
const disable = async (cookie: string, id: string) =>
  sfCall(api, cookie, 'POST', `${BASE}/${id}/disable`, undefined, { 'if-match': await etagOf(cookie, id) });
const json = async (res: Response) => (await res.json()) as Json;

const rowOf = async (id: string) =>
  (await (await root).query(`select * from iam.service_client where id = $1`, [id])).rows[0] as
    | Json
    | undefined;
const countClients = async (tenant: Tenant) =>
  Number(
    (
      await (
        await root
      ).query(`select count(*) as n from iam.service_client where tenant_id = $1`, [tenant.tenantId])
    ).rows[0].n,
  );
const auditRows = async (tenant: Tenant, prefix = 'service_client.') =>
  (
    await (
      await root
    ).query(`select * from platform.audit_log where tenant_id = $1 and action like $2 order by at, id`, [
      tenant.tenantId,
      `${prefix}%`,
    ])
  ).rows as Json[];
const mintWith = (c: { clientId: string }, key: TestKey) =>
  postToken(api, tokenForm({ clientId: c.clientId, key }, clock.now()));

// ---------- the contract ----------

describe('the contract', () => {
  it('api/openapi.yaml documents the new operations and the three new Problem codes', () => {
    const raw = readFileSync('api/openapi.yaml', 'utf8');
    const spec = yaml.load(raw) as { paths: Record<string, Record<string, unknown>> };
    const has = (path: string, method: string) => Object.keys(spec.paths[path] ?? {}).includes(method);
    expect(has('/v1/oauth/token', 'post')).toBe(true);
    expect(has('/v1/service-clients', 'post')).toBe(true);
    expect(has('/v1/service-clients', 'get')).toBe(true);
    expect(has('/v1/service-clients/{id}', 'get')).toBe(true);
    expect(has('/v1/service-clients/{id}/rotate-key', 'post')).toBe(true);
    expect(has('/v1/service-clients/{id}/previous-key/revoke', 'post')).toBe(true);
    expect(has('/v1/service-clients/{id}/disable', 'post')).toBe(true);
    expect(has('/v1/service-clients/{id}/grants', 'get')).toBe(true);
    for (const code of ['invalid_client', 'key_overlap_active', 'invalid_jwk'])
      expect(raw, code).toMatch(new RegExp(`^\\s+- ${code}$`, 'm'));
  });

  it('the new codes carry the statuses the plan names (409 overlap, 400 private JWK, 400 or 401 invalid client)', () => {
    const p = PROBLEMS as Record<string, { status: number } | undefined>;
    expect(p.key_overlap_active?.status).toBe(409);
    expect(p.invalid_jwk?.status).toBe(400);
    expect([400, 401]).toContain(p.invalid_client?.status);
  });

  it('the schema gate moved to 59 (the build reads the new columns) and the migrated database is at it', async () => {
    expect(SUPPORTED_SCHEMA.min).toBeGreaterThanOrEqual(59);
    const r = await (await root).query('select platform.schema_version() as v');
    expect(Number(r.rows[0].v)).toBeGreaterThanOrEqual(59);
  });

  it('service_clients.manage is a platform permission, and the Tenant admin role holds it', async () => {
    const catalogue = platformPermissions();
    expect(catalogue.list().map((d) => d.key)).toContain(MANAGE);
    const tenant = await newTenant();
    await ensureTenantAdminRole(t.db, {
      tenantId: tenant.tenantId,
      membershipId: tenant.adminMembershipId as string,
      catalogue,
    });
    const grants = await t.db.withTenant(tenant.tenantId, (tx) =>
      loadGrants(tx, catalogue, { kind: 'membership', id: tenant.adminMembershipId as string }, clock.now()),
    );
    expect(grants.has(MANAGE)).toBe(true);
  });
});

// ---------- create ----------

describe('create', () => {
  it('registers a client: a sc1 client_id for this tenant, the key stored as sent, thumbprints only in the answer, and it can mint at once', async () => {
    const key = makeKey('ES256');
    const before = await countClients(A);
    const res = await create(await fresh(A), bodyFor(A, key, { name: 'Recall sender' }));
    expect(res.status, await res.clone().text()).toBe(201);
    expect(res.headers.get('etag')).toMatch(/^(W\/)?".+"$/);
    const text = await res.clone().text();
    const made = (await res.json()) as Json;
    expect(made.client_id).toMatch(new RegExp(`^sc1\\.${A.tenantId}\\.[A-Za-z0-9_-]{16,}$`));
    expect(made).toMatchObject({
      name: 'Recall sender',
      owner_membership_id: A.adminMembershipId,
      status: 'active',
      auth_method: 'private_key_jwt',
      public_key_thumbprint: key.thumbprint,
      previous_key_thumbprint: null,
      previous_key_expires_at: null,
    });
    // thumbprints only: the key's own coordinates are not in the answer
    expect(text).not.toContain(String(key.publicJwk.x));
    expect(await countClients(A)).toBe(before + 1);
    const row = await rowOf(made.id);
    expect(row.public_jwk).toEqual(key.publicJwk);
    expect(row.public_key_thumbprint).toBe(key.thumbprint);
    expect(row.owner_membership_id).toBe(A.adminMembershipId);
    expect(row.previous_public_jwk).toBeNull();
    // and the registered public key is the one the token endpoint verifies against
    expect((await mintWith({ clientId: made.client_id }, key)).status).toBe(200);
  });

  it('without a fresh second factor it is a 403 second_factor_required and nothing is written', async () => {
    const before = await countClients(A);
    const none = await create(await plain(A), bodyFor(A)); // no factor at all
    expect(none.status).toBe(403);
    expect((await json(none)).code).toBe('second_factor_required');
    const stale = await plain(A);
    await makeCookieSecondFactorFresh(t, stale, clock.now());
    await setStamp(t, stale, new Date(clock.now().getTime() - 11 * MIN)); // verified 11 minutes ago
    const old = await create(stale, bodyFor(A));
    expect(old.status).toBe(403);
    expect((await json(old)).code).toBe('second_factor_required');
    expect(await countClients(A)).toBe(before);
    // control: with a fresh factor the same body is accepted
    expect((await create(await fresh(A), bodyFor(A))).status).toBe(201);
  });

  it.each([
    ['d on an EC key', (k: TestKey) => ({ ...k.publicJwk, d: k.privateJwk.d })],
    ['a full private EC key', (k: TestKey) => k.privateJwk],
    ['a full private RSA key', () => makeKey('RS256').privateJwk],
    ['a full private Ed25519 key', () => makeKey('EdDSA').privateJwk],
    ['k on a symmetric key', () => ({ kty: 'oct', k: 'c2VjcmV0LWJ5dGVzLWZvci10ZXN0cw' })],
    ['p on a public key', (k: TestKey) => ({ ...k.publicJwk, p: 'AQAB' })],
    ['qi on a public key', (k: TestKey) => ({ ...k.publicJwk, qi: 'AQAB' })],
  ])(
    'a JWK with private members (%s) is refused 400 invalid_jwk and never stored or echoed',
    async (_n, make) => {
      const key = makeKey('ES256');
      const jwk = make(key) as Json;
      const before = await countClients(A);
      const res = await create(await fresh(A), bodyFor(A, key, { public_jwk: jwk }));
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(JSON.parse(text).code).toBe('invalid_jwk');
      for (const member of ['d', 'k']) if (jwk[member]) expect(text).not.toContain(jwk[member]);
      expect(await countClients(A)).toBe(before);
      keyMaterialSeen.push(
        ...['d', 'k', 'p', 'qi'].map((m) => jwk[m]).filter((v) => typeof v === 'string' && v.length > 8),
      );
    },
  );

  it('a body that is not a usable public key, or has bad fields, is a 400 and writes nothing', async () => {
    const cookie = await fresh(A);
    const key = makeKey('ES256');
    const long = (n: number) => 'x'.repeat(n);
    const bad: Json[] = [
      { public_jwk: 'not-an-object' },
      { public_jwk: { kty: 'EC' } },
      { public_jwk: undefined },
      { name: '' },
      { name: long(101) },
      { purpose: '' },
      { purpose: long(501) },
      { name: undefined },
      { purpose: undefined },
      { owner_membership_id: undefined },
      { owner_membership_id: 'not-a-uuid' },
      { surprise: 'field' },
    ];
    const before = await countClients(A);
    for (const over of bad) {
      const res = await create(cookie, bodyFor(A, key, over));
      expect(res.status, JSON.stringify(over)).toBe(400);
    }
    expect(await countClients(A)).toBe(before);
    // the limits themselves are accepted: 100 and 500 characters
    const edge = await create(cookie, bodyFor(A, makeKey('ES256'), { name: long(100), purpose: long(500) }));
    expect(edge.status, await edge.clone().text()).toBe(201);
  });

  it("an owner that is not a Membership of this tenant (another tenant's, or unknown) is a 4xx, never a 500, and writes nothing", async () => {
    const cookie = await fresh(A);
    // control: a Membership of this tenant is accepted, so the refusals below are about the owner and not a missing route
    expect((await create(cookie, bodyFor(A))).status).toBe(201);
    const before = await countClients(A);
    for (const owner of [B.adminMembershipId, NEVER]) {
      const res = await create(cookie, bodyFor(A, makeKey('ES256'), { owner_membership_id: owner }));
      expect([400, 404, 422], String(owner)).toContain(res.status);
    }
    expect(await countClients(A)).toBe(before);
  });

  it('the same Idempotency-Key and body replays the first answer and writes one client; a different body is a 422', async () => {
    const cookie = await fresh(A);
    const body = bodyFor(A);
    const key = crypto.randomUUID();
    const before = await countClients(A);
    const first = await create(cookie, body, { 'idempotency-key': key });
    const again = await create(cookie, body, { 'idempotency-key': key });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(await json(again)).toEqual(await json(first));
    expect(await countClients(A)).toBe(before + 1);
    const different = await create(cookie, bodyFor(A), { 'idempotency-key': key });
    expect(different.status).toBe(422);
  });
});

// ---------- read ----------

describe('list and detail', () => {
  it('shows a client with thumbprints and no key coordinates, with an ETag; a legacy row without a key shows nulls and can be disabled', async () => {
    const tenant = await newTenant();
    const cookie = await plain(tenant);
    const c = await registerClient(t.db, tenant);
    const legacy = await registerLegacyClient(t.db, tenant);

    const one = await detail(cookie, c.id);
    expect(one.status).toBe(200);
    expect(one.headers.get('etag')).toBeTruthy();
    const text = await one.clone().text();
    expect((await one.json()) as Json).toMatchObject({
      id: c.id,
      client_id: c.clientId,
      public_key_thumbprint: c.key.thumbprint,
    });
    expect(text).not.toContain(String(c.key.publicJwk.x));

    const list = await json(await sfCall(api, cookie, 'GET', BASE));
    const ids = (list.data as Json[]).map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining([c.id, legacy.id]));
    const legacyView = (list.data as Json[]).find((r) => r.id === legacy.id);
    expect(legacyView.public_key_thumbprint).toBeNull();
    expect((await disable(cookie, legacy.id)).ok).toBe(true);
    expect((await rowOf(legacy.id)).status).toBe('disabled');
  });
});

// ---------- rotate ----------

describe('rotate', () => {
  it('moves the current key to previous for 24 hours, accepts the new key at once, and audits key_rotated once', async () => {
    const tenant = await newTenant();
    const c = await registerClient(t.db, tenant);
    const cookie = await fresh(tenant);
    const next = makeKey('EdDSA');
    const e0 = await etagOf(cookie, c.id);
    const res = await rotate(cookie, c.id, next, e0);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await json(res);
    expect(body.public_key_thumbprint).toBe(next.thumbprint);
    expect(body.previous_key_thumbprint).toBe(c.key.thumbprint);
    expect(new Date(body.previous_key_expires_at).getTime()).toBe(clock.now().getTime() + OVERLAP_MS);
    expect(res.headers.get('etag')).not.toBe(e0);

    const row = await rowOf(c.id);
    expect(row.public_jwk).toEqual(next.publicJwk);
    expect(row.previous_public_jwk).toEqual(c.key.publicJwk);
    expect(row.previous_key_thumbprint).toBe(c.key.thumbprint);
    expect(new Date(row.key_rotated_at).getTime()).toBe(clock.now().getTime());
    expect((await mintWith(c, next)).status).toBe(200); // new key at once
    expect((await mintWith(c, c.key)).status).toBe(200); // old key inside the overlap

    const rows = await auditRows(tenant);
    expect(rows.map((r) => r.action)).toEqual(['service_client.key_rotated']);
    expect(rows[0]).toMatchObject({
      entity_id: c.id,
      actor_type: 'membership',
      actor_id: tenant.adminMembershipId,
    });
  });

  it('an active client with no key at all gets its first key from the API: no previous key, no overlap, it mints at once, and key_rotated is audited once', async () => {
    const tenant = await newTenant();
    const legacy = await registerLegacyClient(t.db, tenant);
    const cookie = await fresh(tenant);
    expect((await rowOf(legacy.id)).public_key_thumbprint).toBeNull();
    const res = await rotate(cookie, legacy.id, legacy.key);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await json(res);
    expect(body.public_key_thumbprint).toBe(legacy.key.thumbprint);
    expect(body.previous_key_thumbprint).toBeNull();
    expect(body.previous_key_expires_at).toBeNull();
    const row = await rowOf(legacy.id);
    expect(row.public_jwk).toEqual(legacy.key.publicJwk);
    expect(row.previous_public_jwk).toBeNull();
    expect((await mintWith(legacy, legacy.key)).status).toBe(200);
    expect((await auditRows(tenant)).map((r) => r.action)).toEqual(['service_client.key_rotated']);
  });

  it('a caller without service_clients.manage cannot give an active client its first key: 403 forbidden, and the row and the audit rows stay as they were', async () => {
    const tenant = await newTenant();
    const legacy = await registerLegacyClient(t.db, tenant);
    // a session that never held the permission (a session of the same Membership that did would add it)
    const cookie = await fresh(tenant, ['locations.view']);
    const rowBefore = await rowOf(legacy.id);
    const auditBefore = await auditRows(tenant, '');
    const denied = await rotate(cookie, legacy.id, legacy.key, '"x"');
    expect(denied.status, await denied.clone().text()).toBe(403);
    expect((await json(denied)).code).toBe('forbidden');
    expect(await rowOf(legacy.id)).toEqual(rowBefore);
    expect((await rowOf(legacy.id)).public_key_thumbprint).toBeNull();
    expect(await auditRows(tenant, '')).toEqual(auditBefore);
  });

  it('needs If-Match: without it a 428', async () => {
    const tenant = await newTenant();
    const c = await registerClient(t.db, tenant);
    const res = await sfCall(api, await fresh(tenant), 'POST', `${BASE}/${c.id}/rotate-key`, {
      public_jwk: makeKey('ES256').publicJwk,
    });
    expect(res.status).toBe(428);
    expect((await rowOf(c.id)).public_key_thumbprint).toBe(c.key.thumbprint);
  });

  it('while an overlap is active a second rotation is a 409 key_overlap_active, with the right ETag, and changes nothing', async () => {
    const tenant = await newTenant();
    const c = await registerClient(t.db, tenant);
    const cookie = await fresh(tenant);
    const k2 = makeKey('ES256');
    expect((await rotate(cookie, c.id, k2)).status).toBe(200);
    const snapshot = await rowOf(c.id);
    const res = await rotate(cookie, c.id, makeKey('ES256')); // If-Match read just now: current, not stale
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe('key_overlap_active');
    expect(await rowOf(c.id)).toEqual(snapshot);
    expect((await auditRows(tenant)).map((r) => r.action)).toEqual(['service_client.key_rotated']);
  });

  it('a stale If-Match is a 412 precondition_failed (not the 409), changes nothing, and the current ETag then succeeds', async () => {
    const tenant = await newTenant();
    const c = await registerClient(t.db, tenant);
    const cookie = await fresh(tenant);
    const e0 = await etagOf(cookie, c.id);
    expect((await rotate(cookie, c.id, makeKey('ES256'), e0)).status).toBe(200);
    const e1 = await etagOf(cookie, c.id);
    expect(e1).not.toBe(e0);
    expect((await revoke(await plain(tenant), c.id)).ok).toBe(true); // no overlap any more, so only the ETag can refuse now
    const snapshot = await rowOf(c.id);
    const stale = await rotate(cookie, c.id, makeKey('ES256'), e1);
    expect(stale.status).toBe(412);
    expect((await json(stale)).code).toBe('precondition_failed');
    expect(await rowOf(c.id)).toEqual(snapshot);
    const e2 = await etagOf(cookie, c.id);
    expect(e2).not.toBe(e1);
    expect((await rotate(cookie, c.id, makeKey('ES256'), e2)).status).toBe(200);
  });

  it('without a fresh second factor it is a 403 second_factor_required and the key is unchanged', async () => {
    const tenant = await newTenant();
    const c = await registerClient(t.db, tenant);
    const cookie = await plain(tenant);
    const snapshot = await rowOf(c.id);
    const res = await rotate(cookie, c.id, makeKey('ES256'));
    expect(res.status).toBe(403);
    expect((await json(res)).code).toBe('second_factor_required');
    expect(await rowOf(c.id)).toEqual(snapshot);
    expect(await auditRows(tenant)).toEqual([]);
  });

  it('a private key as the new key is a 400 invalid_jwk and the key is unchanged', async () => {
    const tenant = await newTenant();
    const c = await registerClient(t.db, tenant);
    const cookie = await fresh(tenant);
    const snapshot = await rowOf(c.id);
    const priv = makeKey('ES256');
    const res = await sfCall(
      api,
      cookie,
      'POST',
      `${BASE}/${c.id}/rotate-key`,
      { public_jwk: priv.privateJwk },
      {
        'if-match': await etagOf(cookie, c.id),
      },
    );
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('invalid_jwk');
    expect(await rowOf(c.id)).toEqual(snapshot);
    keyMaterialSeen.push(String(priv.privateJwk.d));
  });

  it("two rotations at the same moment: exactly one succeeds, the others get 409 or 412, and the key is the winner's (repeated)", async () => {
    const tenant = await newTenant();
    const cookie = await fresh(tenant);
    for (let round = 0; round < 8; round++) {
      const c = await registerClient(t.db, tenant);
      const etag = await etagOf(cookie, c.id);
      const contenders = [makeKey('ES256'), makeKey('ES256'), makeKey('EdDSA')];
      const answers = await Promise.all(contenders.map((k) => rotate(cookie, c.id, k, etag)));
      const statuses = answers.map((r) => r.status).sort();
      expect(
        statuses.filter((s) => s === 200),
        `round ${round}: ${statuses}`,
      ).toHaveLength(1);
      for (const s of statuses) expect([200, 409, 412]).toContain(s);
      const winner = contenders[answers.findIndex((r) => r.status === 200)] as TestKey;
      const row = await rowOf(c.id);
      expect(row.public_key_thumbprint).toBe(winner.thumbprint);
      expect(row.previous_key_thumbprint).toBe(c.key.thumbprint); // never a loser's key in the overlap slot
      const rotated = (await auditRows(tenant)).filter((r) => r.entity_id === c.id);
      expect(rotated.map((r) => r.action)).toEqual(['service_client.key_rotated']);
    }
  }, 60_000);
});

// ---------- end the overlap, disable ----------

describe('end the overlap and disable need no second factor', () => {
  it('ending the overlap clears the previous key at once, leaves the current key, and audits overlap_ended once', async () => {
    const tenant = await newTenant();
    const c = await registerClient(t.db, tenant);
    const next = makeKey('ES256');
    expect((await rotate(await fresh(tenant), c.id, next)).status).toBe(200);
    const res = await revoke(await plain(tenant), c.id); // a session with no factor at all
    expect([200, 204], await res.clone().text()).toContain(res.status);
    const row = await rowOf(c.id);
    expect([row.previous_public_jwk, row.previous_key_thumbprint, row.previous_key_expires_at]).toEqual([
      null,
      null,
      null,
    ]);
    expect(row.public_key_thumbprint).toBe(next.thumbprint);
    expect((await mintWith(c, c.key)).ok).toBe(false);
    expect((await mintWith(c, next)).status).toBe(200);
    expect((await auditRows(tenant)).map((r) => r.action)).toEqual([
      'service_client.key_rotated',
      'service_client.overlap_ended',
    ]);
  });

  it('disable sets disabled and disabled_at from the platform clock, and audits disabled once', async () => {
    const tenant = await newTenant();
    const c = await registerClient(t.db, tenant);
    const res = await disable(await plain(tenant), c.id);
    expect([200, 204], await res.clone().text()).toContain(res.status);
    const row = await rowOf(c.id);
    expect(row.status).toBe('disabled');
    expect(new Date(row.disabled_at).getTime()).toBe(clock.now().getTime());
    expect((await mintWith(c, c.key)).ok).toBe(false);
    expect((await auditRows(tenant)).map((r) => r.action)).toEqual(['service_client.disabled']);
  });
});

// ---------- permissions ----------

describe('permissions', () => {
  const routes = (id: string, tenant: Tenant) => [
    { name: 'create', method: 'POST', path: BASE, body: () => bodyFor(tenant) },
    { name: 'list', method: 'GET', path: BASE },
    { name: 'detail', method: 'GET', path: `${BASE}/${id}` },
    {
      name: 'rotate',
      method: 'POST',
      path: `${BASE}/${id}/rotate-key`,
      body: () => ({ public_jwk: makeKey('ES256').publicJwk }),
    },
    { name: 'revoke', method: 'POST', path: `${BASE}/${id}/previous-key/revoke` },
    { name: 'disable', method: 'POST', path: `${BASE}/${id}/disable` },
    { name: 'grants', method: 'GET', path: `${BASE}/${id}/grants` },
  ];

  it('every route answers 403 forbidden to a signed-in Membership without service_clients.manage (even with a fresh factor), and changes nothing', async () => {
    const tenant = await newTenant();
    const c = await registerClient(t.db, tenant);
    const cookie = await fresh(tenant, ['locations.view']);
    const snapshot = await rowOf(c.id);
    const count = await countClients(tenant);
    for (const r of routes(c.id, tenant)) {
      const res = await sfCall(
        api,
        cookie,
        r.method,
        r.path,
        r.body?.(),
        r.method === 'GET' ? {} : { 'if-match': '"x"' },
      );
      expect(res.status, r.name).toBe(403);
      expect((await json(res)).code, r.name).toBe('forbidden');
    }
    expect(await rowOf(c.id)).toEqual(snapshot);
    expect(await countClients(tenant)).toBe(count);
    // control: the same routes with the permission are not refused
    const ok = await sfCall(api, await fresh(tenant), 'GET', `${BASE}/${c.id}`);
    expect(ok.status).toBe(200);
  });

  it('a service client cannot manage service clients: every route is 403 forbidden even when it holds service_clients.manage', async () => {
    const tenant = await newTenant();
    const target = await registerClient(t.db, tenant);
    const caller = await registerClient(t.db, tenant, { permissions: [MANAGE, 'locations.view'] });
    const token = await api.token({ tenantId: tenant.tenantId, clientId: caller.clientId });
    expect((await bearerCall(api, token, 'GET', '/v1/locations')).status).toBe(200); // the token itself is good
    const snapshot = await rowOf(target.id);
    const count = await countClients(tenant);
    for (const r of routes(target.id, tenant)) {
      const res = await bearerCall(api, token, r.method, r.path, r.body?.());
      expect(res.status, r.name).toBe(403);
      expect((await json(res)).code, r.name).toBe('forbidden');
    }
    expect(await rowOf(target.id)).toEqual(snapshot);
    expect(await countClients(tenant)).toBe(count);
  });

  it('every route is a plain 401 without credentials', async () => {
    const tenant = await newTenant();
    const c = await registerClient(t.db, tenant);
    for (const r of routes(c.id, tenant)) {
      const res = await fetch(`${api.base}${r.path}`, {
        method: r.method,
        headers: r.body ? { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() } : {},
        ...(r.body ? { body: JSON.stringify(r.body()) } : {}),
      });
      expect(res.status, r.name).toBe(401);
    }
  });
});

// ---------- isolation ----------

describe('isolation: another tenant answers like an unknown client, and its row is left alone', () => {
  it("detail, rotate, end-overlap, disable and grants of tenant A's client from tenant B are byte-identical to an unknown id", async () => {
    const a = await registerClient(t.db, A, { permissions: ['locations.view'] });
    const b = await registerClient(t.db, B, { permissions: ['locations.view'] });
    const cookieB = await fresh(B);
    const snapshot = await rowOf(a.id);

    const attempts = (id: string) => [
      () => detail(cookieB, id),
      () =>
        sfCall(
          api,
          cookieB,
          'POST',
          `${BASE}/${id}/rotate-key`,
          { public_jwk: makeKey('ES256').publicJwk },
          { 'if-match': '"x"' },
        ),
      () =>
        sfCall(api, cookieB, 'POST', `${BASE}/${id}/previous-key/revoke`, undefined, { 'if-match': '"x"' }),
      () => sfCall(api, cookieB, 'POST', `${BASE}/${id}/disable`, undefined, { 'if-match': '"x"' }),
      () => sfCall(api, cookieB, 'GET', `${BASE}/${id}/grants`),
    ];
    const names = ['detail', 'rotate', 'revoke', 'disable', 'grants'];
    const foreign = attempts(a.id);
    const unknown = attempts(NEVER);
    const malformed = attempts('not-a-uuid');
    for (let i = 0; i < names.length; i++) {
      const got = await whole(await (foreign[i] as () => Promise<Response>)());
      expect(got.status, names[i]).toBe(404);
      expect(got, names[i]).toEqual(await whole(await (unknown[i] as () => Promise<Response>)()));
      expect(got, `${names[i]} (malformed id)`).toEqual(
        await whole(await (malformed[i] as () => Promise<Response>)()),
      );
    }
    expect(await rowOf(a.id)).toEqual(snapshot); // nothing of A's changed, not even its row_version

    // B sees and manages its own: not a test that passes by seeing nothing
    const own = await detail(cookieB, b.id);
    expect(own.status).toBe(200);
    expect((await json(own)).client_id).toBe(b.clientId);
    expect((await rotate(cookieB, b.id, makeKey('ES256'))).status).toBe(200);
    expect((await sfCall(api, cookieB, 'GET', `${BASE}/${b.id}/grants`)).status).toBe(200);
  });

  it('each tenant lists only its own clients', async () => {
    const a = await registerClient(t.db, A);
    const b = await registerClient(t.db, B);
    const idsFor = async (tenant: Tenant) =>
      ((await json(await sfCall(api, await plain(tenant), 'GET', BASE))).data as Json[]).map((r) => r.id);
    const forA = await idsFor(A);
    const forB = await idsFor(B);
    expect(forA).toContain(a.id);
    expect(forA).not.toContain(b.id);
    expect(forB).toContain(b.id);
    expect(forB).not.toContain(a.id);
  });
});

// ---------- grants ----------

describe('grants', () => {
  it("lists the client's own role assignments (and no other client's, no Membership's), empty when it has none", async () => {
    const tenant = await newTenant();
    const withGrants = await registerClient(t.db, tenant, { permissions: ['locations.view'] });
    await grantPermissions(t.db, tenant.tenantId, { kind: 'service_client', id: withGrants.id }, [
      'contacts.view',
    ]);
    const other = await registerClient(t.db, tenant, { permissions: ['locations.view'] });
    const none = await registerClient(t.db, tenant);
    const cookie = await plain(tenant);

    const rolesOf = async (id: string) =>
      (
        await (
          await root
        ).query(
          `select r.name from iam.role_assignment a join iam.role r on r.id = a.role_id and r.tenant_id = a.tenant_id
            where a.service_client_id = $1`,
          [id],
        )
      ).rows.map((r) => r.name as string);
    const mine = await rolesOf(withGrants.id);
    const theirs = await rolesOf(other.id);
    expect(mine).toHaveLength(2);

    const text = JSON.stringify(
      await json(await sfCall(api, cookie, 'GET', `${BASE}/${withGrants.id}/grants`)),
    );
    for (const name of mine) expect(text).toContain(name);
    for (const name of theirs) expect(text).not.toContain(name);

    const empty = await json(await sfCall(api, cookie, 'GET', `${BASE}/${none.id}/grants`));
    expect(empty.data).toEqual([]);
  });
});

// ---------- audit and privacy ----------

describe('audit and privacy', () => {
  it('a whole lifecycle writes exactly four kinds of audit row, once each, with ids only and no key material', async () => {
    const tenant = await newTenant();
    const stepped = await fresh(tenant);
    const key = makeKey('ES256');
    const made = await json(await create(stepped, bodyFor(tenant, key)));
    const next = makeKey('EdDSA');
    expect((await rotate(stepped, made.id, next)).status).toBe(200);
    expect((await revoke(stepped, made.id)).ok).toBe(true);
    expect((await disable(stepped, made.id)).ok).toBe(true);
    // token traffic adds nothing
    expect((await mintWith({ clientId: made.client_id }, next)).ok).toBe(false); // disabled by now
    expect((await mintWith({ clientId: made.client_id }, makeKey('ES256'))).ok).toBe(false);

    const rows = await auditRows(tenant);
    expect(rows.map((r) => r.action)).toEqual([
      'service_client.created',
      'service_client.key_rotated',
      'service_client.overlap_ended',
      'service_client.disabled',
    ]);
    for (const r of rows) {
      expect(r.entity_id).toBe(made.id);
      expect(r).toMatchObject({ actor_type: 'membership', actor_id: tenant.adminMembershipId });
      const text = JSON.stringify(r);
      for (const k of [key, next]) {
        expect(text).not.toContain(String(k.publicJwk.x ?? k.publicJwk.n));
        expect(text).not.toContain(JSON.stringify(k.publicJwk));
      }
      expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/); // no JWT
    }
  });

  it('no key coordinate, private member or token reaches a log line', async () => {
    const all = logs.join('\n');
    const probes = keyMaterialSeen.filter((s) => s.length > 8 && s !== 'undefined');
    expect(probes.length).toBeGreaterThan(8);
    // not vacuous: clients were really registered through the API in this file, so there was key material to leak
    const viaApi = await (await root).query(
      `select count(*)::int as n from iam.service_client where purpose = 'Reads appointments for the calendar bridge'`,
    );
    expect(viaApi.rows[0].n).toBeGreaterThan(3);
    for (const s of probes) expect(all.includes(s)).toBe(false);
    expect(all).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./);
  });
});
