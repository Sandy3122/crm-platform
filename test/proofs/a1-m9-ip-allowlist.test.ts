// Proof A1, the tenant table M9-07 adds (claude/14 §2(a); PADR-003, 019, 017): platform.tenant_ip_allowlist. Row
// level security is enabled AND forced with exactly the standard policy, `tenant_id` is NOT NULL, both tenants hold
// rows, neither sees, adds to, changes or removes the other's, nothing is visible without a tenant context, and the
// application holds select and insert only (no UPDATE, DELETE or TRUNCATE). Synthetic data only: documentation
// address ranges (RFC 5737, RFC 3849) and invented labels.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'platform.tenant_ip_allowlist';

let t: TestDb;
let A: string;
let B: string;

async function seed(name: string, block: string, country: 'AE' | 'IN'): Promise<string> {
  const { tenantId } = await makeTenant(t.db, name, country);
  await t.db.withTenant(tenantId, (tx) =>
    sql`insert into platform.tenant_ip_allowlist (cidr, label, created_at)
        values (${block}, 'Head office', now())`.execute(tx.db),
  );
  return tenantId;
}

const rowsOf = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ tenant_id: string; cidr: string }>`
          select tenant_id, cidr::text as cidr from platform.tenant_ip_allowlist`.execute(tx.db)
      ).rows,
  );

beforeAll(async () => {
  t = await createTestDb();
  A = await seed('A1M9 Allowlist One', '192.0.2.0/24', 'AE');
  B = await seed('A1M9 Allowlist Two', '2001:db8::/32', 'IN');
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
        where n.nspname = 'platform' and c.relname = 'tenant_ip_allowlist'`,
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
    const a = await rowsOf(A);
    const b = await rowsOf(B);
    expect(a).toEqual([{ tenant_id: A, cidr: '192.0.2.0/24' }]);
    expect(b).toEqual([{ tenant_id: B, cidr: '2001:db8::/32' }]);
  });

  it("tenant B cannot add a row to A's list, nor change or remove A's rows", async () => {
    await expect(
      t.db.withTenant(B, (tx) =>
        sql`insert into platform.tenant_ip_allowlist (tenant_id, cidr, created_at)
            values (${A}, '198.51.100.0/24', now())`.execute(tx.db),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      t.db.withTenant(B, (tx) =>
        sql`update platform.tenant_ip_allowlist set label = 'Taken' where tenant_id = ${A}`.execute(tx.db),
      ),
    ).rejects.toThrow(/permission denied/);
    // DELETE is granted (M9-09), so the guard is row-level security: B's delete matches no row of A's.
    const del = await t.db.withTenant(B, (tx) =>
      sql`delete from platform.tenant_ip_allowlist where tenant_id = ${A}`.execute(tx.db),
    );
    expect(Number(del.numAffectedRows ?? 0)).toBe(0);
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, cidr: '192.0.2.0/24' }]);
  });

  it('without a tenant context nothing is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from platform.tenant_ip_allowlist`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });
});
