// Proof A1, the tables M11-02 adds (PADR-022, PADR-082 point 2, PADR-097): platform.tenant_plan (a tenant table: one row
// per tenant holding its plan and overrides) and platform.plan (the platform catalogue, no tenant_id). For tenant_plan:
// row level security enabled AND forced with exactly the standard policy, both tenants hold rows, neither sees the
// other's, nothing is visible without a tenant context, the application role can only read it (every write is refused
// with 42501), and a write carrying another tenant's tenant_id is refused by the policy itself (checked through the
// provisioner role, which does hold INSERT). For platform.plan: readable by the application role, never writable by
// it, and it has no tenant_id column. Synthetic data only.
//
// Each assertion breaks if its guard goes: drop FORCE or the policy and the "sees" cases return the other row or the
// no-context count is not 0; grant INSERT/UPDATE/DELETE to crm_app and the 42501 cases accept; relax the policy
// WITH CHECK and the foreign-tenant insert is accepted; add a tenant_id column to platform.plan and the column case fails.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'platform.tenant_plan';
const CATALOGUE = 'platform.plan';

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let A: string;
let B: string;

// SQLSTATE of a refused statement ('ok' when it was accepted)
const sqlstate = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string } };
    return err.code ?? err.cause?.code ?? String(e);
  }
};

// seed as the table owner (outside row security) so the proof does not depend on how provisioning fills the row
async function seed(tenantId: string, plan: string): Promise<void> {
  await root.query(
    `insert into platform.tenant_plan (tenant_id, plan_code, effective_from, updated_at, updated_by)
     values ($1, $2, '2026-12-01', now(), 'a1.proof')
     on conflict (tenant_id) do update set plan_code = excluded.plan_code`,
    [tenantId, plan],
  );
}

const rowsOf = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{
          tenant_id: string;
          plan_code: string;
        }>`select tenant_id, plan_code from platform.tenant_plan`.execute(tx.db)
      ).rows,
  );

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  A = (await makeTenant(t.db, 'A1M11 Plan One', 'AE')).tenantId;
  B = (await makeTenant(t.db, 'A1M11 Plan Two', 'IN')).tenantId;
  await seed(A, 'plan1');
  await seed(B, 'plan2');
}, 180_000);

afterAll(async () => t?.dispose());

describe(`A1 coverage: ${TABLE}`, () => {
  it('row security forced, exactly the standard policy, tenant_id NOT NULL', async () => {
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname from pg_policy p where p.polrelid = c.oid limit 1) as polname,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'platform' and c.relname = 'tenant_plan'`,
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

  it('each tenant sees its own row only, and the other tenant has its own (so it is not seeing nothing)', async () => {
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, plan_code: 'plan1' }]);
    expect(await rowsOf(B)).toEqual([{ tenant_id: B, plan_code: 'plan2' }]);
    // the owner connection sees both rows, so each tenant's single row above is the policy and not an empty table
    const all = await root.query(
      `select count(*)::int as n from platform.tenant_plan where tenant_id in ($1, $2)`,
      [A, B],
    );
    expect(all.rows[0].n).toBe(2);
  });

  it("tenant B's row is invisible to A: select by B's tenant_id returns nothing", async () => {
    const hit = await t.db.withTenant(A, (tx) =>
      sql<{
        n: string;
      }>`select count(*) as n from platform.tenant_plan where tenant_id = ${B}`.execute(tx.db),
    );
    expect(Number(hit.rows[0]?.n)).toBe(0);
    const own = await t.db.withTenant(B, (tx) =>
      sql<{
        n: string;
      }>`select count(*) as n from platform.tenant_plan where tenant_id = ${B}`.execute(tx.db),
    );
    expect(Number(own.rows[0]?.n)).toBe(1);
  });

  it('without a tenant context nothing is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{
        n: string;
      }>`select count(*) as n from platform.tenant_plan`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });

  it('the application role holds SELECT only', async () => {
    const r = await root.query(
      `select has_table_privilege('crm_app', $1, 'SELECT') as sel,
              has_table_privilege('crm_app', $1, 'INSERT') as ins,
              has_table_privilege('crm_app', $1, 'UPDATE') as upd,
              has_table_privilege('crm_app', $1, 'DELETE') as del,
              has_table_privilege('crm_app', $1, 'TRUNCATE') as trunc`,
      [TABLE],
    );
    expect(r.rows[0]).toEqual({
      sel: true,
      ins: false,
      upd: false,
      del: false,
      trunc: false,
    });
  });

  it('the application role cannot insert, update or delete, even on its own tenant row (42501), and nothing changes', async () => {
    expect(
      await sqlstate(() =>
        t.db.withTenant(A, (tx) =>
          sql`insert into platform.tenant_plan (plan_code, effective_from, updated_at, updated_by)
              values ('plan2', '2026-12-22', now(), 'a1.proof')`.execute(tx.db),
        ),
      ),
    ).toBe('42501');
    expect(
      await sqlstate(() =>
        t.db.withTenant(A, (tx) => sql`update platform.tenant_plan set plan_code = 'plan2'`.execute(tx.db)),
      ),
    ).toBe('42501');
    expect(
      await sqlstate(() => t.db.withTenant(A, (tx) => sql`delete from platform.tenant_plan`.execute(tx.db))),
    ).toBe('42501');
    expect(await rowsOf(A)).toEqual([{ tenant_id: A, plan_code: 'plan1' }]);
    expect(await rowsOf(B)).toEqual([{ tenant_id: B, plan_code: 'plan2' }]);
  });

  it("a write carrying another tenant's tenant_id under A's context is refused by the policy", async () => {
    // the provisioner role does hold INSERT, so the refusal here is row level security, not a missing grant
    const priv = await root.query(`select has_table_privilege('crm_provisioner', $1, 'INSERT') as ins`, [
      TABLE,
    ]);
    expect(priv.rows[0].ins).toBe(true);
    const tenantC = (await makeTenant(t.db, 'A1M11 Plan Three', 'AE')).tenantId;
    const insertFor = (ctx: string, target: string) =>
      sqlstate(() =>
        t.db.withProvisioner(ctx, (tx) =>
          sql`insert into platform.tenant_plan (tenant_id, plan_code, effective_from, updated_at, updated_by)
              values (${target}, 'plan1', '2026-12-22', now(), 'a1.proof')
              on conflict do nothing`.execute(tx.db),
        ),
      );
    expect(await insertFor(A, B)).toBe('42501'); // A's context, B's tenant_id
    // mutation: the same statement for the context's own tenant is accepted, so the refusal above is the policy
    expect(await insertFor(tenantC, tenantC)).toBe('ok');
    expect(
      (await root.query(`select plan_code from platform.tenant_plan where tenant_id = $1`, [B])).rows,
    ).toEqual([{ plan_code: 'plan2' }]);
  });
});

describe(`A1 coverage: ${CATALOGUE} (platform catalogue, no tenant_id)`, () => {
  it('has no tenant_id column', async () => {
    const r = await root.query(
      `select count(*)::int as n from information_schema.columns
        where table_schema = 'platform' and table_name = 'plan' and column_name = 'tenant_id'`,
    );
    expect(r.rows[0].n).toBe(0);
    // and the table exists with rows, so the zero above is not an unknown table
    const rows = await root.query(`select count(*)::int as n from platform.plan`);
    expect(rows.rows[0].n).toBeGreaterThanOrEqual(2);
  });

  it('the application role reads it (same rows from either tenant) and may not delete or rename it, nor write it out of shape', async () => {
    const read = (tenantId: string) =>
      t.db.withTenant(tenantId, async (tx) =>
        (
          await sql<{
            code: string;
          }>`select code from platform.plan order by code`.execute(tx.db)
        ).rows.map((r) => r.code),
      );
    const a = await read(A);
    expect(a).toEqual(expect.arrayContaining(['plan1', 'plan2']));
    expect(await read(B)).toEqual(a);

    const priv = await root.query(
      `select has_table_privilege('crm_app', $1, 'INSERT') as ins,
              has_table_privilege('crm_app', $1, 'UPDATE') as upd,
              has_table_privilege('crm_app', $1, 'DELETE') as del,
              has_table_privilege('crm_app', $1, 'TRUNCATE') as trunc`,
      [CATALOGUE],
    );
    expect(priv.rows[0]).toEqual({
      ins: false,
      upd: false,
      del: false,
      trunc: false,
    });

    // M17-08 (PADR-102): the plan editor may insert and update limits and bounds (column grants only, so the table-level
    // privileges above stay false), never a plan out of shape (platform.plan_guard, 23514), never a delete or a rename
    expect(
      await sqlstate(() =>
        t.db.withTenant(A, (tx) =>
          sql`insert into platform.plan (code, limits, bounds) values ('plan9', '{}'::jsonb, '{}'::jsonb)`.execute(
            tx.db,
          ),
        ),
      ),
    ).toBe('23514');
    expect(
      await sqlstate(() =>
        t.db.withTenant(A, (tx) => sql`update platform.plan set limits = '{}'::jsonb`.execute(tx.db)),
      ),
    ).toBe('23514');
    expect(
      await sqlstate(() =>
        t.db.withTenant(A, (tx) =>
          sql`update platform.plan set code = 'plan7' where code = 'plan2'`.execute(tx.db),
        ),
      ),
    ).toBe('42501');
    expect(
      await sqlstate(() => t.db.withTenant(A, (tx) => sql`delete from platform.plan`.execute(tx.db))),
    ).toBe('42501');
    const still = await root.query(
      `select count(*)::int as n from platform.plan where code in ('plan1','plan2')`,
    );
    expect(still.rows[0].n).toBe(2);
  });
});
