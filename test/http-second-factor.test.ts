// M10-04 (PADR-091): the second factor (authenticator app, TOTP) for approving operator access. Written from the approved
// plan (.orchestration/M10-04/03-plan.md, steps 7-12 and "Tests") and PADR-091, BEFORE the code exists. Everything here goes
// through the HTTP contract; the codes are computed by the tests' own reference (test/support/second-factor.ts).
//
// The contract these tests assume (the plan fixes the rules and the four paths, not every field name; a name that must
// change is changed in ONE place, test/support/second-factor.ts, with a reason in the builder's note):
//   POST   /v1/me/second-factor/totp/enroll   {}                    -> 2xx { id, <any field holding the otpauth:// URI> }, Cache-Control no-store
//   POST   /v1/me/second-factor/totp/confirm  { id, code }          -> 2xx; the credential becomes active
//   DELETE /v1/me/second-factor/totp/{id}                           -> 2xx; the credential is revoked (reason removed_by_user)
//   POST   /v1/me/second-factor/verify        { code }              -> 2xx stamps the CALLING session (second_factor_verified_at,
//                                                                      second_factor_kind 'totp'); refused 4xx otherwise
//   all need a signed-in person (a Membership session; no permission code); writes take CSRF + Idempotency-Key.
//   A wrong code is refused with a 4xx and counted in iam.login_attempt (kind verify_failed, scope account); from the 11th
//   failure in 15 minutes even a right code is refused (429 or 403). A fresh factor is required (403 second_factor_required)
//   to remove a credential, and to begin enrolling when one is already active; the very first enrolment rests on the
//   e-mail-only session (the one accepted risk). At most 2 active credentials. A pending credential lives 10 minutes.
//   POST /v1/operator-access-requests/{id}/approve additionally needs an active credential AND a stamp < 10 minutes old on
//   THIS session: 403 `second_factor_required`, one audit row `operator_access.second_factor_required`, nothing else written.
// A new Problem code (second_factor_required) trips the oasdiff gate in GitHub CI: the owner approves that line.
// Synthetic data only.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { SUPPORTED_SCHEMA } from '../src/platform/db/schema-version.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import {
  addStaffMember as addStaff,
  removeMembership,
  requestOperatorAccess,
} from '../src/platform/identity/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { type ApiHarness, makeServiceClient, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import {
  b32encode,
  codeAt,
  credentialsOf,
  enrol,
  enrollBegin,
  enrollConfirm,
  freshFactor,
  identityOfMembership,
  otpauthOf,
  ROUTES,
  removeCredential,
  STEP_SECONDS,
  secretOf,
  sessionStamp,
  setStamp,
  sfCall,
  verifyFactor,
  wrongCode,
} from './support/second-factor.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const NEVER = '0194c1de-0000-7000-8000-000000000000';
const MIN = 60_000;
const REQUESTS = '/v1/operator-access-requests';
const ADMIN_PERMS = [
  ...new Set([
    ...platformPermissions()
      .list()
      .map((d) => d.key),
    'operator_access.manage',
  ]),
];
const MFA_ACTION = /second_factor|totp|mfa/i;

const clock = new TestClock('2026-12-14T08:00:00Z');
const logs: string[] = [];
let t: TestDb;
let api: ApiHarness;
let seq = 0;
const newTenant = (country: 'AE' | 'IN' = 'AE') => makeTenant(t.db, `Second factor ${++seq}`, country);

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, { logSink: (line) => logs.push(line) });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---------- helpers ----------

const adminSession = (tenant: Tenant, perms: string[] = ADMIN_PERMS) =>
  makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, clock.now(), perms);
const adminIdentity = (tenant: Tenant) =>
  identityOfMembership(t, tenant.tenantId, tenant.adminMembershipId as string);
const problem = async (res: Response) => (await res.json()) as Json;
const strip = ({ type: _t, instance: _i, ...rest }: Json) => rest;

async function newOperatorIdentity(): Promise<string> {
  return t.db.withPlatform(async ({ db }) => {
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
}
async function ask(tenant: Tenant): Promise<string> {
  const r = await requestOperatorAccess(t.db, {
    tenantId: tenant.tenantId,
    identityId: await newOperatorIdentity(),
    reasonCode: 'support_ticket',
    ticketCode: `OPS-${2000 + ++seq}`,
  });
  return r.id;
}
const approve = (cookie: string, id: string) => sfCall(api, cookie, 'POST', `${REQUESTS}/${id}/approve`);
const requestRow = (tenant: Tenant, id: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('iam.operator_access_request' as never)
      .selectAll()
      .where('id' as never, '=', id as never)
      .executeTakeFirst(),
  ) as Promise<Json | undefined>;
const auditRows = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db.selectFrom('platform.audit_log').selectAll().orderBy('at').orderBy('id').execute(),
  ) as Promise<Json[]>;
const auditOf = async (tenant: Tenant, action: string, entityId?: string) =>
  (await auditRows(tenant)).filter((r) => r.action === action && (!entityId || r.entity_id === entityId));
const operatorMembershipCount = (tenant: Tenant) =>
  t.db
    .withTenant(tenant.tenantId, ({ db }) =>
      db.selectFrom('iam.membership').select('kind').where('kind', '=', 'operator').execute(),
    )
    .then((r) => r.length);
const failedAttempts = async () => {
  const root = await t.raw('postgres');
  const r = await root.query(
    `select count(*)::int as n from iam.login_attempt where kind = 'verify_failed' and scope = 'account'`,
  );
  return r.rows[0].n as number;
};

/** an enrolled identity with a fresh stamp on its session */
async function ready(tenant: Tenant, cookie?: string) {
  const c = cookie ?? (await adminSession(tenant));
  const e = await enrol(api, c);
  const ok = await freshFactor(api, c, e.secret);
  expect(ok.ok, 'verify after enrol').toBe(true);
  return { cookie: c, ...e };
}

// ---------- the contract ----------

describe('the contract', () => {
  it('api/openapi.yaml documents the four operations and the second_factor_required code; the code is a 403', () => {
    const raw = readFileSync('api/openapi.yaml', 'utf8');
    const spec = yaml.load(raw) as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(spec.paths[ROUTES.enroll] ?? {})).toContain('post');
    expect(Object.keys(spec.paths[ROUTES.confirm] ?? {})).toContain('post');
    expect(Object.keys(spec.paths[ROUTES.verify] ?? {})).toContain('post');
    expect(Object.keys(spec.paths['/v1/me/second-factor/totp/{id}'] ?? {})).toContain('delete');
    expect(raw).toMatch(/^\s+- second_factor_required$/m);
    expect((PROBLEMS as Record<string, { status: number }>).second_factor_required?.status).toBe(403);
  });

  it('the schema gate moved to 58 (the build reads the new session columns) and the migrated database is at it', async () => {
    expect(SUPPORTED_SCHEMA.min).toBeGreaterThanOrEqual(58);
    const root = await t.raw('postgres');
    const r = await root.query('select platform.schema_version() as v');
    expect(Number(r.rows[0].v)).toBeGreaterThanOrEqual(58);
  });

  it('an unauthenticated call to each of the four routes is the plain 401', async () => {
    for (const [method, path] of [
      ['POST', ROUTES.enroll],
      ['POST', ROUTES.confirm],
      ['POST', ROUTES.verify],
      ['DELETE', ROUTES.remove(NEVER)],
    ] as const) {
      const res = await fetch(`${api.base}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('a service client cannot verify (there is no person to attach a factor to): refused and nothing stamped', async () => {
    const tenant = await newTenant();
    const clientId = `svc-${crypto.randomUUID()}`;
    await makeServiceClient(t.db, tenant.tenantId, clientId, ADMIN_PERMS);
    const token = await api.token({ tenantId: tenant.tenantId, clientId });
    const before = await failedAttempts();
    for (const [path, body] of [
      [ROUTES.verify, { code: '123456' }],
      [ROUTES.enroll, {}],
    ] as const) {
      const res = await fetch(`${api.base}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify(body),
      });
      expect([401, 403], path).toContain(res.status);
    }
    expect(await failedAttempts()).toBe(before); // no identity, so nothing is counted against anyone
  });
});

// ---------- enrolment ----------

describe('enrolment', () => {
  it('begin answers an otpauth:// URI with a 20-byte Base32 secret, once, with Cache-Control no-store, and stores one pending credential holding no plaintext secret', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const res = await enrollBegin(api, cookie);
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    const body = (await res.json()) as Json;
    const uri = otpauthOf(body);
    expect(uri).toMatch(/^otpauth:\/\/totp\//);
    const u = new URL(uri as string);
    const secret = secretOf(body);
    expect(secret.length).toBe(20);
    for (const [param, want] of [
      ['algorithm', 'SHA1'],
      ['digits', '6'],
      ['period', '30'],
    ] as const) {
      const got = u.searchParams.get(param);
      if (got !== null) expect(got, param).toBe(want);
    }
    expect(JSON.stringify(body)).not.toContain(tenant.tenantId); // the label is not the tenant's id
    const rows = await credentialsOf(t, await adminIdentity(tenant));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'totp', status: 'pending', confirmed_at: null });
    const stored = rows[0]?.secret_ciphertext as Buffer;
    expect(stored.length).toBeGreaterThan(secret.length); // sealed, not the raw bytes
    expect(stored.includes(secret)).toBe(false);
    expect(stored.toString('latin1').includes(b32encode(secret))).toBe(false);
  });

  it('a pending credential cannot be used: a right code at /verify is refused and stamps nothing; a wrong confirm code leaves it pending; the right one activates it', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const begun = (await (await enrollBegin(api, cookie)).json()) as Json;
    const secret = secretOf(begun);
    const identityId = await adminIdentity(tenant);

    const early = await verifyFactor(api, cookie, codeAt(secret, clock.now()));
    expect(early.ok).toBe(false);
    expect((await sessionStamp(t, cookie))?.second_factor_verified_at).toBeNull();

    const bad = await enrollConfirm(api, cookie, begun.id, wrongCode(secret, clock.now()));
    expect(bad.ok).toBe(false);
    expect((await credentialsOf(t, identityId))[0]?.status).toBe('pending');

    const good = await enrollConfirm(api, cookie, begun.id, codeAt(secret, clock.now()));
    expect(good.ok).toBe(true);
    const [row] = await credentialsOf(t, identityId);
    expect(row?.status).toBe('active');
    expect(row?.confirmed_at).not.toBeNull();
    // the confirm answer does not hand the secret out a second time
    expect(JSON.stringify(await good.json().catch(() => ({})))).not.toContain(b32encode(secret));
  });

  it('a pending credential expires after 10 minutes (checked at confirm): 9 minutes confirms, 11 minutes is refused and it stays pending', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const identityId = await adminIdentity(tenant);
    const a = (await (await enrollBegin(api, cookie)).json()) as Json;
    const secretA = secretOf(a);
    clock.advance(11 * MIN);
    const late = await enrollConfirm(api, cookie, a.id, codeAt(secretA, clock.now()));
    expect(late.ok).toBe(false);
    expect((await credentialsOf(t, identityId)).find((r) => r.id === a.id)?.status).toBe('pending');
    // control: a new one confirmed 9 minutes after it began is accepted
    const b = (await (await enrollBegin(api, cookie)).json()) as Json;
    clock.advance(9 * MIN);
    expect((await enrollConfirm(api, cookie, b.id, codeAt(secretOf(b), clock.now()))).ok).toBe(true);
  });

  it('the factor is bound to its row: a sealed secret copied into another credential does not decrypt, so its code is refused', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const identityId = await adminIdentity(tenant);
    const a = (await (await enrollBegin(api, cookie)).json()) as Json;
    const b = (await (await enrollBegin(api, cookie)).json()) as Json;
    const [secretA] = [secretOf(a)];
    const root = await t.raw('postgres');
    const rows = await credentialsOf(t, identityId);
    const sealedA = rows.find((r) => r.id === a.id)?.secret_ciphertext as Buffer;
    const sealedB = rows.find((r) => r.id === b.id)?.secret_ciphertext as Buffer;
    const put = (id: string, sealed: Buffer) =>
      root.query('update iam.identity_credential set secret_ciphertext = $2 where id = $1', [id, sealed]);
    await put(a.id, sealedB);
    await put(b.id, sealedA);
    const swapped = await enrollConfirm(api, cookie, a.id, codeAt(secretA, clock.now()));
    expect(swapped.ok).toBe(false);
    expect((await credentialsOf(t, identityId)).find((r) => r.id === a.id)?.status).toBe('pending');
    // mutation: put them back and the same code is accepted, so the refusal was about the copy
    await put(a.id, sealedA);
    await put(b.id, sealedB);
    expect((await enrollConfirm(api, cookie, a.id, codeAt(secretA, clock.now()))).ok).toBe(true);
  });

  it('enrolment bypass: with an active credential, an e-mail-only session cannot begin another enrolment (403 second_factor_required, nothing stored); with a fresh factor it can', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const identityId = await adminIdentity(tenant);
    const first = await enrol(api, cookie); // the very first one rests on the e-mail-only session
    expect(await credentialsOf(t, identityId)).toHaveLength(1);

    const stolen = await adminSession(tenant); // another e-mail-only session of the same person
    const refused = await enrollBegin(api, stolen);
    expect(refused.status).toBe(403);
    expect((await problem(refused)).code).toBe('second_factor_required');
    expect(await credentialsOf(t, identityId)).toHaveLength(1);

    // a session that verified earlier is not enough for ANOTHER session of the same person
    expect((await freshFactor(api, cookie, first.secret)).ok).toBe(true);
    expect((await enrollBegin(api, stolen)).status).toBe(403);
    expect(await credentialsOf(t, identityId)).toHaveLength(1);

    // control: the verified session may add the second credential
    const added = await enrollBegin(api, cookie);
    expect(added.status).toBeLessThan(300);
    expect(await credentialsOf(t, identityId)).toHaveLength(2);
  });

  it('at most 2 active credentials: the third enrolment is refused even with a fresh factor, and nothing new is stored', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const identityId = await adminIdentity(tenant);
    const one = await enrol(api, cookie);
    expect((await freshFactor(api, cookie, one.secret)).ok).toBe(true);
    await enrol(api, cookie); // a fresh stamp is in place, so the second is allowed
    expect((await credentialsOf(t, identityId)).filter((r) => r.status === 'active')).toHaveLength(2);
    const third = await enrollBegin(api, cookie);
    expect(third.ok).toBe(false);
    expect((await problem(third)).code).not.toBe('second_factor_required'); // refused for the cap, not for freshness
    expect(await credentialsOf(t, identityId)).toHaveLength(2);
    // control: after removing one, there is room again
    const [c1] = await credentialsOf(t, identityId);
    expect((await removeCredential(api, cookie, c1?.id as string)).ok).toBe(true);
    expect((await enrollBegin(api, cookie)).ok).toBe(true);
  });
});

// ---------- removal ----------

describe('removal', () => {
  it('needs a fresh factor even when it is the only credential: refused 403 second_factor_required and the credential stays active; with a fresh factor it is revoked (not deleted)', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const identityId = await adminIdentity(tenant);
    const e = await enrol(api, cookie);
    const refused = await removeCredential(api, cookie, e.id);
    expect(refused.status).toBe(403);
    expect((await problem(refused)).code).toBe('second_factor_required');
    expect((await credentialsOf(t, identityId))[0]?.status).toBe('active');

    expect((await freshFactor(api, cookie, e.secret)).ok).toBe(true);
    const done = await removeCredential(api, cookie, e.id);
    expect(done.ok).toBe(true);
    const rows = await credentialsOf(t, identityId);
    expect(rows).toHaveLength(1); // revoked, never removed
    expect(rows[0]).toMatchObject({ status: 'revoked', revoked_reason: 'removed_by_user' });
    expect(rows[0]?.revoked_at).not.toBeNull();
    // a revoked credential verifies nothing
    clock.advance(STEP_SECONDS * 1000);
    expect((await verifyFactor(api, cookie, codeAt(e.secret, clock.now()))).ok).toBe(false);
  });
});

// ---------- verification ----------

describe('verification', () => {
  it('a right code stamps THIS session (time from the platform clock, kind totp) and no other session of the same person', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const other = await adminSession(tenant);
    const e = await enrol(api, cookie);
    clock.advance(STEP_SECONDS * 1000);
    const ok = await verifyFactor(api, cookie, codeAt(e.secret, clock.now()));
    expect(ok.ok).toBe(true);
    const stamp = await sessionStamp(t, cookie);
    expect(new Date(stamp?.second_factor_verified_at as Date).getTime()).toBe(clock.now().getTime());
    expect(stamp?.second_factor_kind).toBe('totp');
    expect((await sessionStamp(t, other))?.second_factor_verified_at).toBeNull();
  });

  it('a wrong code is refused and stamps nothing; an identity with no credential is refused too', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const none = await verifyFactor(api, cookie, '123456');
    expect(none.ok).toBe(false);
    expect(none.status).toBeLessThan(500);
    const e = await enrol(api, cookie);
    clock.advance(STEP_SECONDS * 1000);
    const wrong = await verifyFactor(api, cookie, wrongCode(e.secret, clock.now()));
    expect(wrong.ok).toBe(false);
    expect(wrong.status).toBeLessThan(500);
    expect((await sessionStamp(t, cookie))?.second_factor_verified_at).toBeNull();
    const text = JSON.stringify(await problem(wrong));
    expect(text).not.toContain(wrongCode(e.secret, clock.now())); // the code is not echoed
    // malformed bodies are 400s, not 500s
    for (const body of [
      {},
      { code: 123456 },
      { code: '12345' },
      { code: 'abcdef' },
      { code: '123456', x: 1 },
    ]) {
      const res = await sfCall(api, cookie, 'POST', ROUTES.verify, body);
      expect(res.ok, JSON.stringify(body)).toBe(false);
      expect(res.status, JSON.stringify(body)).toBeLessThan(500);
    }
  });

  it('one-time acceptance: the same code twice, and an older code after a newer one, are refused', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const second = await adminSession(tenant);
    const e = await enrol(api, cookie);
    clock.advance(2 * STEP_SECONDS * 1000);
    const older = codeAt(e.secret, clock.now(), -1);
    const code = codeAt(e.secret, clock.now());
    expect((await verifyFactor(api, cookie, code)).ok).toBe(true);
    expect((await verifyFactor(api, second, code)).ok, 'the same code again, on another session').toBe(false);
    expect((await verifyFactor(api, cookie, code)).ok, 'the same code again, same session').toBe(false);
    expect((await verifyFactor(api, second, older)).ok, 'an older step after a newer one').toBe(false);
    expect((await sessionStamp(t, second))?.second_factor_verified_at).toBeNull();
    // control: the next step is accepted
    clock.advance(STEP_SECONDS * 1000);
    expect((await verifyFactor(api, second, codeAt(e.secret, clock.now()))).ok).toBe(true);
  });

  it('two simultaneous verifies with the same code: exactly one wins (repeated, fresh code each round)', async () => {
    const tenant = await newTenant();
    const a = await adminSession(tenant);
    const b = await adminSession(tenant);
    const e = await enrol(api, a);
    for (let round = 0; round < 6; round++) {
      clock.advance(2 * STEP_SECONDS * 1000);
      const code = codeAt(e.secret, clock.now());
      const answers = await Promise.all([verifyFactor(api, a, code), verifyFactor(api, b, code)]);
      expect(answers.filter((r) => r.ok).length, `round ${round}`).toBe(1);
      const now = clock.now().getTime();
      const times = await Promise.all([a, b].map((c) => sessionStamp(t, c)));
      const fresh = times.filter((s) => new Date(s?.second_factor_verified_at as Date).getTime() === now);
      expect(fresh.length, `round ${round}: sessions stamped now`).toBe(1);
    }
  });

  it('wrong codes are counted (not rolled back by the refusal): 10 wrong codes add 10 attempts, the 11th attempt is refused even with the RIGHT code, and the window lets go after 15 minutes', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const e = await enrol(api, cookie);
    clock.advance(STEP_SECONDS * 1000);
    const before = await failedAttempts();
    for (let i = 0; i < 10; i++) {
      const res = await verifyFactor(api, cookie, wrongCode(e.secret, clock.now()));
      expect(res.ok, `wrong code ${i + 1}`).toBe(false);
      expect(res.status, `wrong code ${i + 1}`).not.toBe(429);
    }
    expect((await failedAttempts()) - before).toBe(10);

    const right = codeAt(e.secret, clock.now());
    const blocked = await verifyFactor(api, cookie, right);
    expect([403, 429]).toContain(blocked.status);
    expect((await sessionStamp(t, cookie))?.second_factor_verified_at).toBeNull();

    clock.advance(15 * MIN + 1000);
    const fresh = await adminSession(tenant);
    expect((await verifyFactor(api, fresh, codeAt(e.secret, clock.now()))).ok).toBe(true);
  });

  it('the counter belongs to the person: another identity is not blocked by 10 wrong codes of this one', async () => {
    const A = await newTenant();
    const B = await newTenant();
    const ca = await adminSession(A);
    const cb = await adminSession(B);
    const ea = await enrol(api, ca);
    const eb = await enrol(api, cb);
    clock.advance(STEP_SECONDS * 1000);
    for (let i = 0; i < 10; i++) await verifyFactor(api, ca, wrongCode(ea.secret, clock.now()));
    expect((await verifyFactor(api, ca, codeAt(ea.secret, clock.now()))).ok).toBe(false);
    expect((await verifyFactor(api, cb, codeAt(eb.secret, clock.now()))).ok).toBe(true);
  });
});

// ---------- isolation: one person's credentials ----------

describe('isolation: a credential id of another person answers 404, like an unknown id', () => {
  it("confirming or removing another identity's credential is a 404 byte-identical to an unknown or malformed id, changes nothing, and the caller can act on its own", async () => {
    const A = await newTenant();
    const B = await newTenant();
    const x = await ready(A); // owner of the target credentials
    const pendingX = (await (await enrollBegin(api, x.cookie)).json()) as Json; // fresh stamp: allowed
    const secretPendingX = secretOf(pendingX);
    const staff = await addStaff(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: 'second.factor.y@example.com',
    });
    const y = await ready(
      A,
      await makeSession(t.db, A.tenantId, staff.membershipId, clock.now(), ['locations.view']),
    ); // same tenant, other person
    const z = await ready(B); // other tenant, other person
    const xIdentity = await adminIdentity(A);

    for (const [who, actor] of [
      ['same tenant', y],
      ['other tenant', z],
    ] as const) {
      const code = codeAt(secretPendingX, clock.now()); // even a RIGHT code for X's pending secret
      const confirms = await enrollConfirm(api, actor.cookie, pendingX.id, code);
      const unknownConfirm = await enrollConfirm(api, actor.cookie, NEVER, code);
      expect(confirms.status, `${who} confirm`).toBe(404);
      expect(strip(await problem(confirms))).toEqual(strip(await problem(unknownConfirm)));

      const removes = await removeCredential(api, actor.cookie, x.id);
      const unknownRemove = await removeCredential(api, actor.cookie, NEVER);
      const malformed = await removeCredential(api, actor.cookie, 'not-a-uuid');
      expect(removes.status, `${who} remove`).toBe(404);
      const r = strip(await problem(removes));
      expect(r).toEqual(strip(await problem(unknownRemove)));
      expect(r).toEqual(strip(await problem(malformed)));
    }
    const rows = await credentialsOf(t, xIdentity);
    expect(rows.find((r) => r.id === x.id)?.status).toBe('active');
    expect(rows.find((r) => r.id === pendingX.id)?.status).toBe('pending');
    // controls: the owner confirms its pending credential, and each caller removes its own
    expect((await enrollConfirm(api, x.cookie, pendingX.id, codeAt(secretPendingX, clock.now()))).ok).toBe(
      true,
    );
    expect((await removeCredential(api, y.cookie, y.id)).ok).toBe(true);
    expect((await removeCredential(api, z.cookie, z.id)).ok).toBe(true);
    expect((await credentialsOf(t, xIdentity)).find((r) => r.id === x.id)?.status).toBe('active');
  });
});

// ---------- the approval gate ----------

describe('approval gate: approving operator access needs a fresh second factor', () => {
  it('no credential at all: 403 second_factor_required, exactly one audit row (reason only), the request stays pending, no Membership; after enrolling and verifying the same request is approved', async () => {
    const tenant = await newTenant();
    const id = await ask(tenant);
    const cookie = await adminSession(tenant);
    const refused = await approve(cookie, id);
    expect(refused.status).toBe(403);
    expect((await problem(refused)).code).toBe('second_factor_required');
    const row = await requestRow(tenant, id);
    expect(row).toMatchObject({ status: 'pending', membership_id: null, decided_by: null });
    expect(await operatorMembershipCount(tenant)).toBe(0);
    const rows = await auditOf(tenant, 'operator_access.second_factor_required', id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_type: 'membership', actor_id: tenant.adminMembershipId });
    expect(JSON.stringify(rows[0]?.data ?? {})).not.toMatch(/\d{6}|secret|otpauth/);
    expect(await auditOf(tenant, 'operator_access.approved', id)).toHaveLength(0);

    // mutation: the same request, the same person, now with a fresh factor
    const e = await enrol(api, cookie);
    expect((await freshFactor(api, cookie, e.secret)).ok).toBe(true);
    const ok = await approve(cookie, id);
    expect(ok.status).toBe(200);
    expect(await requestRow(tenant, id)).toMatchObject({ status: 'approved' });
    expect(await operatorMembershipCount(tenant)).toBe(1);
    expect(await auditOf(tenant, 'operator_access.approved', id)).toHaveLength(1);
  });

  it('a stale stamp is refused (11 minutes), a recent one passes (9 minutes); a credential without a stamp is refused', async () => {
    const tenant = await newTenant();
    const id = await ask(tenant);
    const cookie = await adminSession(tenant);
    await enrol(api, cookie); // active credential, but this session never verified
    const noStamp = await approve(cookie, id);
    expect(noStamp.status).toBe(403);
    expect((await problem(noStamp)).code).toBe('second_factor_required');

    await setStamp(t, cookie, new Date(clock.now().getTime() - 11 * MIN));
    const stale = await approve(cookie, id);
    expect(stale.status).toBe(403);
    expect((await problem(stale)).code).toBe('second_factor_required');
    expect(await requestRow(tenant, id)).toMatchObject({ status: 'pending', membership_id: null });
    expect(await auditOf(tenant, 'operator_access.second_factor_required', id)).toHaveLength(2);

    await setStamp(t, cookie, new Date(clock.now().getTime() - 9 * MIN));
    expect((await approve(cookie, id)).status).toBe(200);
  });

  it('a fresh stamp does not outlive the credential: revoked after the stamp, the approval is refused', async () => {
    const tenant = await newTenant();
    const id = await ask(tenant);
    const cookie = await adminSession(tenant);
    const identityId = await adminIdentity(tenant);
    const e = await enrol(api, cookie);
    expect((await freshFactor(api, cookie, e.secret)).ok).toBe(true);
    const root = await t.raw('postgres');
    await root.query(
      `update iam.identity_credential set status = 'revoked', revoked_at = now(), revoked_reason = 'reset_by_operator' where identity_id = $1`,
      [identityId],
    );
    const refused = await approve(cookie, id);
    expect(refused.status).toBe(403);
    expect((await problem(refused)).code).toBe('second_factor_required');
    expect(await requestRow(tenant, id)).toMatchObject({ status: 'pending' });
  });

  it('a credential that was never confirmed does not count, even with a fresh stamp', async () => {
    const tenant = await newTenant();
    const id = await ask(tenant);
    const cookie = await adminSession(tenant);
    await enrollBegin(api, cookie); // pending only
    await setStamp(t, cookie, clock.now());
    const refused = await approve(cookie, id);
    expect(refused.status).toBe(403);
    expect((await problem(refused)).code).toBe('second_factor_required');
  });

  it("another session's stamp does not count: a stamp made in tenant B's session, or in another session of the same tenant, does not approve in tenant A", async () => {
    const A = await newTenant();
    const B = await newTenant();
    const keys = testKeys();
    const email = 'second.factor.both@example.com';
    const inA = await addStaff(t.db, keys, { tenantId: A.tenantId, email });
    const inB = await addStaff(t.db, keys, { tenantId: B.tenantId, email });
    expect(inA.identityId).toBe(inB.identityId); // one person, two tenants
    const sessionB = await makeSession(t.db, B.tenantId, inB.membershipId, clock.now(), ADMIN_PERMS);
    const e = await enrol(api, sessionB);
    expect((await freshFactor(api, sessionB, e.secret)).ok).toBe(true);
    expect((await sessionStamp(t, sessionB))?.second_factor_verified_at).not.toBeNull();

    const id = await ask(A);
    const sessionA = await makeSession(t.db, A.tenantId, inA.membershipId, clock.now(), ADMIN_PERMS);
    const sessionA2 = await makeSession(t.db, A.tenantId, inA.membershipId, clock.now(), ADMIN_PERMS);
    for (const cookie of [sessionA, sessionA2]) {
      const refused = await approve(cookie, id);
      expect(refused.status).toBe(403);
      expect((await problem(refused)).code).toBe('second_factor_required');
    }
    expect(await requestRow(A, id)).toMatchObject({ status: 'pending', membership_id: null });
    // control: the same person verifies on the tenant A session and is allowed (so the refusals were about the stamp)
    expect((await freshFactor(api, sessionA, e.secret)).ok).toBe(true);
    expect((await approve(sessionA2, id)).status).toBe(403); // still not the other session
    expect((await approve(sessionA, id)).status).toBe(200);
  });

  it('only approval is gated: deny works for an admin with no second factor', async () => {
    const tenant = await newTenant();
    const id = await ask(tenant);
    const res = await sfCall(api, await adminSession(tenant), 'POST', `${REQUESTS}/${id}/deny`);
    expect(res.status).toBe(200);
    expect(await requestRow(tenant, id)).toMatchObject({ status: 'denied' });
  });

  it('the order of checks: permission first (403 forbidden), then lookup (404, 409), then the factor, then the escalation rule', async () => {
    const tenant = await newTenant();
    const id = await ask(tenant);
    // 1. without operator_access.manage: forbidden, not second_factor_required
    // (grants belong to a Membership, not a session, so each limited approver is its own staff member)
    const limited = async (email: string, perms: string[]) => {
      const m = await addStaff(t.db, testKeys(), { tenantId: tenant.tenantId, email });
      return makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), perms);
    };
    const plain = await limited('second.factor.plain@example.com', ['locations.view']);
    expect((await problem(await approve(plain, id))).code).toBe('forbidden');
    // 2. an unknown id and a decided request answer as before, whatever the factor
    const noFactor = await adminSession(tenant);
    expect((await approve(noFactor, NEVER)).status).toBe(404);
    const denied = await ask(tenant);
    expect((await sfCall(api, noFactor, 'POST', `${REQUESTS}/${denied}/deny`)).status).toBe(200);
    const again = await approve(noFactor, denied);
    expect(again.status).toBe(409);
    expect((await problem(again)).code).toBe('operator_access_not_open');
    // 3. may approve but lacks the Support-template permissions, and has NO factor: the factor is asked first
    const short = await limited('second.factor.short@example.com', [
      'operator_access.manage',
      'locations.view',
    ]);
    const first = await approve(short, id);
    expect(first.status).toBe(403);
    expect((await problem(first)).code).toBe('second_factor_required');
    expect(await auditOf(tenant, 'operator_access.second_factor_required', id)).toHaveLength(1);
    // 4. the same person WITH a fresh factor now meets the escalation rule: still 403, but plain forbidden
    const e = await enrol(api, short);
    expect((await freshFactor(api, short, e.secret)).ok).toBe(true);
    const second = await approve(short, id);
    expect(second.status).toBe(403);
    expect((await problem(second)).code).toBe('forbidden');
    expect(await requestRow(tenant, id)).toMatchObject({ status: 'pending', membership_id: null });
  });

  it("isolation: another tenant's request answers 404 like an unknown one, even for a person with a fresh factor, and tenant B approves its own", async () => {
    const A = await newTenant();
    const B = await newTenant();
    const idA = await ask(A);
    const idB = await ask(B);
    const b = await ready(B);
    const cross = await approve(b.cookie, idA);
    const unknown = await approve(b.cookie, NEVER);
    expect(cross.status).toBe(404);
    expect(strip(await problem(cross))).toEqual(strip(await problem(unknown)));
    expect(await requestRow(A, idA)).toMatchObject({ status: 'pending' });
    expect(await auditOf(B, 'operator_access.second_factor_required', idA)).toHaveLength(0);
    expect((await approve(b.cookie, idB)).status).toBe(200); // B can see and approve its own
  });
});

// ---------- audit and privacy ----------

describe('MFA events are audited (PADR-039) and no secret reaches a log, an audit row or a URL (A11)', () => {
  it('enrol-begin, enrol-confirm, verify-failure, verify-success and remove each write an audit row of their own, by the signed-in Membership, with ids and codes only', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const identityId = await adminIdentity(tenant);
    const mfa = async () => (await auditRows(tenant)).filter((r) => MFA_ACTION.test(r.action));
    const step = async (label: string, run: () => Promise<Response>) => {
      const before = (await mfa()).length;
      await run();
      const rows = (await mfa()).slice(before);
      expect(rows.length, `${label}: audit rows written`).toBeGreaterThanOrEqual(1);
      for (const r of rows) {
        expect(r.actor_type, label).toBe('membership');
        expect(r.actor_id, label).toBe(tenant.adminMembershipId);
        expect([r.entity_id, r.data?.credential_id, r.data?.identity_id].filter(Boolean)).toEqual(
          expect.arrayContaining([expect.stringMatching(/^[0-9a-f-]{36}$/)]),
        );
      }
      return rows[0]?.action as string;
    };
    let begun: Json = {};
    const actions: string[] = [];
    actions.push(
      await step('enrol begin', async () => {
        const res = await enrollBegin(api, cookie);
        begun = await res.clone().json();
        return res;
      }),
    );
    const secret = secretOf(begun);
    actions.push(
      await step('enrol confirm', () => enrollConfirm(api, cookie, begun.id, codeAt(secret, clock.now()))),
    );
    clock.advance(STEP_SECONDS * 1000);
    actions.push(
      await step('verify failure', () => verifyFactor(api, cookie, wrongCode(secret, clock.now()))),
    );
    actions.push(await step('verify success', () => verifyFactor(api, cookie, codeAt(secret, clock.now()))));
    actions.push(await step('remove', () => removeCredential(api, cookie, begun.id)));
    expect(new Set(actions).size, `five different actions: ${actions.join(', ')}`).toBe(5);
    expect((await credentialsOf(t, identityId))[0]?.status).toBe('revoked');

    // ids, codes and numbers only: no secret, URI or code in any row of the tenant
    const text = JSON.stringify(await auditRows(tenant));
    expect(text).not.toContain(b32encode(secret));
    expect(text).not.toContain('otpauth');
    expect(text).not.toMatch(/"(code|secret)"\s*:/);
  });

  it('the secret, its URI and the codes never appear in any log line, and the sealed column holds none of them', async () => {
    const tenant = await newTenant();
    const cookie = await adminSession(tenant);
    const from = logs.length;
    const begun = (await (await enrollBegin(api, cookie)).json()) as Json;
    const secret = secretOf(begun);
    const codes: string[] = [codeAt(secret, clock.now())];
    expect((await enrollConfirm(api, cookie, begun.id, codes[0] as string)).ok).toBe(true);
    clock.advance(STEP_SECONDS * 1000);
    codes.push(wrongCode(secret, clock.now()), codeAt(secret, clock.now()));
    await verifyFactor(api, cookie, codes[1] as string);
    await verifyFactor(api, cookie, codes[2] as string);
    const blob = logs.slice(from).join('\n');
    expect(blob.length).toBeGreaterThan(0); // the requests were logged, so an empty result is not "nothing captured"
    for (const needle of [
      b32encode(secret),
      secret.toString('hex'),
      secret.toString('base64'),
      otpauthOf(begun) as string,
    ])
      expect(blob.includes(needle), needle.slice(0, 12)).toBe(false);
    for (const c of codes) expect(blob).not.toMatch(new RegExp(`["=:/]${c}["&,}/\\s]`));
  });
});

// ---------- removal of a member does not leave a usable stamp ----------

describe('a removed Membership cannot use its stamp', () => {
  it('after the Membership is removed its session is dead, so the stamp approves nothing', async () => {
    const tenant = await newTenant();
    const staff = await addStaff(t.db, testKeys(), {
      tenantId: tenant.tenantId,
      email: 'second.factor.gone@example.com',
    });
    const cookie = await makeSession(t.db, tenant.tenantId, staff.membershipId, clock.now(), ADMIN_PERMS);
    const e = await enrol(api, cookie);
    expect((await freshFactor(api, cookie, e.secret)).ok).toBe(true);
    const id = await ask(tenant);
    await t.db.withTenant(tenant.tenantId, (tx) => removeMembership(tx, staff.membershipId, clock.now()));
    expect((await approve(cookie, id)).status).toBe(401);
    expect(await requestRow(tenant, id)).toMatchObject({ status: 'pending' });
  });
});
