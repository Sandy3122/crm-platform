// Proof A1, the tenant table M10-04b adds (PADR-071 D5-D6, PADR-091): platform.tenant_sign_in_policy, one row per tenant
// holding the methods a tenant-admin identity must have verified at sign-in. Row level security is enabled AND forced with
// exactly the standard policy, `tenant_id` is NOT NULL, both tenants hold rows, neither sees, adds to or changes the
// other's, nothing is visible without a tenant context, and the application holds select, insert and update only (no
// DELETE, so a tenant always has a way back to a value, and no TRUNCATE). Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'platform.tenant_sign_in_policy';

let t: TestDb;
let A: string;
let B: string;

async function seed(name: string, methods: string[], country: 'AE' | 'IN'): Promise<string> {
  const { tenantId } = await makeTenant(t.db, name, country);
  await t.db.withTenant(tenantId, (tx) =>
    sql`insert into platform.tenant_sign_in_policy (required_methods, updated_at)
        values (${methods}::text[], now())`.execute(tx.db),
  );
  return tenantId;
}

const rowsOf = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ tenant_id: string; required_methods: string[] }>`
          select tenant_id, required_methods from platform.tenant_sign_in_policy`.execute(tx.db)
      ).rows,
  );

beforeAll(async () => {
  t = await createTestDb();
  A = await seed('A1M10 Policy One', ['totp'], 'AE');
  B = await seed('A1M10 Policy Two', ['email_otp'], 'IN');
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
        where n.nspname = 'platform' and c.relname = 'tenant_sign_in_policy'`,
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
    // and the refusal is real, not only a catalogue answer
    await expect(
      t.db.withTenant(A, (tx) => sql`delete from platform.tenant_sign_in_policy`.execute(tx.db)),
    ).rejects.toThrow(/permission denied/);
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, required_methods: ['totp'] }]);
  });

  it('each tenant sees its own row only', async () => {
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, required_methods: ['totp'] }]);
    expect(await rowsOf(B)).toEqual([{ tenant_id: B, required_methods: ['email_otp'] }]);
  });

  it("tenant B cannot add a row for A, nor change A's row (its update matches no row)", async () => {
    await expect(
      t.db.withTenant(B, (tx) =>
        sql`insert into platform.tenant_sign_in_policy (tenant_id, required_methods, updated_at)
            values (${A}, array['passkey']::text[], now())`.execute(tx.db),
      ),
    ).rejects.toThrow(/row-level security|violates/);
    // UPDATE is granted, so the guard is row level security: B's update matches no row of A's
    const upd = await t.db.withTenant(B, (tx) =>
      sql`update platform.tenant_sign_in_policy set required_methods = array['email_otp']::text[]
           where tenant_id = ${A}`.execute(tx.db),
    );
    expect(Number(upd.numAffectedRows ?? 0)).toBe(0);
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, required_methods: ['totp'] }]);
    // mutation: the same statement from A's own context does change A's row, so the zero above is the isolation
    const own = await t.db.withTenant(A, (tx) =>
      sql`update platform.tenant_sign_in_policy set required_methods = array['totp']::text[]
           where tenant_id = ${A}`.execute(tx.db),
    );
    expect(Number(own.numAffectedRows ?? 0)).toBe(1);
  });

  it('the table itself refuses a list mixing email_otp with a stronger method, an unknown value and an empty list', async () => {
    for (const bad of [['email_otp', 'totp'], ['sms'], []]) {
      await expect(
        t.db.withTenant(B, (tx) =>
          sql`update platform.tenant_sign_in_policy set required_methods = ${bad}::text[]`.execute(tx.db),
        ),
        JSON.stringify(bad),
      ).rejects.toThrow(/tenant_sign_in_policy_required_methods_check|violates check/);
    }
    expect(await rowsOf(B)).toEqual([{ tenant_id: B, required_methods: ['email_otp'] }]);
  });

  it('without a tenant context nothing is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from platform.tenant_sign_in_policy`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });
});
