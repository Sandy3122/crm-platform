// M10-05 (PADR-092 Decision 9): the expand-only migration on iam.service_client. Written from the approved plan
// (.orchestration/M10-05/03-plan.md, "Migration") BEFORE the migration exists. No new table, so no new row level security
// policy: the table keeps exactly the standard one, and the new columns are tenant-scoped with it. Real PostgreSQL 18.
// The constraints are tested with the owner role (which bypasses row level security but never CHECK or foreign keys) and the
// tenant isolation with the application role through withTenant. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { type Json, registerClient, registerLegacyClient, type Tenant } from './support/service-client.ts';
import { makeKey, newClientId } from './support/service-client-keys.ts';

let t: TestDb;
let A: Tenant;
let B: Tenant;
let root: Awaited<ReturnType<TestDb['raw']>>;

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Migration A', 'AE');
  B = await makeTenant(t.db, 'Migration B', 'IN');
  root = await t.raw('postgres');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

/** the SQLSTATE of a failed statement ('ok' when it did not fail) */
const outcome = async (sql: string, params: unknown[] = []): Promise<string> => {
  try {
    await root.query(sql, params);
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const insert = (cols: Record<string, unknown>, tenant: Tenant = A) => {
  const all = { id: uuidv7(), tenant_id: tenant.tenantId, client_id: newClientId(tenant.tenantId), ...cols };
  const names = Object.keys(all);
  return outcome(
    `insert into iam.service_client (${names.join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(all).map((v) =>
      v !== null && typeof v === 'object' && !((v as object) instanceof Date) ? JSON.stringify(v) : v,
    ),
  );
};
const CHECK = '23514';
const FK = '23503';
const later = new Date('2026-12-15T08:00:00Z');

describe('the new columns (PADR-092 Decision 9)', () => {
  it('exist with the planned types, nullable for old rows; auth_method and row_version have defaults', async () => {
    const r = await root.query(
      `select column_name, data_type, is_nullable, column_default from information_schema.columns
        where table_schema = 'iam' and table_name = 'service_client'`,
    );
    const col = Object.fromEntries(r.rows.map((c) => [c.column_name as string, c as Json]));
    const types: Record<string, string> = {
      name: 'text',
      purpose: 'text',
      owner_membership_id: 'uuid',
      auth_method: 'text',
      public_jwk: 'jsonb',
      public_key_thumbprint: 'text',
      previous_public_jwk: 'jsonb',
      previous_key_thumbprint: 'text',
      previous_key_expires_at: 'timestamp with time zone',
      key_rotated_at: 'timestamp with time zone',
      row_version: 'integer',
    };
    for (const [name, type] of Object.entries(types)) expect(col[name]?.data_type, name).toBe(type);
    for (const name of Object.keys(types).filter((n) => n !== 'auth_method' && n !== 'row_version'))
      expect(col[name]?.is_nullable, name).toBe('YES'); // expand only: a later contract step adds NOT NULL
    expect(col.auth_method?.column_default).toContain('private_key_jwt');
    expect(col.row_version?.column_default).toBe('0');
  });

  it('a row from before this task still inserts (expand only) and gets the defaults', async () => {
    const legacy = await registerLegacyClient(t.db, A);
    const row = (await root.query(`select * from iam.service_client where id = $1`, [legacy.id]))
      .rows[0] as Json;
    expect(row.row_version).toBe(0);
    expect(row.auth_method).toBe('private_key_jwt');
    expect([
      row.name,
      row.purpose,
      row.owner_membership_id,
      row.public_jwk,
      row.public_key_thumbprint,
    ]).toEqual([null, null, null, null, null]);
  });
});

describe('the constraints fail on purpose', () => {
  const key = makeKey('ES256');
  it('name is 1 to 100 characters and purpose 1 to 500', async () => {
    expect(await insert({ name: '' })).toBe(CHECK);
    expect(await insert({ name: 'x'.repeat(101) })).toBe(CHECK);
    expect(await insert({ purpose: '' })).toBe(CHECK);
    expect(await insert({ purpose: 'x'.repeat(501) })).toBe(CHECK);
    expect(await insert({ name: 'x'.repeat(100), purpose: 'x'.repeat(500) })).toBe('ok'); // the limits themselves
    expect(await insert({ name: 'x', purpose: 'x' })).toBe('ok');
  });

  it('auth_method can only be private_key_jwt at launch', async () => {
    expect(await insert({ auth_method: 'client_secret_basic' })).toBe(CHECK);
    expect(await insert({ auth_method: 'private_key_jwt' })).toBe('ok');
  });

  it('the previous key is all there or all absent (PADR-092 point 9): every partial combination is refused', async () => {
    const parts = {
      previous_public_jwk: key.publicJwk,
      previous_key_thumbprint: key.thumbprint,
      previous_key_expires_at: later,
    };
    const names = Object.keys(parts) as (keyof typeof parts)[];
    // every non-empty, non-full subset
    for (let mask = 1; mask < 7; mask++) {
      const subset = Object.fromEntries(names.filter((_, i) => mask & (1 << i)).map((n) => [n, parts[n]]));
      expect(await insert(subset), Object.keys(subset).join('+')).toBe(CHECK);
    }
    expect(await insert(parts)).toBe('ok');
    expect(await insert({})).toBe('ok');
    // and an update that clears only one of three is refused too
    const c = await registerClient(t.db, A);
    expect(
      await outcome(
        `update iam.service_client set previous_public_jwk = $2, previous_key_thumbprint = $3, previous_key_expires_at = $4 where id = $1`,
        [c.id, JSON.stringify(key.publicJwk), key.thumbprint, later],
      ),
    ).toBe('ok');
    expect(
      await outcome(`update iam.service_client set previous_key_expires_at = null where id = $1`, [c.id]),
    ).toBe(CHECK);
  });

  it("the owner is a Membership of the SAME tenant: another tenant's Membership is refused by the composite foreign key", async () => {
    expect(await insert({ owner_membership_id: B.adminMembershipId }, A)).toBe(FK);
    expect(await insert({ owner_membership_id: uuidv7() }, A)).toBe(FK);
    expect(await insert({ owner_membership_id: A.adminMembershipId }, A)).toBe('ok');
    expect(await insert({ owner_membership_id: B.adminMembershipId }, B)).toBe('ok'); // each tenant's own works
  });
});

describe('isolation: the table keeps exactly the standard policy, and the new columns are tenant-scoped with it', () => {
  it('row level security stays enabled and forced, with the one standard policy (no new policy)', async () => {
    const rls = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'iam' and c.relname = 'service_client'`,
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const policies = await root.query(
      `select policyname, qual from pg_policies where schemaname = 'iam' and tablename = 'service_client'`,
    );
    expect(policies.rows).toHaveLength(1);
    expect(policies.rows[0].qual).toContain('current_tenant_id');
  });

  it("tenant B cannot read or change tenant A's client, key columns included, and still sees its own", async () => {
    const a = await registerClient(t.db, A);
    const b = await registerClient(t.db, B);
    const seenByB = await t.db.withTenant(B.tenantId, async ({ db }) => {
      const hidden = await db
        .selectFrom('iam.service_client')
        .select(['id', 'public_jwk', 'public_key_thumbprint'])
        .where('id', '=', a.id)
        .execute();
      const changed = await db
        .updateTable('iam.service_client')
        .set({ public_key_thumbprint: 'tampered', status: 'disabled', disabled_at: later })
        .where('id', '=', a.id)
        .executeTakeFirst();
      const own = await db
        .selectFrom('iam.service_client')
        .select(['id', 'public_key_thumbprint'])
        .where('id', '=', b.id)
        .execute();
      return { hidden, changed: changed.numUpdatedRows, own };
    });
    expect(seenByB.hidden).toEqual([]);
    expect(seenByB.changed).toBe(0n);
    expect(seenByB.own).toEqual([{ id: b.id, public_key_thumbprint: b.key.thumbprint }]); // not a pass by seeing nothing
    const row = (
      await root.query(`select status, public_key_thumbprint from iam.service_client where id = $1`, [a.id])
    ).rows[0];
    expect(row).toEqual({ status: 'active', public_key_thumbprint: a.key.thumbprint });
  });

  it('the application role still cannot delete a service client (disable is the only way out)', async () => {
    const r = await root.query(
      `select has_table_privilege('crm_app', 'iam.service_client', 'DELETE') as can`,
    );
    expect(r.rows[0].can).toBe(false);
  });
});
