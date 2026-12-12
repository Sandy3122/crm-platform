// Proof A1, the tenant table M10-03 adds (PADR-023): platform.tenant_operator_access_location, the tenant's optional
// allow-list of self-declared operator access location labels. Row level security is enabled AND forced with exactly the
// standard policy, `tenant_id` is NOT NULL, both tenants hold rows, neither sees, adds to, changes or removes the other's,
// nothing is visible without a tenant context, and the application holds select, insert and delete only (no UPDATE or
// TRUNCATE). Synthetic data only: invented labels.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'platform.tenant_operator_access_location';

let t: TestDb;
let A: string;
let B: string;

async function seed(name: string, label: string, country: 'AE' | 'IN'): Promise<string> {
  const { tenantId } = await makeTenant(t.db, name, country);
  await t.db.withTenant(tenantId, (tx) =>
    sql`insert into platform.tenant_operator_access_location (label, created_at)
        values (${label}, now())`.execute(tx.db),
  );
  return tenantId;
}

const rowsOf = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ tenant_id: string; label: string }>`
          select tenant_id, label from platform.tenant_operator_access_location`.execute(tx.db)
      ).rows,
  );

beforeAll(async () => {
  t = await createTestDb();
  A = await seed('A1M10 Location One', 'ae', 'AE');
  B = await seed('A1M10 Location Two', 'remote_apac', 'IN');
}, 180_000);

afterAll(async () => t?.dispose());

describe(`A1 coverage: ${TABLE}`, () => {
  it('row security forced, exactly the standard policy, tenant_id NOT NULL', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname from pg_policy p where p.polrelid = c.oid limit 1) as polname,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'platform' and c.relname = 'tenant_operator_access_location'`,
    );
    expect(r.rows[0]).toMatchObject({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: 1,
      polname: 'tenant_isolation',
      expr: '(tenant_id = platform.current_tenant_id())',
      notnull: true,
    });
  });

  it('the application may select, insert and delete only: no UPDATE or TRUNCATE', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select has_table_privilege('crm_app', $1, 'SELECT') as sel,
              has_table_privilege('crm_app', $1, 'INSERT') as ins,
              has_table_privilege('crm_app', $1, 'UPDATE') as upd,
              has_table_privilege('crm_app', $1, 'DELETE') as del,
              has_table_privilege('crm_app', $1, 'TRUNCATE') as trunc`,
      [TABLE],
    );
    expect(r.rows[0]).toEqual({ sel: true, ins: true, upd: false, del: true, trunc: false });
  });

  it('each tenant sees its own rows only', async () => {
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, label: 'ae' }]);
    expect(await rowsOf(B)).toEqual([{ tenant_id: B, label: 'remote_apac' }]);
  });

  it("tenant B cannot add a row to A's list, nor change or remove A's rows", async () => {
    await expect(
      t.db.withTenant(B, (tx) =>
        sql`insert into platform.tenant_operator_access_location (tenant_id, label, created_at)
            values (${A}, 'in', now())`.execute(tx.db),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      t.db.withTenant(B, (tx) =>
        sql`update platform.tenant_operator_access_location set label = 'taken' where tenant_id = ${A}`.execute(
          tx.db,
        ),
      ),
    ).rejects.toThrow(/permission denied/);
    // DELETE is granted, so the guard is row-level security: B's delete matches no row of A's.
    const del = await t.db.withTenant(B, (tx) =>
      sql`delete from platform.tenant_operator_access_location where tenant_id = ${A}`.execute(tx.db),
    );
    expect(Number(del.numAffectedRows ?? 0)).toBe(0);
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, label: 'ae' }]);
  });

  it('without a tenant context nothing is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from platform.tenant_operator_access_location`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });
});
