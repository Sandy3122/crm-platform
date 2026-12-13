// M10-04c: GET /v1/me/second-factor/passkey, the signed-in person's OWN passkeys, so the second-factor screen can show them
// (to remove one, and to know the 2-credential cap is reached) and a person whose only factor is a passkey does not look
// like someone with no second factor. Written BEFORE the route exists, beside test/http-second-factor-list.test.ts (the
// authenticator-app list) and with the same rigor.
//
// Why a parallel route and not a wider GET /totp: that answer's schema (TotpCredentialSummary) has `kind` as the single
// value 'totp'; adding a value to a response enum is a breaking change for oasdiff and for any generated client, and the
// two lists have different remove routes (DELETE /totp/{id}, DELETE /passkey/{id}). The existing GET /totp stays exactly
// as it is (a passkey never appears in it: asserted below).
//
// The contract these tests assume (a name that must change is changed here with a reason):
//   GET /v1/me/second-factor/passkey -> 200 { data: [ { id, kind: 'passkey', status: 'active', created_at, confirmed_at } ] }
//   Cache-Control: no-store; a signed-in person (Membership session), no permission code, NO step-up; only ACTIVE passkeys,
//   oldest first; empty is 200 { data: [] }; identity-scoped (iam.identity_credential has no tenant_id); no credential
//   material (credential id, public key, sign count, transports, aaguid); a service client has no person: 401/403.
//   api/openapi.yaml: the path with a `get`, components.schemas.PasskeyCredentialSummary (exactly the five properties, all
//   required, additionalProperties false, `kind` enum ['passkey']) and a list schema the 200 answer references.
// A new path and schemas are additive (no oasdiff breaking change). Synthetic data only.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember as addStaff } from '../src/platform/identity/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { type ApiHarness, makeServiceClient, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { PASSKEY, registerPasskey, removePasskey, tryAuthenticate } from './support/passkey.ts';
import { credentialsOf, enrol, identityOfMembership, SF, setStamp, sfCall } from './support/second-factor.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const LIST = PASSKEY;
const ADMIN_PERMS = [
  ...new Set(
    platformPermissions()
      .list()
      .map((d) => d.key),
  ),
];
const KEYS = ['confirmed_at', 'created_at', 'id', 'kind', 'status'];

const clock = new TestClock('2026-12-14T08:00:00Z');
let t: TestDb;
let api: ApiHarness;
let seq = 0;
const newTenant = () => makeTenant(t.db, `Passkey list ${++seq}`, 'AE');
const adminSession = (tenant: Tenant) =>
  makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, clock.now(), ADMIN_PERMS);
const list = (cookie: string) => sfCall(api, cookie, 'GET', LIST);
const idsOf = async (res: Response) => ((await res.json()) as Json).data.map((r: Json) => r.id);

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, { logSink: () => {} });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('the contract', () => {
  it('api/openapi.yaml documents GET /v1/me/second-factor/passkey and a PasskeyCredentialSummary that holds no credential material; the other passkey paths and the totp list are untouched', () => {
    const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as Json;
    const op = spec.paths[LIST]?.get;
    expect(op, 'GET operation').toBeDefined();
    expect(Object.keys(op.responses)).toContain('200');
    expect(JSON.stringify(op.responses['200'])).toMatch(/PasskeyCredential/);
    const summary = spec.components.schemas.PasskeyCredentialSummary;
    expect(summary, 'PasskeyCredentialSummary').toBeDefined();
    expect(Object.keys(summary.properties).sort()).toEqual(KEYS);
    expect([...summary.required].sort()).toEqual(KEYS);
    expect(summary.additionalProperties).toBe(false);
    expect(summary.properties.kind.enum).toEqual(['passkey']);
    // the totp list keeps its single-value kind (that is why this is a separate route)
    expect(spec.components.schemas.TotpCredentialSummary.properties.kind.enum).toEqual(['totp']);
    expect(Object.keys(spec.paths[`${SF}/totp`])).toContain('get');
    expect(Object.keys(spec.paths[`${PASSKEY}/{id}`])).toEqual(['delete']);
    expect(Object.keys(spec.paths[`${PASSKEY}/register/verify`])).toEqual(['post']);
  });

  it('an unauthenticated call is the plain 401, and a service client (no person) is refused', async () => {
    expect((await fetch(`${api.base}${LIST}`)).status).toBe(401);
    const tenant = await newTenant();
    const clientId = `svc-${crypto.randomUUID()}`;
    await makeServiceClient(t.db, tenant.tenantId, clientId, ADMIN_PERMS);
    const token = await api.token({ tenantId: tenant.tenantId, clientId });
    const res = await fetch(`${api.base}${LIST}`, { headers: { authorization: `Bearer ${token}` } });
    expect([401, 403]).toContain(res.status);
  });
});

describe('listing my passkeys', () => {
  it('a person with nothing enrolled gets 200 with an empty list (not 404), never cached', async () => {
    const tenant = await newTenant();
    const res = await list(await adminSession(tenant));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toEqual({ data: [] });
  });

  it('a registered passkey is listed active with exactly id, kind, status, created_at and confirmed_at, with no step-up needed; two come oldest first', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const first = await registerPasskey(api, cookie);
    expect((await tryAuthenticate(api, cookie, first.authenticator, 1)).res.ok).toBe(true);
    clock.advance(1000);
    const second = await registerPasskey(api, cookie); // a second one needs the fresh factor just made
    await setStamp(t, cookie, null); // now the session has NO stamp: listing must still work (no step-up)
    const res = await list(cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const body = (await res.json()) as Json;
    expect(body.data.map((r: Json) => r.id)).toEqual([first.id, second.id]);
    for (const row of body.data) {
      expect(Object.keys(row).sort()).toEqual(KEYS);
      expect(row).toMatchObject({ kind: 'passkey', status: 'active' });
      expect(new Date(row.created_at).toString()).not.toBe('Invalid Date');
      expect(new Date(row.confirmed_at).toString()).not.toBe('Invalid Date');
    }
  });

  it('only active passkeys are listed: a removed (revoked) one is gone at once', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const identityId = await identityOfMembership(t, tenant.tenantId, tenant.adminMembershipId as string);
    const a = await registerPasskey(api, cookie);
    expect((await tryAuthenticate(api, cookie, a.authenticator, 1)).res.ok).toBe(true);
    const b = await registerPasskey(api, cookie);
    expect(await idsOf(await list(cookie))).toEqual([a.id, b.id]);

    expect((await removePasskey(api, cookie, a.id)).status).toBe(204);
    expect((await credentialsOf(t, identityId)).map((r) => r.status).sort()).toEqual(['active', 'revoked']); // it exists, revoked
    expect(await idsOf(await list(cookie))).toEqual([b.id]);
  });

  it('the two lists are separate by kind: a passkey is not in GET /totp, an authenticator app is not in GET /passkey, and a person whose only factor is a passkey sees it here', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const pk = await registerPasskey(api, cookie);
    expect(await idsOf(await list(cookie))).toEqual([pk.id]);
    expect(await idsOf(await sfCall(api, cookie, 'GET', `${SF}/totp`))).toEqual([]);

    expect((await tryAuthenticate(api, cookie, pk.authenticator, 1)).res.ok).toBe(true);
    const app = await enrol(api, cookie); // a second factor of the other kind, allowed with the fresh passkey stamp
    expect(await idsOf(await list(cookie))).toEqual([pk.id]);
    expect(await idsOf(await sfCall(api, cookie, 'GET', `${SF}/totp`))).toEqual([app.id]);
    // a TOTP-only person gets an empty passkey list (and the control above shows the list is not simply empty)
    const other = await adminSession(await newTenant());
    await enrol(api, other);
    expect(await (await list(other)).json()).toEqual({ data: [] });
  });

  it('isolation: each person sees only their own passkeys, in the same tenant and in another; the others still see theirs (the test cannot pass by seeing nothing)', async () => {
    const A = await newTenant();
    const B = await newTenant();
    const xCookie = await adminSession(A);
    const x = await registerPasskey(api, xCookie);
    const staff = await addStaff(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: 'passkey.list.y@example.com',
    });
    const yCookie = await makeSession(t.db, A.tenantId, staff.membershipId, clock.now(), ['locations.view']);
    const y = await registerPasskey(api, yCookie); // same tenant, other person
    const zCookie = await adminSession(B);
    const z = await registerPasskey(api, zCookie); // other tenant, other person

    expect(await idsOf(await list(xCookie))).toEqual([x.id]);
    expect(await idsOf(await list(yCookie))).toEqual([y.id]);
    expect(await idsOf(await list(zCookie))).toEqual([z.id]);
  });

  it('the answer holds no credential material: not the credential id, the public key, the sign count, the transports or the aaguid', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const identityId = await identityOfMembership(t, tenant.tenantId, tenant.adminMembershipId as string);
    const pk = await registerPasskey(api, cookie);
    const text = await (await list(cookie)).text();
    const rows = await credentialsOf(t, identityId);
    expect(text).toContain(pk.id); // the passkey IS listed, so the absence checks below mean something
    const material = [
      pk.authenticator.credentialId,
      pk.authenticator.cosePublicKey,
      ...rows.flatMap((r) => [(r as Json).credential_id, (r as Json).public_key].filter(Boolean)),
    ] as Buffer[];
    for (const m of material) {
      expect(text).not.toContain(m.toString('base64url'));
      expect(text).not.toContain(m.toString('base64'));
      expect(text).not.toContain(m.toString('hex'));
    }
    for (const word of [
      'credential_id',
      'credentialId',
      'public_key',
      'publicKey',
      'sign_count',
      'counter',
      'transports',
      'aaguid',
      'secret',
      'revoked_reason',
      'identity_id',
    ]) {
      expect(text, word).not.toContain(word);
    }
  });
});
