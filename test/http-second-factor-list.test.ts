// M10-09: GET /v1/me/second-factor/totp, the signed-in person's OWN authenticator apps (so the second-factor screen can
// show what is enrolled). Written from the coordinator's brief BEFORE the code exists. It sits beside the M10-04 file
// (test/http-second-factor.test.ts) and uses its helpers.
//
// The contract these tests assume (a name that must change is changed here with a reason):
//   GET /v1/me/second-factor/totp  -> 200 { data: [ { id, kind, status, created_at, confirmed_at } ] }, Cache-Control no-store
//   * a signed-in person (Membership session), no permission code, NO step-up (reading your own metadata)
//   * only ACTIVE credentials are listed (a revoked one is gone for good, a pending one is a half-finished step that
//     expires in 10 minutes and holds nothing to manage); oldest first. An empty list is 200 { data: [] }.
//   * identity-scoped, not tenant-scoped: iam.identity_credential has no tenant_id. The rows are the caller's identity's
//     alone; another person's (same tenant or not) never appear.
//   * the answer carries NO secret material: not the Base32 secret, the otpauth URI, the sealed ciphertext, nor the
//     internals (algorithm, digits, period, last accepted step).
//   * a service client has no person: refused 401/403.
// A new path and schema are additive in api/openapi.yaml (no oasdiff breaking change). Synthetic data only.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember as addStaff } from '../src/platform/identity/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { type ApiHarness, makeServiceClient, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import {
  codeAt,
  credentialsOf,
  enrol,
  enrollBegin,
  enrollConfirm,
  freshFactor,
  identityOfMembership,
  removeCredential,
  SF,
  secretOf,
  setStamp,
  sfCall,
} from './support/second-factor.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const LIST = `${SF}/totp`;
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
const newTenant = () => makeTenant(t.db, `Second factor list ${++seq}`, 'AE');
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
  it('api/openapi.yaml documents GET /v1/me/second-factor/totp and a TotpCredentialSummary that holds no secret field', () => {
    const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as Json;
    const op = spec.paths[LIST]?.get;
    expect(op, 'GET operation').toBeDefined();
    expect(Object.keys(op.responses)).toContain('200');
    expect(JSON.stringify(op.responses['200'])).toMatch(/TotpCredential/);
    const summary = spec.components.schemas.TotpCredentialSummary;
    expect(summary, 'TotpCredentialSummary').toBeDefined();
    expect(Object.keys(summary.properties).sort()).toEqual(KEYS);
    expect([...summary.required].sort()).toEqual(KEYS);
    expect(summary.additionalProperties).toBe(false);
    // the existing four operations are untouched (additive change only)
    expect(Object.keys(spec.paths[`${SF}/totp/enroll`])).toContain('post');
    expect(Object.keys(spec.paths[`${SF}/verify`])).toContain('post');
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

describe('listing my authenticator apps', () => {
  it('a person with nothing enrolled gets 200 with an empty list (not 404), never cached', async () => {
    const tenant = await newTenant();
    const res = await list(await adminSession(tenant));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toEqual({ data: [] });
  });

  it('an enrolled app is listed active with exactly id, kind, status, created_at and confirmed_at, and needs no fresh factor; two apps come oldest first', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const first = await enrol(api, cookie);
    expect((await freshFactor(api, cookie, first.secret)).ok).toBe(true);
    const second = await enrol(api, cookie); // a second app needs the fresh factor just made
    await setStamp(t, cookie, null); // now the session has NO stamp: listing must still work (no step-up)
    const res = await list(cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Json;
    expect(body.data.map((r: Json) => r.id)).toEqual([first.id, second.id]);
    for (const row of body.data) {
      expect(Object.keys(row).sort()).toEqual(KEYS);
      expect(row).toMatchObject({ kind: 'totp', status: 'active' });
      expect(new Date(row.created_at).toString()).not.toBe('Invalid Date');
      expect(new Date(row.confirmed_at).toString()).not.toBe('Invalid Date');
    }
  });

  it('only active apps are listed: a removed (revoked) one and a half-finished (pending) one are not, and the removal shows at once', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const identityId = await identityOfMembership(t, tenant.tenantId, tenant.adminMembershipId as string);
    const a = await enrol(api, cookie);
    expect((await freshFactor(api, cookie, a.secret)).ok).toBe(true);
    const b = await enrol(api, cookie);
    expect(await idsOf(await list(cookie))).toEqual([a.id, b.id]);

    expect((await removeCredential(api, cookie, a.id)).ok).toBe(true);
    const pending = (await (await enrollBegin(api, cookie)).json()) as Json; // begun, never confirmed
    const rows = await credentialsOf(t, identityId);
    expect(rows.map((r) => r.status).sort()).toEqual(['active', 'pending', 'revoked']); // the three states do exist
    expect(await idsOf(await list(cookie))).toEqual([b.id]);
    expect(await idsOf(await list(cookie))).not.toContain(pending.id);
  });

  it('isolation: each person sees only their own apps, in the same tenant and in another; the others still see theirs (the test cannot pass by seeing nothing)', async () => {
    const A = await newTenant();
    const B = await newTenant();
    const x = await enrol(api, await adminSession(A));
    const xCookie = await adminSession(A);
    const staff = await addStaff(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: 'second.factor.list.y@example.com',
    });
    const yCookie = await makeSession(t.db, A.tenantId, staff.membershipId, clock.now(), ['locations.view']);
    const y = await enrol(api, yCookie); // same tenant, other person: any signed-in person may enrol
    const zCookie = await adminSession(B);
    const z = await enrol(api, zCookie); // other tenant, other person

    expect(await idsOf(await list(xCookie))).toEqual([x.id]);
    expect(await idsOf(await list(yCookie))).toEqual([y.id]);
    expect(await idsOf(await list(zCookie))).toEqual([z.id]);
  });

  it('the answer holds no secret material: not the Base32 secret, the otpauth URI, the sealed ciphertext, nor the credential internals', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const identityId = await identityOfMembership(t, tenant.tenantId, tenant.adminMembershipId as string);
    const begun = (await (await enrollBegin(api, cookie)).json()) as Json;
    const secret = secretOf(begun);
    expect((await enrollConfirm(api, cookie, begun.id, codeAt(secret, clock.now()))).ok).toBe(true);
    const text = await (await list(cookie)).text();
    const rows = await credentialsOf(t, identityId);
    expect(text).toContain(begun.id); // the credential IS listed, so the absence checks below mean something
    expect(text).not.toContain(begun.secret);
    expect(text).not.toContain(begun.otpauth_uri ?? 'otpauth://');
    expect(text).not.toContain('otpauth');
    expect(text).not.toContain(secret.toString('hex'));
    for (const row of rows) {
      expect(text).not.toContain(row.secret_ciphertext.toString('hex'));
      expect(text).not.toContain(row.secret_ciphertext.toString('base64'));
    }
    for (const word of [
      'secret',
      'ciphertext',
      'algorithm',
      'digits',
      'period',
      'last_accepted',
      'revoked_reason',
      'identity_id',
    ]) {
      expect(text, word).not.toContain(word);
    }
  });
});
