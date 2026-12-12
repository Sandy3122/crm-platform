// Proof A1, the tenant table M10-02 adds (PADR-023): iam.operator_access_request. Row level security is enabled
// AND forced with exactly the standard policy, `tenant_id` is NOT NULL, both tenants hold rows, neither sees, adds
// to, changes or removes the other's, nothing is visible without a tenant context, and the application holds
// select, insert and a limited update only (no DELETE or TRUNCATE). Synthetic data only.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'iam.operator_access_request';

let t: TestDb;
let A: string;
let B: string;
const operatorOf = new Map<string, string>();

async function seed(name: string, country: 'AE' | 'IN'): Promise<string> {
  const { tenantId } = await makeTenant(t.db, name, country);
  const operatorId = randomUUID();
  operatorOf.set(tenantId, operatorId);
  await t.db.withPlatform((tx) =>
    sql`insert into iam.identity (id, issuer, subject) values (${operatorId}::uuid, 'https://ops.example.invalid/realms/support', ${operatorId})
    on conflict do nothing`.execute(tx.db),
  );
  await t.db.withTenant(tenantId, (tx) =>
    sql`insert into iam.operator_access_request (requested_by, reason_code, ticket_code)
        values (${operatorId}::uuid, 'billing_help', 'OPS-1')`.execute(tx.db),
  );
  return tenantId;
}

const rowsOf = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ tenant_id: string; ticket_code: string }>`
          select tenant_id, ticket_code from iam.operator_access_request`.execute(tx.db)
      ).rows,
  );

beforeAll(async () => {
  t = await createTestDb();
  A = await seed('A1M10 Operator One', 'AE');
  B = await seed('A1M10 Operator Two', 'IN');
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
        where n.nspname = 'iam' and c.relname = 'operator_access_request'`,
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

  it('the application may select, insert and a limited update only: no DELETE or TRUNCATE', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select has_table_privilege('crm_app', $1, 'SELECT') as sel,
              has_table_privilege('crm_app', $1, 'INSERT') as ins,
              has_table_privilege('crm_app', $1, 'UPDATE') as upd,
              has_table_privilege('crm_app', $1, 'DELETE') as del,
              has_table_privilege('crm_app', $1, 'TRUNCATE') as trunc,
              has_column_privilege('crm_app', $1, 'reason_code', 'UPDATE') as upd_reason,
              has_column_privilege('crm_app', $1, 'status', 'UPDATE') as upd_status`,
      [TABLE],
    );
    expect(r.rows[0]).toEqual({
      sel: true,
      ins: true,
      upd: false, // table-level UPDATE is not granted; only specific columns are (see upd_status below)
      del: false,
      trunc: false,
      upd_reason: false,
      upd_status: true,
    });
  });

  it('each tenant sees its own request only', async () => {
    const a = await rowsOf(A);
    const b = await rowsOf(B);
    expect(a).toEqual([{ tenant_id: A, ticket_code: 'OPS-1' }]);
    expect(b).toEqual([{ tenant_id: B, ticket_code: 'OPS-1' }]);
  });

  it("tenant B cannot add a row to A's requests, nor change or remove A's", async () => {
    await expect(
      t.db.withTenant(B, (tx) =>
        sql`insert into iam.operator_access_request (tenant_id, requested_by, reason_code, ticket_code)
            values (${A}, ${operatorOf.get(A)}::uuid, 'billing_help', 'OPS-2')`.execute(tx.db),
      ),
    ).rejects.toThrow(/row-level security/);
    // status is a column B is granted UPDATE on, so this is an RLS check, not a grant check: it must match
    // zero rows (B's own policy predicate, combined with an explicit tenant_id = A, matches nothing) rather
    // than throw.
    const upd = await t.db.withTenant(B, (tx) =>
      sql`update iam.operator_access_request set status = 'denied' where tenant_id = ${A}`.execute(tx.db),
    );
    expect(Number(upd.numAffectedRows ?? 0)).toBe(0);
    await expect(
      t.db.withTenant(B, (tx) =>
        sql`delete from iam.operator_access_request where tenant_id = ${A}`.execute(tx.db),
      ),
    ).rejects.toThrow(/permission denied/);
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, ticket_code: 'OPS-1' }]);
  });

  it('without a tenant context nothing is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from iam.operator_access_request`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });
});
