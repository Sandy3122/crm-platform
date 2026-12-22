// Proof A1, the table M11-14 adds (PADR-031): platform.tenant_offboarding_event (the record of each offboarding step).
// Row level security enabled AND forced with exactly the standard policy, tenant_id NOT NULL, both tenants hold rows,
// neither sees the other's, nothing is visible without a tenant context. The application role may only SELECT; the
// provisioning role may only INSERT (it never reads tenant data); nobody may UPDATE or DELETE it, and the deletion role
// (crm_deleter) holds nothing on it, because the record stays after the tenant is deleted. Synthetic data.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'platform.tenant_offboarding_event';

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let A: string;
let B: string;

const countIn = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    Number((await sql<{ n: string }>`select count(*) as n from ${sql.raw(TABLE)}`.execute(tx.db)).rows[0]?.n),
  );

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  A = (await makeTenant(t.db, 'A1M11 Offboard One', 'AE')).tenantId;
  B = (await makeTenant(t.db, 'A1M11 Offboard Two', 'IN')).tenantId;
  for (const tenant of [A, B])
    await root.query(
      `insert into ${TABLE} (tenant_id, at, step, action, operator, ticket) values ($1, now(), 1, 'offboarding.requested', 'ops', 'T-1')`,
      [tenant],
    );
}, 120_000);

afterAll(async () => t?.dispose());

describe(`A1 coverage: ${TABLE}`, () => {
  it('row security forced, exactly the standard policy, tenant_id NOT NULL', async () => {
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c where c.oid = to_regclass($1)`,
      [TABLE],
    );
    expect(r.rows[0]).toMatchObject({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: 1,
      expr: '(tenant_id = platform.current_tenant_id())',
      notnull: true,
    });
  });

  it('each tenant sees its own row only; no context sees nothing', async () => {
    expect(await countIn(A)).toBe(1);
    expect(await countIn(B)).toBe(1);
    const app = await t.raw('crm_app');
    expect(Number((await app.query(`select count(*) as n from ${TABLE}`)).rows[0].n)).toBe(0);
  });

  it('grants: crm_app SELECT only, crm_provisioner INSERT only, crm_deleter nothing', async () => {
    const r = await root.query(
      `select r.rolname, p.privilege_type
         from (values ('crm_app'), ('crm_provisioner'), ('crm_deleter'), ('crm_dispatcher')) r(rolname),
              lateral (select unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) as privilege_type) p
        where has_table_privilege(r.rolname, $1, p.privilege_type)
        order by 1, 2`,
      [TABLE],
    );
    expect(r.rows).toEqual([
      { rolname: 'crm_app', privilege_type: 'SELECT' },
      { rolname: 'crm_provisioner', privilege_type: 'INSERT' },
    ]);
  });

  it("the provisioning role's insert for another tenant is refused by the policy", async () => {
    const prov = await t.raw('crm_provisioner');
    await prov.query('begin');
    await prov.query(`select set_config('app.tenant_id', $1, true)`, [A]);
    const err = await prov
      .query(
        `insert into ${TABLE} (tenant_id, at, step, action) values ($1, now(), 1, 'offboarding.requested')`,
        [B],
      )
      .then(
        () => 'ok',
        (e: { code?: string }) => e.code,
      );
    await prov.query('rollback');
    expect(err).toBe('42501');
  });
});
