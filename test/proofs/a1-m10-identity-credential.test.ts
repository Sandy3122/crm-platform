// Proof A1, what M10-04 adds (PADR-091): the platform-scoped table iam.identity_credential and the two expand-only
// columns on the tenant table iam.session. Written from the plan (.orchestration/M10-04/03-plan.md, migration steps 1-2)
// BEFORE the migration exists.
//   - the credential table is keyed to a global identity: NO tenant_id column (same shape and reasoning as iam.identity_email);
//     the application may select, insert and update it and never delete or truncate (credentials are revoked, not removed);
//     only `totp` is a kind today and only pending / active / revoked are states; a credential must belong to a real identity.
//   - the session columns do not weaken iam.session: row security stays enabled AND forced with exactly the standard policy,
//     the columns are nullable (an existing session has no stamp, which fails closed), and tenant B neither sees nor changes
//     tenant A's stamp, while seeing and changing its own (so the test cannot pass by seeing nothing).
// Synthetic data only.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

let t: TestDb;
let A: { tenantId: string; adminMembershipId: string };
let B: { tenantId: string; adminMembershipId: string };
let identityId: string;
const sessionOf = new Map<string, string>();

const insertCredential = (over: Record<string, unknown> = {}) => {
  const v = {
    id: uuidv7(),
    identity_id: identityId,
    kind: 'totp',
    status: 'pending',
    algorithm: 'sha1',
    digits: 6,
    period_seconds: 30,
    ...over,
  };
  return t.db.withPlatform((tx) =>
    sql`insert into iam.identity_credential
          (id, identity_id, kind, status, secret_ciphertext, algorithm, digits, period_seconds, created_at)
        values (${v.id}::uuid, ${v.identity_id}::uuid, ${v.kind}, ${v.status}, ${randomBytes(48)},
                ${v.algorithm}, ${v.digits}, ${v.period_seconds}, now())`.execute(tx.db),
  );
};

async function seedSession(tenant: { tenantId: string; adminMembershipId: string }, stampedAt: Date) {
  const id = uuidv7();
  sessionOf.set(tenant.tenantId, id);
  await t.db.withTenant(tenant.tenantId, (tx) =>
    sql`insert into iam.session
          (id, token_hash, membership_id, authenticated_at, last_seen_at, second_factor_verified_at, second_factor_kind)
        values (${id}::uuid, ${randomBytes(32)}, ${tenant.adminMembershipId}::uuid, now(), now(), ${stampedAt}, 'totp')`.execute(
      tx.db,
    ),
  );
}
const stampsSeenBy = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{
          id: string;
          second_factor_kind: string | null;
        }>`select id, second_factor_kind from iam.session where second_factor_verified_at is not null`.execute(
          tx.db,
        )
      ).rows,
  );

beforeAll(async () => {
  t = await createTestDb();
  A = (await makeTenant(t.db, 'A1M10 Factor One', 'AE')) as typeof A;
  B = (await makeTenant(t.db, 'A1M10 Factor Two', 'IN')) as typeof B;
  identityId = randomUUID();
  await t.db.withPlatform((tx) =>
    sql`insert into iam.identity (id, issuer, subject)
        values (${identityId}::uuid, 'https://id.test.invalid/realms/crm', ${`a1-m10-${identityId}`})`.execute(
      tx.db,
    ),
  );
  await seedSession(A, new Date('2026-12-14T08:00:00Z'));
  await seedSession(B, new Date('2026-12-14T09:00:00Z'));
}, 180_000);
afterAll(async () => t?.dispose());

describe('A1 coverage: iam.identity_credential (platform-scoped, per identity)', () => {
  it('exists without a tenant_id column, with the columns the plan names, and a sealed (bytea) secret', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select column_name, data_type, is_nullable from information_schema.columns
        where table_schema = 'iam' and table_name = 'identity_credential'`,
    );
    const cols = new Map(r.rows.map((c) => [c.column_name as string, c]));
    expect(cols.has('tenant_id')).toBe(false);
    for (const name of [
      'id',
      'identity_id',
      'kind',
      'status',
      'secret_ciphertext',
      'algorithm',
      'digits',
      'period_seconds',
      'last_accepted_step',
      'created_at',
      'confirmed_at',
      'revoked_at',
      'revoked_reason',
      // M10-04c: the passkey columns, all nullable (a TOTP row has none of them)
      'credential_id',
      'public_key',
      'sign_count',
      'transports',
      'aaguid',
    ])
      expect(cols.has(name), name).toBe(true);
    // M10-04c: nullable now (a passkey has no sealed secret); the per-kind CHECK below keeps a TOTP row's secret mandatory
    expect(cols.get('secret_ciphertext')).toMatchObject({ data_type: 'bytea', is_nullable: 'YES' });
    for (const name of ['credential_id', 'public_key', 'sign_count', 'transports', 'aaguid'])
      expect(cols.get(name)?.is_nullable, name).toBe('YES');
    expect(cols.get('last_accepted_step')?.data_type).toBe('bigint');
  });

  it('the application may select, insert and update, but never delete or truncate (credentials are revoked, not removed)', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select has_table_privilege('crm_app', 'iam.identity_credential', 'SELECT') as sel,
              has_table_privilege('crm_app', 'iam.identity_credential', 'INSERT') as ins,
              has_table_privilege('crm_app', 'iam.identity_credential', 'UPDATE') as upd,
              has_table_privilege('crm_app', 'iam.identity_credential', 'DELETE') as del,
              has_table_privilege('crm_app', 'iam.identity_credential', 'TRUNCATE') as trunc`,
    );
    expect(r.rows[0]).toEqual({ sel: true, ins: true, upd: true, del: false, trunc: false });
    await insertCredential();
    await expect(
      t.db.withPlatform((tx) => sql`delete from iam.identity_credential`.execute(tx.db)),
    ).rejects.toThrow(/permission denied/);
  });

  it('only the kinds totp and passkey and the states pending, active, revoked are accepted; a credential needs a real identity (mutation: the good one is accepted)', async () => {
    await expect(insertCredential()).resolves.toBeDefined(); // control
    await expect(insertCredential({ kind: 'sms' })).rejects.toThrow(/check constraint|violates/);
    await expect(insertCredential({ status: 'bogus' })).rejects.toThrow(/check constraint|violates/);
    for (const status of ['active', 'revoked'])
      await expect(insertCredential({ status })).resolves.toBeDefined();
    await expect(insertCredential({ identity_id: randomUUID() })).rejects.toThrow(/foreign key|violates/);
  });

  it('each kind carries its own material: a TOTP row needs its secret, a passkey row needs credential_id, public_key and sign_count and no secret; a credential id is unique (M10-04c)', async () => {
    const insertRaw = (
      kind: string,
      cols: { secret?: Buffer | null; cid?: Buffer | null; key?: Buffer | null; count?: number | null },
    ) =>
      t.db.withPlatform((tx) =>
        sql`insert into iam.identity_credential
              (id, identity_id, kind, status, secret_ciphertext, credential_id, public_key, sign_count, created_at)
            values (${uuidv7()}::uuid, ${identityId}::uuid, ${kind}, 'active', ${cols.secret ?? null}, ${cols.cid ?? null},
                    ${cols.key ?? null}, ${cols.count ?? null}, now())`.execute(tx.db),
      );
    const cid = randomBytes(32);
    // controls: the right material for each kind is accepted (a passkey with NO secret, a TOTP with no passkey columns)
    await expect(insertRaw('passkey', { cid, key: randomBytes(77), count: 0 })).resolves.toBeDefined();
    await expect(insertRaw('totp', { secret: randomBytes(48) })).resolves.toBeDefined();
    // mutations: the same rows with the material removed
    await expect(insertRaw('totp', { secret: null })).rejects.toThrow(/check constraint|violates/);
    await expect(insertRaw('passkey', { cid: null, key: randomBytes(77), count: 0 })).rejects.toThrow(
      /check constraint|violates/,
    );
    await expect(insertRaw('passkey', { cid: randomBytes(32), key: null, count: 0 })).rejects.toThrow(
      /check constraint|violates/,
    );
    await expect(
      insertRaw('passkey', { cid: randomBytes(32), key: randomBytes(77), count: null }),
    ).rejects.toThrow(/check constraint|violates/);
    // a passkey row cannot pass as a TOTP row either way round: a secret alone is not a passkey
    await expect(insertRaw('passkey', { secret: randomBytes(48) })).rejects.toThrow(
      /check constraint|violates/,
    );
    // one credential id, one row (a replayed registration cannot add a second)
    await expect(insertRaw('passkey', { cid, key: randomBytes(77), count: 0 })).rejects.toThrow(
      /duplicate key|unique/,
    );
    await expect(
      insertRaw('passkey', { cid: randomBytes(32), key: randomBytes(77), count: -1 }),
    ).rejects.toThrow(/check constraint|violates/);
  });

  it('the application can mark a credential revoked (update) and the row stays', async () => {
    const id = uuidv7();
    await insertCredential({ id, status: 'active' });
    await t.db.withPlatform((tx) =>
      sql`update iam.identity_credential set status = 'revoked', revoked_at = now(), revoked_reason = 'removed_by_user'
          where id = ${id}::uuid`.execute(tx.db),
    );
    const root = await t.raw('postgres');
    const r = await root.query('select status, revoked_reason from iam.identity_credential where id = $1', [
      id,
    ]);
    expect(r.rows).toEqual([{ status: 'revoked', revoked_reason: 'removed_by_user' }]);
  });
});

// M10-04c (PADR-091): iam.webauthn_challenge, platform-scoped like iam.identity_credential (no tenant_id, no row level
// security). Its access control is the identity_id AND session_id every query filters on; the route-level isolation
// (tenant B cannot finish tenant A's challenge, one identity's second session cannot) is proved through HTTP in
// test/http-second-factor-passkey.test.ts. Here: the shape, the grants and the one-guarded-update consume.
describe('A1 coverage: iam.webauthn_challenge (platform-scoped, per identity and session)', () => {
  const sessionA = uuidv7();
  const insertChallenge = (over: Record<string, unknown> = {}) => {
    const v = {
      id: uuidv7(),
      identity_id: identityId,
      session_id: sessionA,
      challenge: randomBytes(32),
      purpose: 'authenticate',
      created_at: new Date('2026-12-14T08:00:00Z'),
      expires_at: new Date('2026-12-14T08:05:00Z'),
      ...over,
    };
    return t.db.withPlatform(async (tx) => {
      await sql`insert into iam.webauthn_challenge (id, identity_id, session_id, challenge, purpose, created_at, expires_at)
        values (${v.id}::uuid, ${v.identity_id}::uuid, ${v.session_id}::uuid, ${v.challenge}, ${v.purpose},
                ${v.created_at}, ${v.expires_at})`.execute(tx.db);
      return v.id as string;
    });
  };
  /** the route's one guarded update: true when this call took the challenge */
  const consume = (id: string, now: Date) =>
    t.db.withPlatform(async (tx) => {
      const r = await sql`update iam.webauthn_challenge set used_at = ${now}
        where id = ${id}::uuid and used_at is null and expires_at > ${now}`.execute(tx.db);
      return Number(r.numAffectedRows ?? 0) === 1;
    });

  it('exists without a tenant_id column; the application may select, insert and update but never delete or truncate', async () => {
    const root = await t.raw('postgres');
    const cols = (
      await root.query(
        `select column_name from information_schema.columns where table_schema = 'iam' and table_name = 'webauthn_challenge'`,
      )
    ).rows.map((c) => c.column_name as string);
    expect(cols).not.toContain('tenant_id');
    for (const name of [
      'id',
      'identity_id',
      'session_id',
      'challenge',
      'purpose',
      'created_at',
      'expires_at',
      'used_at',
    ])
      expect(cols, name).toContain(name);
    const r = await root.query(
      `select has_table_privilege('crm_app', 'iam.webauthn_challenge', 'SELECT') as sel,
              has_table_privilege('crm_app', 'iam.webauthn_challenge', 'INSERT') as ins,
              has_table_privilege('crm_app', 'iam.webauthn_challenge', 'UPDATE') as upd,
              has_table_privilege('crm_app', 'iam.webauthn_challenge', 'DELETE') as del,
              has_table_privilege('crm_app', 'iam.webauthn_challenge', 'TRUNCATE') as trunc`,
    );
    expect(r.rows[0]).toEqual({ sel: true, ins: true, upd: true, del: false, trunc: false });
    await insertChallenge(); // control: the application can write it
    await expect(
      t.db.withPlatform((tx) => sql`delete from iam.webauthn_challenge`.execute(tx.db)),
    ).rejects.toThrow(/permission denied/);
  });

  it('only the purposes register and authenticate, a 16-64 byte challenge, a lifetime of at most 10 minutes and a real identity are accepted (mutation: the good row is accepted)', async () => {
    await expect(insertChallenge()).resolves.toBeDefined(); // control
    await expect(insertChallenge({ purpose: 'login' })).rejects.toThrow(/check constraint|violates/);
    await expect(insertChallenge({ challenge: randomBytes(8) })).rejects.toThrow(/check constraint|violates/);
    await expect(insertChallenge({ challenge: randomBytes(65) })).rejects.toThrow(
      /check constraint|violates/,
    );
    await expect(insertChallenge({ expires_at: new Date('2026-12-14T08:11:00Z') })).rejects.toThrow(
      /check constraint|violates/,
    );
    await expect(insertChallenge({ expires_at: new Date('2026-12-14T08:00:00Z') })).rejects.toThrow(
      /check constraint|violates/,
    );
    await expect(insertChallenge({ identity_id: randomUUID() })).rejects.toThrow(/foreign key|violates/);
  });

  it('one guarded update consumes a challenge exactly once, never an expired one (not even at expires_at), and two concurrent consumers have one winner', async () => {
    const live = await insertChallenge();
    expect(await consume(live, new Date('2026-12-14T08:04:59.999Z'))).toBe(true);
    expect(await consume(live, new Date('2026-12-14T08:04:59.999Z'))).toBe(false); // used

    const edge = await insertChallenge();
    expect(await consume(edge, new Date('2026-12-14T08:05:00Z'))).toBe(false); // exactly expires_at
    expect(await consume(edge, new Date('2026-12-14T09:00:00Z'))).toBe(false); // long after
    const root = await t.raw('postgres');
    expect(
      (await root.query('select used_at from iam.webauthn_challenge where id = $1', [edge])).rows[0].used_at,
    ).toBeNull();

    for (let round = 0; round < 5; round++) {
      const id = await insertChallenge();
      const wins = (
        await Promise.all([1, 2, 3].map(() => consume(id, new Date('2026-12-14T08:01:00Z'))))
      ).filter(Boolean);
      expect(wins, `round ${round}`).toHaveLength(1);
    }
  });
});

describe('A1 coverage: the new iam.session columns do not weaken the tenant table', () => {
  it('row security is still enabled and forced with exactly the standard policy; the stamp columns are nullable', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'iam' and c.relname = 'session'`,
    );
    expect(r.rows[0]).toMatchObject({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: 1,
      expr: '(tenant_id = platform.current_tenant_id())',
    });
    const cols = await root.query(
      `select column_name, data_type, is_nullable from information_schema.columns
        where table_schema = 'iam' and table_name = 'session' and column_name like 'second_factor%'
        order by column_name`,
    );
    expect(cols.rows).toEqual([
      { column_name: 'second_factor_kind', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'second_factor_verified_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
    ]);
  });

  it("each tenant sees only its own stamped session (both non-empty); tenant B cannot read, change or clear A's stamp", async () => {
    const a = await stampsSeenBy(A.tenantId);
    const b = await stampsSeenBy(B.tenantId);
    expect(a.map((r) => r.id)).toEqual([sessionOf.get(A.tenantId)]);
    expect(b.map((r) => r.id)).toEqual([sessionOf.get(B.tenantId)]);

    const upd = await t.db.withTenant(B.tenantId, (tx) =>
      sql`update iam.session set second_factor_verified_at = null, second_factor_kind = null
          where id = ${sessionOf.get(A.tenantId)}::uuid`.execute(tx.db),
    );
    expect(Number(upd.numAffectedRows ?? 0)).toBe(0);
    expect((await stampsSeenBy(A.tenantId)).map((r) => r.id)).toEqual([sessionOf.get(A.tenantId)]);
    // mutation: the owner of the row can change it (so the zero above is row security, not a missing grant)
    const own = await t.db.withTenant(A.tenantId, (tx) =>
      sql`update iam.session set second_factor_kind = 'totp' where id = ${sessionOf.get(A.tenantId)}::uuid`.execute(
        tx.db,
      ),
    );
    expect(Number(own.numAffectedRows ?? 0)).toBe(1);
  });

  it('without a tenant context no session, and so no stamp, is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from iam.session`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });
});
