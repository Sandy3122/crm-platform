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
    ])
      expect(cols.has(name), name).toBe(true);
    expect(cols.get('secret_ciphertext')).toMatchObject({ data_type: 'bytea', is_nullable: 'NO' });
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

  it('only the kind totp and the states pending, active, revoked are accepted; a credential needs a real identity (mutation: the good one is accepted)', async () => {
    await expect(insertCredential()).resolves.toBeDefined(); // control
    await expect(insertCredential({ kind: 'passkey' })).rejects.toThrow(/check constraint|violates/);
    await expect(insertCredential({ kind: 'sms' })).rejects.toThrow(/check constraint|violates/);
    await expect(insertCredential({ status: 'bogus' })).rejects.toThrow(/check constraint|violates/);
    for (const status of ['active', 'revoked'])
      await expect(insertCredential({ status })).resolves.toBeDefined();
    await expect(insertCredential({ identity_id: randomUUID() })).rejects.toThrow(/foreign key|violates/);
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
