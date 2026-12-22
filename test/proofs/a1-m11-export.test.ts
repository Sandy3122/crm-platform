// Proof A1, the table M11-11 adds (PADR-030, 066): platform.tenant_export (one row per requested tenant export).
// Row level security enabled AND forced with exactly the standard policy, tenant_id NOT NULL, both tenants hold rows,
// neither sees the other's, nothing is visible without a tenant context. The application role may SELECT and INSERT, and
// UPDATE only the progress columns (state, finished_at, manifest, error_code): never the owner (requested_by), the request
// time or the tenant, and never DELETE or TRUNCATE. A write carrying another tenant's tenant_id is refused by the policy
// itself (the application role does hold INSERT, so the refusal is row level security, not a missing grant). Synthetic data.
//
// Each assertion breaks if its guard goes: drop FORCE or the policy and the "sees" cases return the other row or the
// no-context count is not 0; widen the UPDATE grant and the column checks fail; relax WITH CHECK and the foreign-tenant
// insert is accepted; drop the state CHECK and the bogus state is accepted.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { addStaffMember } from '../../src/platform/identity/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testKeys } from '../support/identity.ts';

const TABLE = 'platform.tenant_export';

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let A: string;
let B: string;
const memberOf: Record<string, string> = {};

const sqlstate = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string } };
    return err.code ?? err.cause?.code ?? String(e);
  }
};

const countIn = (tenantId: string, where = 'true') =>
  t.db.withTenant(tenantId, async (tx) =>
    Number(
      (
        await sql<{ n: string }>`select count(*) as n from ${sql.raw(TABLE)} where ${sql.raw(where)}`.execute(
          tx.db,
        )
      ).rows[0]?.n,
    ),
  );
const write = (tenantId: string, text: string) =>
  sqlstate(() => t.db.withTenant(tenantId, (tx) => sql.raw(text).execute(tx.db)));

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  const keys = testKeys();
  for (const [label, country] of [
    ['A1M11 Export One', 'AE'],
    ['A1M11 Export Two', 'IN'],
  ] as const) {
    const tenant = await makeTenant(t.db, label, country);
    memberOf[tenant.tenantId] = (
      await addStaffMember(t.db, keys, {
        tenantId: tenant.tenantId,
        email: `${label.replaceAll(' ', '-').toLowerCase()}@example.invalid`,
      })
    ).membershipId;
    if (country === 'AE') A = tenant.tenantId;
    else B = tenant.tenantId;
  }
  // seeded as the table owner (outside row security), so the proof does not depend on how an export is requested
  for (const tenant of [A, B])
    await root.query(
      `insert into ${TABLE} (tenant_id, requested_by, state, requested_at)
       values ($1, $2, 'queued', '2026-12-22T09:00:00Z')`,
      [tenant, memberOf[tenant]],
    );
}, 120_000);

afterAll(async () => t?.dispose());

describe(`A1 coverage: ${TABLE}`, () => {
  it('row security forced, exactly the standard policy, tenant_id NOT NULL', async () => {
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname from pg_policy p where p.polrelid = c.oid limit 1) as polname,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c where c.oid = to_regclass($1)`,
      [TABLE],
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

  it("each tenant sees its own row only; B's row is invisible to A and B still sees its own (not an empty table)", async () => {
    expect(await countIn(A)).toBe(1);
    expect(await countIn(B)).toBe(1);
    expect(await countIn(A, `tenant_id = '${B}'`)).toBe(0);
    expect(await countIn(B, `tenant_id = '${B}'`)).toBe(1);
    const all = await root.query(`select count(*)::int as n from ${TABLE} where tenant_id in ($1, $2)`, [
      A,
      B,
    ]);
    expect(all.rows[0].n).toBe(2);
  });

  it('without a tenant context nothing is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from ${sql.raw(TABLE)}`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });

  it('the application role holds SELECT, INSERT and UPDATE of the progress columns only; no DELETE or TRUNCATE', async () => {
    const table = (
      await root.query(
        `select has_table_privilege('crm_app', $1, 'SELECT') as sel,
              has_table_privilege('crm_app', $1, 'INSERT') as ins,
              has_table_privilege('crm_app', $1, 'DELETE') as del,
              has_table_privilege('crm_app', $1, 'TRUNCATE') as trunc`,
        [TABLE],
      )
    ).rows[0];
    expect(table).toEqual({ sel: true, ins: true, del: false, trunc: false });
    const col = async (name: string) =>
      (await root.query(`select has_column_privilege('crm_app', $1, $2, 'UPDATE') as upd`, [TABLE, name]))
        .rows[0].upd;
    for (const name of ['state', 'finished_at', 'manifest', 'error_code'])
      expect(await col(name), name).toBe(true);
    for (const name of ['tenant_id', 'id', 'requested_by', 'requested_at'])
      expect(await col(name), name).toBe(false);

    // behaviour, not only grants
    expect(await write(A, `update ${TABLE} set state = 'running'`)).toBe('ok');
    expect(await write(A, `update ${TABLE} set requested_by = requested_by`)).toBe('42501');
    expect(await write(A, `update ${TABLE} set requested_at = requested_at`)).toBe('42501');
    expect(await write(A, `update ${TABLE} set tenant_id = '${B}'`)).toBe('42501');
    expect(await write(A, `delete from ${TABLE}`)).toBe('42501');
    expect(await countIn(A, `state = 'running'`)).toBe(1);
    expect(await countIn(B, `state = 'queued'`)).toBe(1); // A's update did not reach B's row
  });

  it('a write carrying another tenant_id is refused by the policy; its own tenant is accepted; a state outside the list is refused', async () => {
    const insert = (ctx: string, target: string, state = 'queued') =>
      write(
        ctx,
        `insert into ${TABLE} (tenant_id, requested_by, state, requested_at)
         values ('${target}', '${memberOf[target]}', '${state}', '2026-12-22T09:00:00Z')`,
      );
    expect(await insert(A, B)).toBe('42501'); // A's context, B's tenant_id
    expect(await insert(A, A)).toBe('ok'); // mutation: its own tenant is accepted
    expect(await insert(A, A, 'exploded')).toBe('23514'); // the state CHECK
    expect(await countIn(A)).toBe(2);
    expect(
      (await root.query(`select count(*)::int as n from ${TABLE} where tenant_id = $1`, [B])).rows[0].n,
    ).toBe(1);
  });
});
