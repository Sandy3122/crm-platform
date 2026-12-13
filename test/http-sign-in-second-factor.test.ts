// M10-04b (PADR-091, PADR-071 D5/D6): the second factor at sign-in. Written from the approved plan
// (.orchestration/M10-04b-04c-ui/03-plan.md, section "M10-04b") BEFORE the code exists.
//
// The contract these tests assume (the plan fixes the rules; a field name that must change is changed here with a reason):
//   * platform.tenant_sign_in_policy (tenant_id PK, required_methods text[], updated_at, updated_by_membership_id), standard RLS.
//     A tenant with no row has the default ['email_otp'].
//   * GET /v1/sign-in-policy -> 200 { required_methods: string[] };  PUT /v1/sign-in-policy { required_methods } -> 200 { required_methods }
//     both need `sign_in_policy.manage`; PUT takes CSRF + Idempotency-Key, writes ONE audit row, and refuses (400) any value
//     outside ('email_otp','totp','passkey') and any list mixing email_otp with totp/passkey, writing nothing.
//   * the one gate lives in the request pipeline (src/platform/http/auth.ts run()). For a Membership session of an admin-tier
//     identity (ADMIN_TIER_PERMISSIONS held tenant-wide) it requires: intersection(required_methods, {'email_otp'} + the kind of
//     a fresh stamp on THIS session) is non-empty. For an operator Membership it requires a fresh stamp whatever the policy says.
//     Otherwise 403 `second_factor_required`. Allowed while restricted: /v1/me/second-factor/*, GET /v1/auth/session,
//     POST /v1/auth/logout. A bearer (service client) call is never gated. /v1/auth/switch starts the new tenant's session
//     restricted: the stamp never crosses tenants.
//   * `second_factor_required` already exists (M10-04) and `/v1/sign-in-policy` is a new additive path: no new Problem code, so
//     no new oasdiff breaking line is expected. The schema gate moves to 61.
// The probe route is GET /v1/locations (any Membership with locations.view; an operator's Support template holds it).
// Synthetic data only; time from the platform clock.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { SUPPORTED_SCHEMA } from '../src/platform/db/schema-version.ts';
import {
  addStaffMember as addStaff,
  createEmailCodeProvider,
  joinOperator,
} from '../src/platform/identity/index.ts';
import { ADMIN_TIER_PERMISSIONS, platformPermissions } from '../src/platform/policy/catalogue.ts';
import {
  type ApiHarness,
  grantPermissions,
  makeServiceClient,
  makeSession,
  startApi,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { cookieFrom, OutboxMailer, testKeys } from './support/identity.ts';
import {
  type Enrolled,
  enrol,
  freshFactor,
  sessionStamp,
  setStamp,
  sfCall,
  verifyFactor,
  wrongCode,
} from './support/second-factor.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const MIN = 60_000;
const PROBE = '/v1/locations';
const POLICY = '/v1/sign-in-policy';
const ADMIN_TIER = [
  'roles.manage',
  'operator_access.manage',
  'service_clients.manage',
  'sign_in_policy.manage',
];
// every platform permission, plus the two the catalogue may not list yet: what a tenant admin holds
const ADMIN_PERMS = [
  ...new Set([
    ...platformPermissions()
      .list()
      .map((d) => d.key),
    ...ADMIN_TIER,
  ]),
];

const clock = new TestClock('2026-12-14T08:00:00Z');
let t: TestDb;
let api: ApiHarness;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;
const newTenant = () => makeTenant(t.db, `Sign-in second factor ${++seq}`, 'AE');

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  // the /v1/auth/* routes (session, logout, switch) are served only when an identity provider is given
  const identity = createEmailCodeProvider({ db: t.db, clock, mailer: new OutboxMailer(), keys: testKeys() });
  api = await startApi(t.db, clock, { identity });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---------- helpers ----------

const adminSession = (tenant: Tenant, perms: string[] = ADMIN_PERMS) =>
  makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, clock.now(), perms);

/** a second staff member of the tenant holding exactly these permissions (tenant-wide) */
async function staffSession(tenant: Tenant, perms: string[]) {
  const m = await addStaff(t.db, testKeys(), {
    tenantId: tenant.tenantId,
    email: `sign.in.sf.${++seq}@example.com`,
  });
  return makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), perms);
}

async function operatorSession(tenant: Tenant) {
  const identityId = await t.db.withPlatform(async ({ db }) => {
    const row = await db
      .insertInto('iam.identity')
      .values({
        issuer: 'https://ops.example.invalid/realms/support',
        subject: `operator-${crypto.randomUUID()}`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  const expiresAt = new Date(clock.now().getTime() + 120 * MIN);
  const membershipId = await t.db.withTenant(tenant.tenantId, (tx) =>
    joinOperator(tx, identityId, expiresAt, clock.now()),
  );
  return makeSession(t.db, tenant.tenantId, membershipId, clock.now(), []); // an operator's grants never come from roles
}

/** writes the policy row directly (owner role), so the gate tests do not depend on the PUT route */
async function setPolicy(tenant: Tenant, methods: string[]) {
  await root.query(
    `insert into platform.tenant_sign_in_policy (tenant_id, required_methods, updated_at, updated_by_membership_id)
     values ($1, $2::text[], $3, $4)
     on conflict (tenant_id) do update set required_methods = excluded.required_methods`,
    [tenant.tenantId, methods, clock.now(), tenant.adminMembershipId],
  );
}
const policyRows = async (tenant: Tenant) =>
  (
    await root.query(
      `select required_methods, updated_by_membership_id from platform.tenant_sign_in_policy where tenant_id = $1`,
      [tenant.tenantId],
    )
  ).rows as { required_methods: string[]; updated_by_membership_id: string | null }[];
const auditCount = async (tenant: Tenant) =>
  (
    await t.db.withTenant(tenant.tenantId, ({ db }) =>
      db.selectFrom('platform.audit_log').select('id').execute(),
    )
  ).length;
const auditActions = async (tenant: Tenant) =>
  (
    await t.db.withTenant(tenant.tenantId, ({ db }) =>
      db.selectFrom('platform.audit_log').select('action').orderBy('at').orderBy('id').execute(),
    )
  ).map((r) => r.action);

const probe = (cookie: string) => sfCall(api, cookie, 'GET', PROBE);
const problem = async (res: Response) => (await res.json()) as Json;
async function expectGated(res: Response, why = '') {
  expect(res.status, `gated ${why}`).toBe(403);
  expect((await problem(res)).code, `gated ${why}`).toBe('second_factor_required');
}
const stampNow = (cookie: string) => setStamp(t, cookie, clock.now());

// ---------- the contract ----------

describe('the contract', () => {
  it('ADMIN_TIER_PERMISSIONS is the one named list of four, and every code in it is registered in the catalogue (an unregistered code grants nothing)', () => {
    expect([...ADMIN_TIER_PERMISSIONS].sort()).toEqual([...ADMIN_TIER].sort());
    const catalogue = platformPermissions();
    for (const key of ADMIN_TIER) expect(catalogue.has(key), key).toBe(true);
  });

  it('api/openapi.yaml documents GET and PUT /v1/sign-in-policy; the schema gate moved to 61 and the migrated database is at it', async () => {
    const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
      paths: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(spec.paths[POLICY] ?? {}).sort()).toEqual(['get', 'put']);
    expect(SUPPORTED_SCHEMA.min).toBeGreaterThanOrEqual(61);
    const r = await root.query('select platform.schema_version() as v');
    expect(Number(r.rows[0].v)).toBeGreaterThanOrEqual(61);
  });
});

// ---------- criterion 1: the default changes nothing ----------

describe('default or absent policy: no change for a tenant-admin identity', () => {
  it('with no policy row, an admin session reaches an ordinary route and the session route as before', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    expect((await probe(cookie)).status).toBe(200);
    expect((await sfCall(api, cookie, 'GET', '/v1/auth/session')).status).toBe(200);
  });

  it("an explicit ['email_otp'] row is the same as no row (the e-mail code alone satisfies it)", async () => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['email_otp']);
    const cookie = await adminSession(tenant);
    expect((await probe(cookie)).status).toBe(200);
    expect((await sfCall(api, cookie, 'GET', POLICY)).status).toBe(200);
  });
});

// ---------- criterion 2: a tightened policy gates, and never locks out ----------

describe('tightened policy gates a tenant-admin identity that has no fresh stamp', () => {
  it.each([[['totp']], [['totp', 'passkey']], [['passkey']]])(
    'required_methods %j: a non-allow-listed route answers 403 second_factor_required, including the policy route itself',
    async (methods) => {
      const tenant = await newTenant();
      await setPolicy(tenant, methods);
      const cookie = await adminSession(tenant);
      await expectGated(await probe(cookie), 'probe');
      await expectGated(await sfCall(api, cookie, 'GET', POLICY), 'policy read');
      await expectGated(
        await sfCall(api, cookie, 'GET', '/v1/operator-access-locations'),
        'operator locations',
      );
    },
  );

  it('the gate reads the policy live: the same session passes the moment the policy goes back to email_otp, and is gated again when tightened', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    expect((await probe(cookie)).status).toBe(200);
    await setPolicy(tenant, ['totp']);
    await expectGated(await probe(cookie), 'tightened');
    await setPolicy(tenant, ['email_otp']);
    expect((await probe(cookie)).status).toBe(200);
  });

  it('no lock-out: enrolling, confirming and verifying a TOTP through the allow-listed routes clears the gate; GET /v1/auth/session works throughout', async () => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['totp']);
    const cookie = await adminSession(tenant);
    await expectGated(await probe(cookie), 'before');
    expect((await sfCall(api, cookie, 'GET', '/v1/auth/session')).status).toBe(200);
    const e = await enrol(api, cookie); // begin + confirm, both on /v1/me/second-factor/*, while restricted
    expect((await sfCall(api, cookie, 'GET', '/v1/auth/session')).status).toBe(200);
    await expectGated(await probe(cookie), 'enrolled but not verified');
    const ok = await freshFactor(api, cookie, e.secret);
    expect(ok.ok, 'verify').toBe(true);
    expect((await sessionStamp(t, cookie))?.second_factor_kind).toBe('totp');
    expect((await probe(cookie)).status).toBe(200);
    expect((await sfCall(api, cookie, 'GET', POLICY)).status).toBe(200);
  });

  it('no lock-out: a restricted session can still sign out, and the session ends', async () => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['totp']);
    const cookie = await adminSession(tenant);
    await expectGated(await probe(cookie));
    const out = await sfCall(api, cookie, 'POST', '/v1/auth/logout');
    expect(out.status).toBe(204);
    expect((await sessionStamp(t, cookie))?.ended_at).not.toBeNull();
  });

  it("a stamp of kind totp does not satisfy ['passkey'] alone, and does satisfy ['totp','passkey'] (intersection with the verified set)", async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    await stampNow(cookie); // second_factor_kind = totp
    await setPolicy(tenant, ['passkey']);
    await expectGated(await probe(cookie), 'passkey only');
    await setPolicy(tenant, ['totp', 'passkey']);
    expect((await probe(cookie)).status).toBe(200);
    await setPolicy(tenant, ['totp']);
    expect((await probe(cookie)).status).toBe(200);
  });

  it('a stamp is per session: another session of the same person without one is still gated', async () => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['totp']);
    const stamped = await adminSession(tenant);
    const other = await adminSession(tenant);
    await stampNow(stamped);
    expect((await probe(stamped)).status).toBe(200);
    await expectGated(await probe(other), 'second session');
  });
});

// ---------- criterion 3: who is gated is decided by resolved grants ----------

describe('only identities holding an admin-tier permission tenant-wide are gated', () => {
  it('a plain staff Membership is never gated, even with the tightened policy; a staff Membership with many other powers is not either', async () => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['totp', 'passkey']);
    const plain = await staffSession(tenant, ['locations.view']);
    expect((await probe(plain)).status).toBe(200);
    const powerful = await staffSession(
      tenant,
      ADMIN_PERMS.filter((p) => !ADMIN_TIER.includes(p)),
    );
    expect((await probe(powerful)).status).toBe(200);
    // mutation: the admin of the same tenant IS gated by the same policy, so the two answers above are not "policy ignored"
    await expectGated(await probe(await adminSession(tenant)), 'admin of the same tenant');
  });

  it.each(ADMIN_TIER)(
    'a CUSTOM role holding %s (not the bootstrap Tenant admin role) is gated: the check reads grants, not a role name',
    async (permission) => {
      const tenant = await newTenant();
      await setPolicy(tenant, ['totp']);
      const cookie = await staffSession(tenant, ['locations.view', permission]);
      await expectGated(await probe(cookie), permission);
      await stampNow(cookie);
      expect((await probe(cookie)).status).toBe(200);
    },
  );

  it('an admin-tier permission held only at one Location is not tenant-wide, so it does not gate', async () => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['totp']);
    const m = await addStaff(t.db, testKeys(), {
      tenantId: tenant.tenantId,
      email: `sign.in.loc.${++seq}@example.com`,
    });
    await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: m.membershipId }, [
      'locations.view',
    ]);
    await grantPermissions(
      t.db,
      tenant.tenantId,
      { kind: 'membership', id: m.membershipId },
      ['roles.manage'],
      tenant.locationIds[0],
    );
    const cookie = await makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), []);
    expect((await probe(cookie)).status).toBe(200);
    // control: the same permission held tenant-wide does gate, so the 200 above is the scope rule and not a dead gate
    await expectGated(
      await probe(await staffSession(tenant, ['locations.view', 'roles.manage'])),
      'tenant-wide control',
    );
  });
});

// ---------- criterion 4: operators ----------

describe('an operator Membership session is gated unconditionally', () => {
  it.each([
    ['no policy row', null],
    ["['email_otp']", ['email_otp']],
    ["['totp']", ['totp']],
  ])(
    'policy %s: 403 second_factor_required outside the allow-list, allow-listed routes work, a fresh stamp opens it',
    async (_n, methods) => {
      const tenant = await newTenant();
      if (methods) await setPolicy(tenant, methods);
      const cookie = await operatorSession(tenant);
      await expectGated(await probe(cookie), 'operator');
      expect((await sfCall(api, cookie, 'GET', '/v1/auth/session')).status).toBe(200);
      await stampNow(cookie);
      expect((await probe(cookie)).status).toBe(200);
    },
  );

  it("a stamp on the operator's session in tenant A does not open an operator session in tenant B", async () => {
    const A = await newTenant();
    const B = await newTenant();
    const inA = await operatorSession(A);
    const inB = await operatorSession(B);
    await stampNow(inA);
    expect((await probe(inA)).status).toBe(200);
    await expectGated(await probe(inB), 'other tenant');
  });
});

// ---------- criterion 5: bearer ----------

describe('a bearer (service-client) call is never gated', () => {
  it('with the tightest policy, a service client holding every admin-tier permission still answers 200, while a session of the same tenant is gated', async () => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['totp', 'passkey']);
    const clientId = `svc-${crypto.randomUUID()}`;
    await makeServiceClient(t.db, tenant.tenantId, clientId, ADMIN_PERMS);
    const token = await api.token({ tenantId: tenant.tenantId, clientId });
    const res = await fetch(`${api.base}${PROBE}`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json).data).toBeDefined();
    await expectGated(await probe(await adminSession(tenant)), 'control: the session');
  });
});

// ---------- criterion 6: the stamp never crosses tenants ----------

describe('/v1/auth/switch starts the new tenant restricted', () => {
  it("a fresh stamp from tenant A's session does not satisfy tenant B's policy; verifying in B does; an untightened tenant C is unaffected", async () => {
    const A = await newTenant();
    const B = await newTenant();
    const C = await newTenant();
    const keys = testKeys();
    const email = `sign.in.switch.${++seq}@example.com`;
    const inA = await addStaff(t.db, keys, { tenantId: A.tenantId, email });
    const inB = await addStaff(t.db, keys, { tenantId: B.tenantId, email });
    const inC = await addStaff(t.db, keys, { tenantId: C.tenantId, email });
    expect(new Set([inA.identityId, inB.identityId, inC.identityId]).size).toBe(1); // one person, three tenants
    await grantPermissions(t.db, B.tenantId, { kind: 'membership', id: inB.membershipId }, ADMIN_PERMS);
    await grantPermissions(t.db, C.tenantId, { kind: 'membership', id: inC.membershipId }, ADMIN_PERMS);
    await setPolicy(A, ['totp']);
    await setPolicy(B, ['totp']);
    const sessionA = await makeSession(t.db, A.tenantId, inA.membershipId, clock.now(), ADMIN_PERMS);
    const e: Enrolled = await enrol(api, sessionA);
    expect((await freshFactor(api, sessionA, e.secret)).ok).toBe(true);
    expect((await probe(sessionA)).status).toBe(200); // satisfied in A

    const toB = await sfCall(api, sessionA, 'POST', '/v1/auth/switch', { tenant_id: B.tenantId });
    expect(toB.status).toBe(200);
    const sessionB = cookieFrom(toB).replace('__Host-crm_session=', '');
    expect(sessionB).toMatch(/^s1\./);
    expect((await sessionStamp(t, sessionB))?.second_factor_verified_at ?? null).toBeNull();
    await expectGated(await probe(sessionB), 'B after switch');
    expect((await sfCall(api, sessionB, 'GET', '/v1/auth/session')).status).toBe(200);

    // B can satisfy its own policy with the person's own credential, on its own session
    const wrong = await verifyFactor(api, sessionB, wrongCode(e.secret, clock.now()));
    expect(wrong.ok).toBe(false); // a wrong code stamps nothing, so B stays gated
    await expectGated(await probe(sessionB), 'B after a wrong code');
    expect((await freshFactor(api, sessionB, e.secret)).ok).toBe(true);
    expect((await probe(sessionB)).status).toBe(200);

    // and a tenant whose policy is the default is reachable as before
    const toC = await sfCall(api, sessionB, 'POST', '/v1/auth/switch', { tenant_id: C.tenantId });
    expect(toC.status).toBe(200);
    const sessionC = cookieFrom(toC).replace('__Host-crm_session=', '');
    expect((await probe(sessionC)).status).toBe(200);
  });
});

// ---------- criterion 7: the policy routes ----------

describe('GET and PUT /v1/sign-in-policy', () => {
  it('GET answers the default for a tenant with no row; PUT stores the new list, records who changed it, writes exactly one audit row, and GET answers it', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const first = await sfCall(api, cookie, 'GET', POLICY);
    expect(first.status).toBe(200);
    expect(((await first.json()) as Json).required_methods).toEqual(['email_otp']);

    await stampNow(cookie); // so the admin can still read after tightening their own policy
    const before = await auditCount(tenant);
    const put = await sfCall(api, cookie, 'PUT', POLICY, { required_methods: ['totp'] });
    expect(put.status).toBe(200);
    expect(((await put.json()) as Json).required_methods).toEqual(['totp']);
    expect(await auditCount(tenant)).toBe(before + 1);
    expect((await auditActions(tenant)).at(-1)).toMatch(/sign_in_policy/);
    const rows = await policyRows(tenant);
    expect(rows).toEqual([
      { required_methods: ['totp'], updated_by_membership_id: tenant.adminMembershipId },
    ]);
    const again = await sfCall(api, cookie, 'GET', POLICY);
    expect(((await again.json()) as Json).required_methods).toEqual(['totp']);
  });

  it('needs sign_in_policy.manage: a member without it is 403 forbidden on both routes, the row is untouched and no audit row is written', async () => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['email_otp']);
    const plain = await staffSession(tenant, ['locations.view', 'roles.manage']); // a different admin-tier code does not stand in
    const before = await auditCount(tenant);
    const get = await sfCall(api, plain, 'GET', POLICY);
    expect(get.status).toBe(403);
    expect((await problem(get)).code).toBe('forbidden');
    const put = await sfCall(api, plain, 'PUT', POLICY, { required_methods: ['totp'] });
    expect(put.status).toBe(403);
    expect((await problem(put)).code).toBe('forbidden');
    expect((await policyRows(tenant))[0]?.required_methods).toEqual(['email_otp']);
    expect(await auditCount(tenant)).toBe(before);
    // mutation: the same shape of caller WITH the permission is let in
    const holder = await staffSession(tenant, ['locations.view', 'sign_in_policy.manage']);
    expect((await sfCall(api, holder, 'GET', POLICY)).status).toBe(200);
  });

  it('a service client holding sign_in_policy.manage can read the policy but not change it: PUT is 403 forbidden, the row is untouched and no audit row is written', async () => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['totp']);
    const clientId = `svc-${crypto.randomUUID()}`;
    await makeServiceClient(t.db, tenant.tenantId, clientId, ADMIN_TIER); // includes sign_in_policy.manage
    const token = await api.token({ tenantId: tenant.tenantId, clientId });
    const bearer = (method: string, body?: unknown) =>
      fetch(`${api.base}${POLICY}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const get = await bearer('GET');
    expect(get.status).toBe(200);
    expect(((await get.json()) as Json).required_methods).toEqual(['totp']);
    const before = await auditCount(tenant);
    const put = await bearer('PUT', { required_methods: ['email_otp'] });
    expect(put.status).toBe(403);
    expect((await problem(put)).code).toBe('forbidden');
    expect((await policyRows(tenant))[0]?.required_methods).toEqual(['totp']);
    expect(await auditCount(tenant)).toBe(before);
  });

  it('an unauthenticated call is the plain 401', async () => {
    for (const method of ['GET', 'PUT']) {
      const res = await fetch(`${api.base}${POLICY}`, {
        method,
        headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
        ...(method === 'PUT' ? { body: JSON.stringify({ required_methods: ['totp'] }) } : {}),
      });
      expect(res.status, method).toBe(401);
    }
  });

  it.each([
    ['a value outside the three', { required_methods: ['sms'] }],
    ['email_otp mixed with totp', { required_methods: ['email_otp', 'totp'] }],
    ['email_otp mixed with passkey', { required_methods: ['email_otp', 'passkey'] }],
    ['email_otp mixed with both', { required_methods: ['email_otp', 'totp', 'passkey'] }],
    // passkey enrolment does not exist until M10-04c: a policy that only a passkey satisfies would lock every admin out
    ['passkey alone (no passkey enrolment yet)', { required_methods: ['passkey'] }],
    ['totp with passkey (no passkey enrolment yet)', { required_methods: ['totp', 'passkey'] }],
    ['a duplicated value', { required_methods: ['totp', 'totp'] }],
    ['a string instead of a list', { required_methods: 'totp' }],
    ['no required_methods at all', {}],
  ])('refuses %s with 400 and writes nothing (row and audit log unchanged)', async (_name, body) => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['totp']);
    const cookie = await adminSession(tenant);
    await stampNow(cookie);
    const before = await auditCount(tenant);
    const res = await sfCall(api, cookie, 'PUT', POLICY, body);
    expect(res.status).toBe(400);
    expect((await policyRows(tenant))[0]?.required_methods).toEqual(['totp']);
    expect(await auditCount(tenant)).toBe(before);
  });

  it.each([[['email_otp']], [['totp']]])(
    'accepts %j (email_otp alone, or totp), one audit row each',
    async (methods) => {
      const tenant = await newTenant();
      const cookie = await adminSession(tenant);
      const before = await auditCount(tenant);
      const res = await sfCall(api, cookie, 'PUT', POLICY, { required_methods: methods });
      expect(res.status).toBe(200);
      expect((await policyRows(tenant))[0]?.required_methods).toEqual(methods);
      expect(await auditCount(tenant)).toBe(before + 1);
    },
  );

  it('a tightened tenant cannot be loosened by a session that has no fresh stamp (the policy route is not on the allow-list); with one it can', async () => {
    const tenant = await newTenant();
    await setPolicy(tenant, ['totp']);
    const cookie = await adminSession(tenant);
    const before = await auditCount(tenant);
    await expectGated(await sfCall(api, cookie, 'PUT', POLICY, { required_methods: ['email_otp'] }));
    expect((await policyRows(tenant))[0]?.required_methods).toEqual(['totp']);
    expect(await auditCount(tenant)).toBe(before);
    await stampNow(cookie);
    expect((await sfCall(api, cookie, 'PUT', POLICY, { required_methods: ['email_otp'] })).status).toBe(200);
    expect((await policyRows(tenant))[0]?.required_methods).toEqual(['email_otp']);
  });

  it("isolation: tenant A's policy is neither readable nor writable from tenant B; B sees and changes only its own, and row level security hides A's row from B's transaction", async () => {
    const A = await newTenant();
    const B = await newTenant();
    await setPolicy(A, ['totp']);
    await setPolicy(B, ['passkey']);
    const adminA = await adminSession(A);
    const adminB = await adminSession(B);
    await stampNow(adminA);
    // B's stamp is totp, which does not satisfy B's own ['passkey']: B reads and writes only after its policy allows it
    await setPolicy(B, ['totp', 'passkey']);
    await stampNow(adminB);

    expect(((await (await sfCall(api, adminA, 'GET', POLICY)).json()) as Json).required_methods).toEqual([
      'totp',
    ]);
    expect(((await (await sfCall(api, adminB, 'GET', POLICY)).json()) as Json).required_methods).toEqual([
      'totp',
      'passkey',
    ]);

    const auditA = await auditCount(A);
    const put = await sfCall(api, adminB, 'PUT', POLICY, { required_methods: ['totp'] });
    expect(put.status).toBe(200);
    expect((await policyRows(A))[0]?.required_methods).toEqual(['totp']); // A unchanged by B's write
    expect((await policyRows(B))[0]?.required_methods).toEqual(['totp']);
    expect(await auditCount(A)).toBe(auditA);

    // a session cookie of A used with B's tenant id is not a thing: the tenant comes from the cookie, never from a request
    const crossed = adminA.replace(A.tenantId, B.tenantId);
    expect((await sfCall(api, crossed, 'GET', POLICY)).status).toBe(401);

    const seenByB = await t.db.withTenant(B.tenantId, ({ db }) =>
      db
        .selectFrom('platform.tenant_sign_in_policy' as never)
        .select('tenant_id' as never)
        .execute(),
    );
    expect(seenByB.map((r: Json) => r.tenant_id)).toEqual([B.tenantId]);
  });
});
