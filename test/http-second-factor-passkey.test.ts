// M10-04c (PADR-091): passkeys as a second factor. Written from the approved plan
// (.orchestration/M10-04b-04c-ui/03-plan.md, "M10-04c - Passkeys") BEFORE the code exists. Everything goes through the HTTP
// contract; the WebAuthn responses are built by a SYNTHETIC authenticator (test/support/passkey.ts: a P-256 key pair and
// hand-made CBOR, node:crypto only), so the real verification code is exercised and nothing is mocked.
//
// What the plan fixes, and these tests assume:
//   * iam.identity_credential gains kind 'passkey' (secret_ciphertext nullable; credential_id unique, public_key, sign_count,
//     transports, aaguid); iam.session.second_factor_kind accepts 'passkey'; the schema gate moves to 62.
//   * iam.webauthn_challenge (platform-scoped, no tenant_id): identity_id, session_id, challenge, purpose
//     ('register'|'authenticate'), created_at, expires_at (short TTL), used_at. A challenge is consumed by ONE atomic update
//     (used_at null AND expires_at > the platform clock), so two concurrent verifies have exactly one winner and an expired
//     challenge never verifies. It is tied to the session that opened it.
//   * the same 2-active cap across kinds, the same "fresh factor to add a second / to remove any" rules, the same
//     10-per-15-minutes wrong-attempt counter as the authenticator app.
//   * sign count: refuse only a decrease (new < stored); 0 -> 0 and new >= stored pass.
// Where a response field or status the plan does not fix is assumed, it is named in test/support/passkey.ts. A new Problem
// code is NOT expected (second_factor_required, rate_limited, bad_request, not_found exist), but the new paths are additive
// changes to api/openapi.yaml: the oasdiff gate in GitHub CI sees them.
// Synthetic data only; time from the platform clock.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { SUPPORTED_SCHEMA } from '../src/platform/db/schema-version.ts';
import { addStaffMember as addStaff } from '../src/platform/identity/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { type ApiHarness, makeServiceClient, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import {
  assertion,
  attestation,
  authOptions,
  authVerify,
  makeAuthenticator,
  PASSKEY,
  PASSKEY_ROUTES,
  registerOptions,
  registerPasskey,
  registerVerify,
  removePasskey,
  tryAuthenticate,
  tryRegister,
} from './support/passkey.ts';
import {
  credentialsOf,
  enrol,
  enrollBegin,
  freshFactor,
  identityOfMembership,
  removeCredential,
  sessionStamp,
  sfCall,
} from './support/second-factor.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const MIN = 60_000;
const PROBE = '/v1/locations';
const ADMIN_PERMS = [
  ...new Set([
    ...platformPermissions()
      .list()
      .map((d) => d.key),
    'operator_access.manage',
    'roles.manage',
    'service_clients.manage',
    'sign_in_policy.manage',
  ]),
];

const clock = new TestClock('2026-12-14T08:00:00Z');
let t: TestDb;
let api: ApiHarness;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;
const newTenant = () => makeTenant(t.db, `Passkey ${++seq}`, 'AE');

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  api = await startApi(t.db, clock);
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---------- helpers ----------

const session = (tenant: Tenant, perms: string[] = ADMIN_PERMS) =>
  makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, clock.now(), perms);
const identityOf = (tenant: Tenant) =>
  identityOfMembership(t, tenant.tenantId, tenant.adminMembershipId as string);
const problem = async (res: Response) => (await res.json()) as Json;
const strip = ({ type: _t, instance: _i, ...rest }: Json) => rest;
const active = async (identityId: string) =>
  (await credentialsOf(t, identityId)).filter((r) => r.status === 'active');
const challengeRows = async (identityId: string) =>
  (
    await root.query(`select * from iam.webauthn_challenge where identity_id = $1 order by created_at, id`, [
      identityId,
    ])
  ).rows as Json[];
const passkeyRow = async (identityId: string, id: string) =>
  ((await credentialsOf(t, identityId)).find((r) => r.id === id) ?? null) as Json | null;
const verifiedAt = async (cookie: string) =>
  (await sessionStamp(t, cookie))?.second_factor_verified_at ?? null;

async function setPolicy(tenant: Tenant, methods: string[]) {
  await root.query(
    `insert into platform.tenant_sign_in_policy (tenant_id, required_methods, updated_at, updated_by_membership_id)
     values ($1, $2::text[], $3, $4)
     on conflict (tenant_id) do update set required_methods = excluded.required_methods`,
    [tenant.tenantId, methods, clock.now(), tenant.adminMembershipId],
  );
}
async function expectRefused(res: Response, why: string) {
  expect(res.ok, why).toBe(false);
  expect(res.status, why).toBeGreaterThanOrEqual(400);
  expect(res.status, why).toBeLessThan(500);
}

// ---------- the contract and the migration ----------

describe('the contract and the schema', () => {
  it('api/openapi.yaml documents the passkey paths and the schema gate moved to 62', async () => {
    const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
      paths: Record<string, Record<string, unknown>>;
    };
    for (const p of [
      `${PASSKEY}/register/options`,
      `${PASSKEY}/register/verify`,
      `${PASSKEY}/authenticate/options`,
      `${PASSKEY}/authenticate/verify`,
    ])
      expect(Object.keys(spec.paths[p] ?? {}), p).toEqual(['post']);
    expect(Object.keys(spec.paths[`${PASSKEY}/{id}`] ?? {})).toEqual(['delete']);
    expect(SUPPORTED_SCHEMA.min).toBeGreaterThanOrEqual(62);
    const r = await root.query('select platform.schema_version() as v');
    expect(Number(r.rows[0].v)).toBeGreaterThanOrEqual(62);
  });

  it('iam.webauthn_challenge is platform-scoped (no tenant_id), has the plan columns, and crm_app can read, insert and update it', async () => {
    const cols = (
      await root.query(
        `select column_name from information_schema.columns
          where table_schema = 'iam' and table_name = 'webauthn_challenge'`,
      )
    ).rows.map((r: Json) => r.column_name as string);
    for (const c of [
      'id',
      'identity_id',
      'session_id',
      'challenge',
      'purpose',
      'created_at',
      'expires_at',
      'used_at',
    ])
      expect(cols, c).toContain(c);
    expect(cols).not.toContain('tenant_id');
    for (const priv of ['select', 'insert', 'update']) {
      const r = await root.query(
        `select has_table_privilege('crm_app', 'iam.webauthn_challenge', $1) as ok`,
        [priv],
      );
      expect(r.rows[0].ok, priv).toBe(true);
    }
  });

  it('the credential table accepts a passkey row and refuses malformed ones (a TOTP row with no secret; a passkey row with no credential id or key; a repeated credential id)', async () => {
    const identity = (
      await root.query(
        `insert into iam.identity (issuer, subject) values ('https://id.test.invalid/realms/crm', $1) returning id`,
        [`passkey-schema-${crypto.randomUUID()}`],
      )
    ).rows[0].id as string;
    const insertPasskey = (credentialId: Buffer | null, publicKey: Buffer | null) =>
      root.query(
        `insert into iam.identity_credential (identity_id, kind, status, credential_id, public_key, sign_count)
         values ($1, 'passkey', 'active', $2, $3, 0)`,
        [identity, credentialId, publicKey],
      );
    const cid = Buffer.from(crypto.randomUUID());
    await insertPasskey(cid, Buffer.from('synthetic-public-key')); // control: a well-formed passkey row is accepted
    await expect(insertPasskey(cid, Buffer.from('synthetic-public-key'))).rejects.toThrow(
      /unique|duplicate/i,
    );
    await expect(insertPasskey(null, Buffer.from('k'))).rejects.toThrow(/check/i);
    await expect(insertPasskey(Buffer.from(crypto.randomUUID()), null)).rejects.toThrow(/check/i);
    await expect(
      root.query(
        `insert into iam.identity_credential (identity_id, kind, status, secret_ciphertext) values ($1, 'totp', 'active', null)`,
        [identity],
      ),
    ).rejects.toThrow(/check/i);
    await expect(
      root.query(
        `insert into iam.identity_credential (identity_id, kind, status, secret_ciphertext) values ($1, 'sms', 'active', $2)`,
        [identity, Buffer.from('x')],
      ),
    ).rejects.toThrow(/check/i);
  });

  it("iam.session.second_factor_kind accepts 'passkey' and still refuses an unknown kind", async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const [, , secret] = /^s1\.([0-9a-f-]{36})\.(.+)$/.exec(cookie) ?? [];
    const { hashSecret } = await import('../src/platform/http/auth.ts');
    const set = (kind: string) =>
      root.query(`update iam.session set second_factor_kind = $2 where token_hash = $1`, [
        hashSecret(secret as string),
        kind,
      ]);
    await set('passkey');
    expect((await sessionStamp(t, cookie))?.second_factor_kind).toBe('passkey');
    await expect(set('sms')).rejects.toThrow(/check/i);
  });
});

// ---------- criterion 1: a registered passkey completes the step-up ----------

describe('a registered passkey completes the step-up and stamps second_factor_kind passkey', () => {
  it('registers (active at once, public key stored, no secret), then authenticates: 200 { kind: passkey } and the CALLING session is stamped with the platform clock', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const other = await session(tenant);

    const reg = await registerPasskey(api, cookie);
    const row = await passkeyRow(identityId, reg.id);
    expect(row).toMatchObject({ kind: 'passkey', status: 'active' });
    expect(row.secret_ciphertext).toBeNull();
    expect(Buffer.from(row.credential_id).equals(reg.authenticator.credentialId)).toBe(true);
    expect(row.public_key).not.toBeNull();
    expect(Number(row.sign_count)).toBe(0);
    expect(row.confirmed_at).not.toBeNull();
    expect((await sessionStamp(t, cookie))?.second_factor_verified_at).toBeNull(); // registering is not a verification

    clock.advance(MIN);
    const done = await tryAuthenticate(api, cookie, reg.authenticator, 1);
    expect(done.res.status).toBe(200);
    const body = (await done.res.json()) as Json;
    expect(body.kind).toBe('passkey');
    expect(new Date(body.verified_at).getTime()).toBe(clock.now().getTime());
    const stamp = await sessionStamp(t, cookie);
    expect(stamp?.second_factor_kind).toBe('passkey');
    expect(new Date(stamp?.second_factor_verified_at as Date).getTime()).toBe(clock.now().getTime());
    expect((await sessionStamp(t, other))?.second_factor_verified_at).toBeNull(); // only THIS session
    expect(done.res.headers.get('cache-control')).toMatch(/no-store/);
  });

  it("the stamp satisfies the sign-in gate for policy ['passkey']: gated before, allowed after (the same way a totp stamp does)", async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    await setPolicy(tenant, ['passkey']);
    const before = await sfCall(api, cookie, 'GET', PROBE);
    expect(before.status).toBe(403);
    expect((await problem(before)).code).toBe('second_factor_required');
    const reg = await registerPasskey(api, cookie); // /v1/me/second-factor/* stays open while restricted
    expect((await sfCall(api, cookie, 'GET', PROBE)).status).toBe(403); // a registration alone is no stamp
    expect((await tryAuthenticate(api, cookie, reg.authenticator, 1)).res.status).toBe(200);
    expect((await sfCall(api, cookie, 'GET', PROBE)).status).toBe(200);
  });

  it('refuses a response that is not the registered authenticator or not for this site, each leaving the session unstamped: unknown credential, same credential id signed with another key, another origin, another relying-party id, a create-type answer to a get', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const reg = await registerPasskey(api, cookie);
    const stranger = makeAuthenticator();
    const attempts: [string, Parameters<typeof tryAuthenticate>[2], Parameters<typeof tryAuthenticate>[4]][] =
      [
        ['an authenticator never registered', stranger, {}],
        [
          'the credential id of the real one, a different private key',
          reg.authenticator,
          { signWith: stranger.privateKey },
        ],
        ['another origin', reg.authenticator, { origin: 'https://evil.example.invalid' }],
        ['another relying-party id', reg.authenticator, { rpId: 'evil.example.invalid' }],
        ['the wrong clientData type', reg.authenticator, { type: 'webauthn.create' }],
      ];
    for (const [why, who, flaws] of attempts) {
      const r = await tryAuthenticate(api, cookie, who, 1, flaws);
      await expectRefused(r.res, why);
    }
    expect(await verifiedAt(cookie)).toBeNull();
    // control: the right response still works (the refusals did not burn the credential), so the loop above refused by rule
    expect((await tryAuthenticate(api, cookie, reg.authenticator, 1)).res.status).toBe(200);
  });

  it('refuses a registration that is for another site or origin, or signed for another challenge, and stores nothing', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    for (const flaws of [
      { origin: 'https://evil.example.invalid' },
      { rpId: 'evil.example.invalid' },
      { type: 'webauthn.get' },
    ]) {
      const { res } = await tryRegister(api, cookie, makeAuthenticator(), 0, flaws);
      await expectRefused(res, JSON.stringify(flaws));
    }
    const o = (await (await registerOptions(api, cookie)).json()) as Json;
    const wrongChallenge = Buffer.from('a challenge the server never issued').toString('base64url');
    await expectRefused(
      await registerVerify(api, cookie, attestation(makeAuthenticator(), wrongChallenge, o.rp?.id)),
      'unissued challenge',
    );
    expect(await credentialsOf(t, identityId)).toHaveLength(0);
    expect((await tryRegister(api, cookie)).res.ok).toBe(true); // control
  });

  it('the 11th wrong assertion in 15 minutes is refused even for the right authenticator (the existing counter), and it lets go after the window', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const reg = await registerPasskey(api, cookie);
    const stranger = makeAuthenticator();
    for (let i = 0; i < 10; i++) await tryAuthenticate(api, cookie, stranger, 1);
    const blocked = await tryAuthenticate(api, cookie, reg.authenticator, 1);
    expect([403, 429]).toContain(blocked.res.status);
    expect(await verifiedAt(cookie)).toBeNull();
    clock.advance(16 * MIN);
    expect((await tryAuthenticate(api, cookie, reg.authenticator, 1)).res.status).toBe(200);
  });

  it('writes audit rows for register and verify that name the credential and carry no challenge, key or signature', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const reg = await registerPasskey(api, cookie);
    const out = await tryAuthenticate(api, cookie, reg.authenticator, 1);
    const rows = (await t.db.withTenant(tenant.tenantId, ({ db }) =>
      db.selectFrom('platform.audit_log').selectAll().orderBy('at').orderBy('id').execute(),
    )) as Json[];
    const mine = rows.filter((r) => /second_factor/.test(r.action) && r.entity_id === reg.id);
    expect(mine.length).toBeGreaterThanOrEqual(2);
    const text = JSON.stringify(rows);
    for (const secret of [
      out.challenge as string,
      reg.authenticator.credentialId.toString('base64url'),
      reg.authenticator.cosePublicKey.toString('base64url'),
      (out.body as Json).response.signature,
    ])
      expect(text.includes(secret), 'audit data must not hold WebAuthn material').toBe(false);
  });
});

// ---------- criterion 2: the cap across kinds ----------

describe('at most 2 active credentials across kinds', () => {
  it('totp first: a passkey needs a fresh factor to be added, then fills the second place, and a third of either kind is refused for the cap (not for freshness)', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const totp = await enrol(api, cookie);

    const stale = await tryRegister(api, cookie);
    expect(stale.res.status).toBe(403);
    expect((await problem(stale.res)).code).toBe('second_factor_required');
    expect(await active(identityId)).toHaveLength(1);

    expect((await freshFactor(api, cookie, totp.secret)).ok).toBe(true);
    const pk = await registerPasskey(api, cookie);
    expect((await active(identityId)).map((r) => r.kind).sort()).toEqual(['passkey', 'totp']);

    const thirdPasskey = await tryRegister(api, cookie);
    await expectRefused(thirdPasskey.res, 'third passkey');
    expect((await problem(thirdPasskey.res)).code).not.toBe('second_factor_required');
    const thirdTotp = await enrollBegin(api, cookie);
    await expectRefused(thirdTotp, 'third totp');
    expect((await problem(thirdTotp)).code).not.toBe('second_factor_required');
    expect(await credentialsOf(t, identityId)).toHaveLength(2);

    // control: removing the passkey (the stamp is fresh) makes room again
    expect((await removePasskey(api, cookie, pk.id)).ok).toBe(true);
    expect((await tryRegister(api, cookie)).res.ok).toBe(true);
  });

  it('passkey first: a second passkey fills the cap, and then neither a totp nor a third passkey can be added', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const first = await registerPasskey(api, cookie);
    expect((await tryAuthenticate(api, cookie, first.authenticator, 1)).res.ok).toBe(true);
    await registerPasskey(api, cookie);
    expect(await active(identityId)).toHaveLength(2);
    await expectRefused(await enrollBegin(api, cookie), 'totp at the cap');
    await expectRefused((await tryRegister(api, cookie)).res, 'third passkey at the cap');
    expect(await credentialsOf(t, identityId)).toHaveLength(2);
  });

  it('two registrations racing for the last place: exactly one is stored', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const first = await registerPasskey(api, cookie);
    expect((await tryAuthenticate(api, cookie, first.authenticator, 1)).res.ok).toBe(true);
    const prepared = await Promise.all(
      [0, 1].map(async () => {
        const a = makeAuthenticator();
        const o = (await (await registerOptions(api, cookie)).json()) as Json;
        return attestation(a, o.challenge, o.rp?.id);
      }),
    );
    const results = await Promise.all(prepared.map((body) => registerVerify(api, cookie, body)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await active(identityId)).toHaveLength(2);
  });
});

// ---------- criterion 3: replay ----------

describe('a replayed assertion is refused', () => {
  it('the same signed assertion sent a second time is refused, the challenge is used exactly once, and the session stamp comes from the first', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const reg = await registerPasskey(api, cookie);
    const first = await tryAuthenticate(api, cookie, reg.authenticator, 3);
    expect(first.res.status).toBe(200);
    const stampedAt = await verifiedAt(cookie);
    clock.advance(MIN);
    const replay = await authVerify(api, cookie, first.body);
    await expectRefused(replay, 'replay');
    expect(await verifiedAt(cookie)).toEqual(stampedAt);
    const used = (await challengeRows(identityId)).filter(
      (c) => c.purpose === 'authenticate' && c.used_at !== null,
    );
    expect(used).toHaveLength(1);
  });

  it('the same registration sent twice stores one credential (a replayed attestation never adds a second place)', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const a = makeAuthenticator();
    const o = (await (await registerOptions(api, cookie)).json()) as Json;
    const body = attestation(a, o.challenge, o.rp?.id);
    expect((await registerVerify(api, cookie, body)).ok).toBe(true);
    await expectRefused(await registerVerify(api, cookie, body), 'replayed attestation');
    expect(await credentialsOf(t, identityId)).toHaveLength(1);
  });

  it('two verifies racing for one challenge: exactly one wins, in every one of 4 rounds', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const reg = await registerPasskey(api, cookie);
    for (let round = 1; round <= 4; round++) {
      const o = (await (await authOptions(api, cookie)).json()) as Json;
      const body = assertion(reg.authenticator, o.challenge, round, o.rpId ?? o.rp?.id);
      const results = await Promise.all([authVerify(api, cookie, body), authVerify(api, cookie, body)]);
      expect(results.filter((r) => r.ok).length, `round ${round}`).toBe(1);
      expect(results.filter((r) => !r.ok).every((r) => r.status >= 400 && r.status < 500)).toBe(true);
      clock.advance(1000);
    }
    const used = (await challengeRows(identityId)).filter(
      (c) => c.purpose === 'authenticate' && c.used_at !== null,
    );
    expect(used).toHaveLength(4);
  });

  it('two registrations racing for one challenge: exactly one wins, in every one of 3 rounds', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    for (let round = 1; round <= 3; round++) {
      const a = makeAuthenticator();
      const o = (await (await registerOptions(api, cookie)).json()) as Json;
      const body = attestation(a, o.challenge, o.rp?.id);
      const results = await Promise.all([
        registerVerify(api, cookie, body),
        registerVerify(api, cookie, body),
      ]);
      expect(results.filter((r) => r.ok).length, `round ${round}`).toBe(1);
      // keep the cap out of the way: drop the new one (a fresh factor is needed once one is active, so use the new
      // credential itself to stamp the session first)
      const won = (await results.find((r) => r.ok)?.json()) as Json;
      expect((await tryAuthenticate(api, cookie, a, 1)).res.ok).toBe(true);
      expect((await removePasskey(api, cookie, won.id)).ok).toBe(true);
    }
    expect((await credentialsOf(t, identityId)).filter((r) => r.status === 'active')).toHaveLength(0);
  });
});

// ---------- criterion 4: the sign count ----------

describe('the sign count', () => {
  it('0 -> 0 is accepted every time (synced passkeys report 0)', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const reg = await registerPasskey(api, cookie, makeAuthenticator(), 0);
    for (let i = 0; i < 3; i++) {
      clock.advance(1000);
      expect((await tryAuthenticate(api, cookie, reg.authenticator, 0)).res.status, `attempt ${i}`).toBe(200);
    }
    expect(Number((await passkeyRow(identityId, reg.id)).sign_count)).toBe(0);
  });

  it('an increase and an equal non-zero count are accepted and stored; a decrease is refused (also back to 0), nothing is stamped or changed, and the next valid count still works', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const reg = await registerPasskey(api, cookie, makeAuthenticator(), 0);
    const stored = async () => Number((await passkeyRow(identityId, reg.id)).sign_count);
    for (const n of [1, 5, 5, 9]) {
      clock.advance(1000);
      expect((await tryAuthenticate(api, cookie, reg.authenticator, n)).res.status, `count ${n}`).toBe(200);
      expect(await stored()).toBe(n);
    }
    const stamped = await verifiedAt(cookie);
    for (const n of [8, 0]) {
      clock.advance(1000); // a stamp from the refused call would differ from the one before
      const r = await tryAuthenticate(api, cookie, reg.authenticator, n);
      await expectRefused(r.res, `regression to ${n}`);
      expect(await stored()).toBe(9);
      expect(await verifiedAt(cookie)).toEqual(stamped);
    }
    clock.advance(1000);
    expect((await tryAuthenticate(api, cookie, reg.authenticator, 10)).res.status).toBe(200);
    expect(await stored()).toBe(10);
  });
});

// ---------- criterion 5: removal ----------

describe('removing the only active credential needs a fresh verification first', () => {
  it('a lone passkey: refused 403 second_factor_required and it stays active; after a passkey verification it is revoked (not deleted, reason removed_by_user), and it can no longer sign in; the freshness lapses with time', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const reg = await registerPasskey(api, cookie);
    const refused = await removePasskey(api, cookie, reg.id);
    expect(refused.status).toBe(403);
    expect((await problem(refused)).code).toBe('second_factor_required');
    expect((await passkeyRow(identityId, reg.id)).status).toBe('active');

    expect((await tryAuthenticate(api, cookie, reg.authenticator, 1)).res.ok).toBe(true);
    clock.advance(11 * MIN); // the stamp is now older than 10 minutes
    const stale = await removePasskey(api, cookie, reg.id);
    expect(stale.status).toBe(403);
    expect((await passkeyRow(identityId, reg.id)).status).toBe('active');

    expect((await tryAuthenticate(api, cookie, reg.authenticator, 2)).res.ok).toBe(true);
    expect((await removePasskey(api, cookie, reg.id)).status).toBe(204);
    const row = await passkeyRow(identityId, reg.id);
    expect(row).toMatchObject({ status: 'revoked', revoked_reason: 'removed_by_user' });
    expect(row.revoked_at).not.toBeNull();
    await expectRefused((await tryAuthenticate(api, cookie, reg.authenticator, 3)).res, 'revoked passkey');
  });

  it('a lone TOTP credential is removable with a PASSKEY stamp too (a fresh verification of either kind counts), and not without one', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const totp = await enrol(api, cookie);
    expect((await freshFactor(api, cookie, totp.secret)).ok).toBe(true);
    const pk = await registerPasskey(api, cookie);
    clock.advance(11 * MIN);
    expect((await removeCredential(api, cookie, totp.id)).status).toBe(403);
    expect((await tryAuthenticate(api, cookie, pk.authenticator, 1)).res.ok).toBe(true);
    expect((await sessionStamp(t, cookie))?.second_factor_kind).toBe('passkey');
    expect((await removeCredential(api, cookie, totp.id)).status).toBe(204);
    expect((await active(identityId)).map((r) => r.id)).toEqual([pk.id]);
  });

  it('removal is audited with the credential id, never the key material', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const reg = await registerPasskey(api, cookie);
    expect((await tryAuthenticate(api, cookie, reg.authenticator, 1)).res.ok).toBe(true);
    expect((await removePasskey(api, cookie, reg.id)).status).toBe(204);
    const rows = (await t.db.withTenant(tenant.tenantId, ({ db }) =>
      db.selectFrom('platform.audit_log').selectAll().execute(),
    )) as Json[];
    expect(rows.some((r) => /removed/.test(r.action) && r.entity_id === reg.id)).toBe(true);
    expect(JSON.stringify(rows).includes(reg.authenticator.cosePublicKey.toString('base64url'))).toBe(false);
  });
});

// ---------- criterion 6: expiry ----------

describe('an expired challenge can never be consumed', () => {
  it('the challenge lives a short time on the platform clock (expires_at after now, at most 10 minutes), and one that is not yet expired still verifies', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const reg = await registerPasskey(api, cookie);
    const o = (await (await authOptions(api, cookie)).json()) as Json;
    const [row] = (await challengeRows(identityId)).filter((c) => c.purpose === 'authenticate');
    const ttl = new Date(row.expires_at).getTime() - clock.now().getTime();
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(10 * MIN);
    clock.set(new Date(new Date(row.expires_at).getTime() - 1)); // one millisecond before the end
    expect(
      (await authVerify(api, cookie, assertion(reg.authenticator, o.challenge, 1, o.rpId ?? o.rp?.id)))
        .status,
    ).toBe(200);
  });

  it('an assertion over a challenge that has expired is refused, the row is never marked used, nothing is stamped; at exactly expires_at it is refused too', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const reg = await registerPasskey(api, cookie);
    const o = (await (await authOptions(api, cookie)).json()) as Json;
    const body = assertion(reg.authenticator, o.challenge, 1, o.rpId ?? o.rp?.id);
    const [row] = (await challengeRows(identityId)).filter((c) => c.purpose === 'authenticate');
    clock.set(new Date(row.expires_at)); // the boundary: expires_at > now is false
    await expectRefused(await authVerify(api, cookie, body), 'at expires_at');
    clock.advance(11 * MIN);
    await expectRefused(await authVerify(api, cookie, body), 'long after');
    const after = (await challengeRows(identityId)).find((c) => c.id === row.id);
    expect(after.used_at).toBeNull();
    expect(await verifiedAt(cookie)).toBeNull();
    // control: a new challenge verifies, so the refusals above were for expiry
    expect((await tryAuthenticate(api, cookie, reg.authenticator, 1)).res.status).toBe(200);
  });

  it('a registration over an expired challenge is refused and stores nothing', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const a = makeAuthenticator();
    const o = (await (await registerOptions(api, cookie)).json()) as Json;
    clock.advance(11 * MIN);
    await expectRefused(
      await registerVerify(api, cookie, attestation(a, o.challenge, o.rp?.id)),
      'expired register',
    );
    expect(await credentialsOf(t, identityId)).toHaveLength(0);
    expect((await tryRegister(api, cookie, a)).res.ok).toBe(true); // control
  });
});

// ---------- criterion 7: isolation ----------

describe("isolation: one person never reaches another person's challenge or credential", () => {
  it("tenant B cannot finish tenant A's challenge, not even with a valid passkey of its own; A's challenge is not burned by the attempt; both people can use their own", async () => {
    const A = await newTenant();
    const B = await newTenant();
    const ca = await session(A);
    const cb = await session(B);
    const aId = await identityOf(A);
    const regA = await registerPasskey(api, ca);
    const regB = await registerPasskey(api, cb);

    const oa = (await (await authOptions(api, ca)).json()) as Json;
    const rp = oa.rpId ?? oa.rp?.id;
    // B answers A's challenge with B's own (valid) key, and A's key is offered to B's session too
    await expectRefused(
      await authVerify(api, cb, assertion(regB.authenticator, oa.challenge, 1, rp)),
      "B over A's challenge",
    );
    await expectRefused(
      await authVerify(api, cb, assertion(regA.authenticator, oa.challenge, 1, rp)),
      "A's key from B's session",
    );
    expect(await verifiedAt(cb)).toBeNull();
    const row = (await challengeRows(aId)).find((c) => c.purpose === 'authenticate');
    expect(row.used_at).toBeNull();

    // B sees its own data (the refusals are not "sees nothing")
    expect((await tryAuthenticate(api, cb, regB.authenticator, 1)).res.status).toBe(200);
    // A's own challenge still verifies
    expect((await authVerify(api, ca, assertion(regA.authenticator, oa.challenge, 1, rp))).status).toBe(200);
    // and B's authenticator does not work for A's identity
    await expectRefused(
      (await tryAuthenticate(api, ca, regB.authenticator, 1)).res,
      "B's key on A's session",
    );
  });

  it('one person, two sessions: a challenge opened on one session cannot be finished from the other, and finishes on its own', async () => {
    const tenant = await newTenant();
    const s1 = await session(tenant);
    const s2 = await session(tenant);
    const reg = await registerPasskey(api, s1);
    const o = (await (await authOptions(api, s1)).json()) as Json;
    const body = assertion(reg.authenticator, o.challenge, 1, o.rpId ?? o.rp?.id);
    await expectRefused(await authVerify(api, s2, body), 'other session');
    expect(await verifiedAt(s2)).toBeNull();
    expect((await authVerify(api, s1, body)).status).toBe(200);
    expect(await verifiedAt(s2)).toBeNull(); // the stamp stays on the session that did it
  });

  it('a challenge of one purpose cannot be used for the other: a register challenge does not authenticate, an authenticate challenge does not register', async () => {
    const tenant = await newTenant();
    const cookie = await session(tenant);
    const identityId = await identityOf(tenant);
    const reg = await registerPasskey(api, cookie);
    const ro = (await (await registerOptions(api, cookie)).json()) as Json; // an open register challenge
    await expectRefused(
      await authVerify(api, cookie, assertion(reg.authenticator, ro.challenge, 1, ro.rp?.id)),
      'register challenge used to authenticate',
    );
    const ao = (await (await authOptions(api, cookie)).json()) as Json;
    const before = (await credentialsOf(t, identityId)).length;
    await expectRefused(
      await registerVerify(api, cookie, attestation(makeAuthenticator(), ao.challenge, ao.rpId ?? ao.rp?.id)),
      'authenticate challenge used to register',
    );
    expect((await credentialsOf(t, identityId)).length).toBe(before);
    expect(await verifiedAt(cookie)).toBeNull();
  });

  it("another person's passkey id answers exactly like an unknown id (404, byte-identical) on DELETE, and stays active; the owner can remove it", async () => {
    const A = await newTenant();
    const B = await newTenant();
    const ca = await session(A);
    const cb = await session(B);
    const aId = await identityOf(A);
    const regA = await registerPasskey(api, ca);
    const regB = await registerPasskey(api, cb);
    expect((await tryAuthenticate(api, cb, regB.authenticator, 1)).res.ok).toBe(true); // B is fresh: not a freshness refusal

    const cross = await removePasskey(api, cb, regA.id);
    const unknown = await removePasskey(api, cb, crypto.randomUUID());
    expect(cross.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(strip(await problem(cross))).toEqual(strip(await problem(unknown)));
    expect((await passkeyRow(aId, regA.id)).status).toBe('active');

    expect((await tryAuthenticate(api, ca, regA.authenticator, 1)).res.ok).toBe(true);
    expect((await removePasskey(api, ca, regA.id)).status).toBe(204);
  });

  it('a service client (bearer) and an unauthenticated call are refused on every passkey route', async () => {
    const tenant = await newTenant();
    const clientId = `svc-${crypto.randomUUID()}`;
    await makeServiceClient(t.db, tenant.tenantId, clientId, ADMIN_PERMS);
    const token = await api.token({ tenantId: tenant.tenantId, clientId });
    for (const path of [
      PASSKEY_ROUTES.registerOptions,
      PASSKEY_ROUTES.registerVerify,
      PASSKEY_ROUTES.authOptions,
      PASSKEY_ROUTES.authVerify,
    ]) {
      const bearer = await fetch(`${api.base}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
        },
        body: '{}',
      });
      expect(bearer.status, `bearer ${path}`).toBe(403);
      const anonymous = await fetch(`${api.base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
        body: '{}',
      });
      expect(anonymous.status, `anonymous ${path}`).toBe(401);
    }
    // control: a person's session is let in
    expect((await registerOptions(api, await session(tenant))).ok).toBe(true);
  });
});

// ---------- the e-mail notice of a changed second factor (PADR-091 D3/D4) ----------
// A separate server with a mailer the test can read. The notice goes out after the change committed, to the person's own
// sign-in address, and says only THAT something changed: `{ to, change }`, never a credential id, a key or a challenge.

describe('the e-mail notice on passkey enrol and remove', () => {
  const keys = testKeys();
  const mailer = new OutboxMailer();
  const failures: string[] = [];
  let noticeApi: ApiHarness;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const waitForNotices = async (n: number) => {
    for (let i = 0; i < 100 && mailer.secondFactorNotices.length < n; i++) await sleep(20);
    return mailer.secondFactorNotices.length;
  };

  beforeAll(async () => {
    noticeApi = await startApi(t.db, clock, {
      secondFactor: { notices: { addressKeys: keys, mailer, onMailFailure: () => failures.push('mail') } },
    });
  }, 60_000);
  afterAll(async () => {
    await noticeApi?.stop();
  });

  async function person(tenant: Tenant) {
    const email = `passkey.notice.${++seq}@example.com`;
    const m = await addStaff(t.db, keys, { tenantId: tenant.tenantId, email });
    const cookie = await makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), ADMIN_PERMS);
    return { email, cookie };
  }

  it('registering a passkey sends one notice "enrolled" to the person\'s own address, and removing it sends one "removed"; each carries only the address and the kind of change', async () => {
    const tenant = await newTenant();
    const { email, cookie } = await person(tenant);
    const before = mailer.secondFactorNotices.length;
    const reg = await registerPasskey(noticeApi, cookie);
    expect(await waitForNotices(before + 1)).toBe(before + 1);
    expect(mailer.secondFactorNotices.at(-1)).toEqual({ to: email, change: 'enrolled' });

    expect((await tryAuthenticate(noticeApi, cookie, reg.authenticator, 1)).res.ok).toBe(true);
    await sleep(100);
    expect(mailer.secondFactorNotices.length, 'a verification sends no notice').toBe(before + 1);

    expect((await removePasskey(noticeApi, cookie, reg.id)).status).toBe(204);
    expect(await waitForNotices(before + 2)).toBe(before + 2);
    expect(mailer.secondFactorNotices.at(-1)).toEqual({ to: email, change: 'removed' });
    expect(Object.keys(mailer.secondFactorNotices.at(-1) as object).sort()).toEqual(['change', 'to']);
  });

  it("a refused change sends nothing: a bad attestation, a removal without a fresh factor, and another person's passkey id", async () => {
    const tenant = await newTenant();
    const { cookie } = await person(tenant);
    const other = await person(tenant);
    const theirs = await registerPasskey(noticeApi, other.cookie);
    const mine = await registerPasskey(noticeApi, cookie);
    await waitForNotices(mailer.secondFactorNotices.length); // let the two enrolments' notices arrive first
    await sleep(150);
    const settled = mailer.secondFactorNotices.length;

    await tryRegister(noticeApi, cookie, makeAuthenticator(), 0, { origin: 'https://evil.example.invalid' });
    expect((await removePasskey(noticeApi, cookie, mine.id)).status).toBe(403); // no fresh factor
    expect((await removePasskey(noticeApi, cookie, theirs.id)).status).toBe(404);
    await sleep(250);
    expect(mailer.secondFactorNotices.length).toBe(settled);
  });

  it('a person with no address on file gets no notice and the change still succeeds; a mailer that fails is reported as an event and never fails the request', async () => {
    const tenant = await newTenant();
    const noAddress = await session(tenant); // the tenant admin made by makeTenant has no sign-in address
    const settled = mailer.secondFactorNotices.length;
    await registerPasskey(noticeApi, noAddress);
    await sleep(250);
    expect(mailer.secondFactorNotices.length).toBe(settled);

    const failing = new OutboxMailer();
    failing.sendSecondFactorChanged = () => Promise.reject(new Error('smtp down'));
    const failed: string[] = [];
    const failApi = await startApi(t.db, clock, {
      secondFactor: {
        notices: { addressKeys: keys, mailer: failing, onMailFailure: () => failed.push('x') },
      },
    });
    try {
      const { cookie } = await person(tenant);
      const reg = await tryRegister(failApi, cookie);
      expect(reg.res.ok).toBe(true);
      for (let i = 0; i < 100 && failed.length === 0; i++) await sleep(20);
      expect(failed).toEqual(['x']);
    } finally {
      await failApi.stop();
    }
  });
});
