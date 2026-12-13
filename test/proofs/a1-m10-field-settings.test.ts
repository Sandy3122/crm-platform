// Proof A1, the tenant table M10-06 adds (PADR-093): platform.field_settings, the tenant's default classification for a
// new free-text custom field. Row level security is enabled AND forced with exactly the standard policy, `tenant_id` is
// NOT NULL, both tenants hold rows, neither sees, adds to or changes the other's, nothing is visible without a tenant
// context, and the application holds select, insert and update only (no DELETE or TRUNCATE). The column rules and the
// provisioning default are in test/field-settings-migration.test.ts; the routes in test/field-settings-api.test.ts.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'platform.field_settings';

let t: TestDb;
let A: string;
let B: string;

const rowsOf = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ tenant_id: string; free_text_default: string }>`
          select tenant_id, free_text_default from platform.field_settings`.execute(tx.db)
      ).rows,
  );

beforeAll(async () => {
  t = await createTestDb();
  A = (await makeTenant(t.db, 'A1M10 Settings One', 'AE')).tenantId;
  B = (await makeTenant(t.db, 'A1M10 Settings Two', 'IN')).tenantId;
  // distinct values, so a leak between the tenants would show
  await t.db.withTenant(A, (tx) =>
    sql`update platform.field_settings set free_text_default = 'health'`.execute(tx.db),
  );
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
        where n.nspname = 'platform' and c.relname = 'field_settings'`,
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

  it('the application may select, insert and update only: no DELETE or TRUNCATE', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select has_table_privilege('crm_app', $1, 'SELECT') as sel,
              has_table_privilege('crm_app', $1, 'INSERT') as ins,
              has_table_privilege('crm_app', $1, 'UPDATE') as upd,
              has_table_privilege('crm_app', $1, 'DELETE') as del,
              has_table_privilege('crm_app', $1, 'TRUNCATE') as trunc`,
      [TABLE],
    );
    expect(r.rows[0]).toEqual({ sel: true, ins: true, upd: true, del: false, trunc: false });
  });

  it('each tenant sees its own row only', async () => {
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, free_text_default: 'health' }]);
    expect(await rowsOf(B)).toEqual([{ tenant_id: B, free_text_default: 'normal' }]);
  });

  it("tenant B cannot add a row for A, nor change or remove A's row", async () => {
    await expect(
      t.db.withTenant(B, (tx) =>
        sql`insert into platform.field_settings (tenant_id, free_text_default) values (${A}, 'normal')`.execute(
          tx.db,
        ),
      ),
    ).rejects.toThrow(/row-level security|duplicate key/);
    const upd = await t.db.withTenant(B, (tx) =>
      sql`update platform.field_settings set free_text_default = 'normal' where tenant_id = ${A}`.execute(
        tx.db,
      ),
    );
    expect(Number(upd.numAffectedRows ?? 0)).toBe(0);
    await expect(
      t.db.withTenant(B, (tx) =>
        sql`delete from platform.field_settings where tenant_id = ${A}`.execute(tx.db),
      ),
    ).rejects.toThrow(/permission denied/);
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, free_text_default: 'health' }]);
  });

  it('without a tenant context nothing is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from platform.field_settings`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });
});
