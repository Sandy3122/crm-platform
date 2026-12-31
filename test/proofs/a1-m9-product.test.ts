// M9-10 product entity (deal.product; PADR-017, 003, 019, 020), written from the task criteria before the migration:
//   - RLS is forced with exactly the standard tenant policy and tenant_id is NOT NULL;
//   - tenant B sees none of A's products (by id, by list, by count) and sees its own, so the test cannot pass by seeing
//     nothing; a write naming another tenant is refused by the policy next to the same statement accepted in its tenant;
//   - a duplicate SKU inside one tenant is refused (unique violation); the same SKU in two tenants is fine; products
//     without a SKU never collide with each other; a blank SKU is refused (negative case for the new SKU rule);
//   - price and currency follow the money rules of deal.deal (minor units, non-negative, three capital letters).
// No routes exist yet (M9-11 adds them), so everything goes through the one tenant-transaction helper with plain SQL.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;

const TABLE = 'deal.product';

interface NewProduct {
  name?: string;
  sku?: string | null;
  priceMinor?: number;
  currency?: string;
  tenantId?: string;
}

/** insert one product as the given tenant's session; `tenantId` overrides the column to try a foreign write */
const insertProduct = (tenant: T, p: NewProduct = {}) => {
  const id = uuidv7();
  return t.db.withTenant(tenant.tenantId, async (tx) => {
    const r = await sql<{ id: string }>`
      insert into deal.product (tenant_id, id, name, sku, price_minor, currency)
      values (${p.tenantId ?? tenant.tenantId}::uuid, ${id}::uuid, ${p.name ?? 'Whitening kit'},
              ${p.sku === undefined ? null : p.sku}, ${p.priceMinor ?? 25_000}, ${p.currency ?? 'AED'})
      returning id`.execute(tx.db);
    return (r.rows[0] as { id: string }).id;
  });
};
const q = <R = Record<string, unknown>>(tenant: T, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tenant.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
/** the PostgreSQL error code of a failed statement, 'ok' when it succeeded */
const pgCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const RLS_VIOLATION = '42501';
const INSUFFICIENT_PRIVILEGE = '42501';

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Product Iso A', 'AE');
  B = await makeTenant(t.db, 'Product Iso B', 'IN');
});
afterAll(async () => {
  await t?.dispose();
});

describe('isolation', () => {
  it('deal.product forces row-level security with exactly the standard tenant policy', async () => {
    const c = await t.raw('postgres');
    const rel = await c.query<{ rls: boolean; force: boolean }>(
      `select relrowsecurity as rls, relforcerowsecurity as force from pg_class where oid = $1::regclass`,
      [TABLE],
    );
    expect(rel.rows).toEqual([{ rls: true, force: true }]);
    const pol = await c.query<{ qual: string }>(
      `select pg_get_expr(p.polqual, p.polrelid) as qual from pg_policy p where p.polrelid = $1::regclass`,
      [TABLE],
    );
    expect(pol.rows).toHaveLength(1);
    expect(pol.rows[0]?.qual).toMatch(/tenant_id = platform\.current_tenant_id\(\)/);
    const col = await c.query<{ nullable: string }>(
      `select is_nullable as nullable from information_schema.columns
        where table_schema = 'deal' and table_name = 'product' and column_name = 'tenant_id'`,
    );
    expect(col.rows).toEqual([{ nullable: 'NO' }]);
  });

  it('tenant B sees none of A’s products by id, list or count, and sees its own', async () => {
    const aId = await insertProduct(A, { name: 'Iso Crown A', sku: 'ISO-CROWN' });
    const bId = await insertProduct(B, { name: 'Iso Crown B', sku: 'ISO-CROWN-B', currency: 'INR' });

    expect(await q(B, sql`select id from deal.product where id = ${aId}::uuid`)).toEqual([]);
    expect(await q(B, sql`select id from deal.product where id = ${bId}::uuid`)).toEqual([{ id: bId }]);

    const listB = (await q<{ id: string }>(B, sql`select id from deal.product`)).map((r) => r.id);
    expect(listB).toContain(bId);
    expect(listB).not.toContain(aId);

    const own = await q<{ n: number }>(B, sql`select count(*)::int as n from deal.product`);
    const foreign = await q<{ n: number }>(
      B,
      sql`select count(*)::int as n from deal.product where tenant_id <> ${B.tenantId}::uuid`,
    );
    expect(own[0]?.n).toBeGreaterThan(0);
    expect(foreign[0]?.n).toBe(0);
    // A still has its own row: the policy hides rows, it does not move them
    expect(await q(A, sql`select id from deal.product where id = ${aId}::uuid`)).toEqual([{ id: aId }]);
  });

  it('a product written with another tenant’s id is refused by the policy; the same statement is accepted in its own tenant', async () => {
    expect(await pgCode(insertProduct(B, { name: 'Foreign write', tenantId: A.tenantId }))).toBe(
      RLS_VIOLATION,
    );
    expect(await pgCode(insertProduct(B, { name: 'Own write' }))).toBe('ok');
  });

  it('tenant B naming A’s tenant id and one of A’s existing SKUs gets the policy refusal, never a duplicate-key answer', async () => {
    // a duplicate-key (23505) answer here would tell B that A already holds this SKU; the policy must refuse first
    expect(await pgCode(insertProduct(A, { name: 'Probe target', sku: 'PROBE-1' }))).toBe('ok');
    const code = await pgCode(insertProduct(B, { name: 'Probe', sku: 'PROBE-1', tenantId: A.tenantId }));
    expect(code).toBe(RLS_VIOLATION);
    expect(code).not.toBe(UNIQUE_VIOLATION);
    // the same SKU in B's own tenant is a different row and is accepted
    expect(await pgCode(insertProduct(B, { name: 'Own probe', sku: 'PROBE-1' }))).toBe('ok');
  });

  it('without a tenant context nothing is visible, and the application holds select, insert and delete, and no table-wide update', async () => {
    // both tenants hold rows, so zero rows without a context is not "empty table"
    expect(
      (await q<{ n: number }>(A, sql`select count(*)::int as n from deal.product`))[0]?.n,
    ).toBeGreaterThan(0);
    expect(
      (await q<{ n: number }>(B, sql`select count(*)::int as n from deal.product`))[0]?.n,
    ).toBeGreaterThan(0);
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from deal.product`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);

    // deliberately strict: a later task that grants UPDATE (M9-11) or DELETE (PADR-107, through the deletion helper) has
    // to change this line on purpose; a table-wide UPDATE and TRUNCATE stay refused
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
});

describe('M9-11 update grants (the application may change a product and a Deal’s product, and nothing more)', () => {
  it('update is granted per column: name, price, currency and active yes; sku, id and tenant_id no; delete only as PADR-107 grants it; deal.deal gets product_id and product_name', async () => {
    const root = await t.raw('postgres');
    const allowed = async (table: string, column: string) =>
      (await root.query(`select has_column_privilege('crm_app', $1, $2, 'UPDATE') as ok`, [table, column]))
        .rows[0]?.ok;
    for (const column of ['name', 'price_minor', 'currency', 'active'])
      expect(await allowed(TABLE, column), column).toBe(true);
    for (const column of ['sku', 'id', 'tenant_id']) expect(await allowed(TABLE, column), column).toBe(false);
    expect(await allowed('deal.deal', 'product_id')).toBe(true);
    // PADR-107: the history name a deleted product leaves on a won Deal is a granted column; its Lead link is not
    expect(await allowed('deal.deal', 'product_name')).toBe(true);
    expect(await allowed('deal.deal', 'inquiry_id')).toBe(false);
    const del = await root.query(`select has_table_privilege('crm_app', $1, 'DELETE') as ok`, [TABLE]);
    expect(del.rows[0]?.ok).toBe(true);
    const tr = await root.query(`select has_table_privilege('crm_app', $1, 'TRUNCATE') as ok`, [TABLE]);
    expect(tr.rows[0]?.ok).toBe(false);
    // the same thing as the application sees it: a rename works, a SKU change is refused for lack of privilege
    const id = await insertProduct(A, { name: 'Grant probe', sku: 'GRANT-1' });
    expect(
      await pgCode(q(A, sql`update deal.product set name = 'Renamed', active = false where id = ${id}`)),
    ).toBe('ok');
    expect(await pgCode(q(A, sql`update deal.product set sku = 'GRANT-2' where id = ${id}`))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect((await q<{ sku: string }>(A, sql`select sku from deal.product where id = ${id}`))[0]?.sku).toBe(
      'GRANT-1',
    );
  });

  it('a delete reaches only the caller’s own product: B’s delete of A’s product removes nothing, B’s own goes', async () => {
    const aId = await insertProduct(A, { name: 'Delete probe A', sku: 'DEL-A' });
    const bId = await insertProduct(B, { name: 'Delete probe B', sku: 'DEL-B' });
    const removed = async (tenant: T, id: string) =>
      (await q<{ id: string }>(tenant, sql`delete from deal.product where id = ${id} returning id`)).length;
    expect(await removed(B, aId)).toBe(0);
    expect(await removed(B, bId)).toBe(1);
    expect(
      (await q<{ n: number }>(A, sql`select count(*)::int as n from deal.product where id = ${aId}`))[0]?.n,
    ).toBe(1);
  });

  it('tenant B cannot update or deactivate A’s product at SQL level: the policy hides the row, so nothing changes; B’s own product can be changed', async () => {
    const aId = await insertProduct(A, { name: 'Hidden from B', sku: 'HIDE-A' });
    const bId = await insertProduct(B, { name: 'Own to B', sku: 'HIDE-B' });
    const changed = async (tenant: T, id: string) =>
      (
        await q<{ id: string }>(
          tenant,
          sql`update deal.product set active = false where id = ${id} returning id`,
        )
      ).length;
    expect(await changed(B, aId)).toBe(0);
    expect(await changed(B, bId)).toBe(1);
    expect(
      (await q<{ active: boolean }>(A, sql`select active from deal.product where id = ${aId}`))[0]?.active,
    ).toBe(true);
  });
});

describe('SKU uniqueness (M9-10 criterion 2)', () => {
  it('a duplicate SKU inside one tenant is refused', async () => {
    expect(await pgCode(insertProduct(A, { name: 'Scaling visit', sku: 'DUP-1' }))).toBe('ok');
    expect(await pgCode(insertProduct(A, { name: 'Scaling visit again', sku: 'DUP-1' }))).toBe(
      UNIQUE_VIOLATION,
    );
    const rows = await q<{ n: number }>(
      A,
      sql`select count(*)::int as n from deal.product where sku = 'DUP-1'`,
    );
    expect(rows[0]?.n).toBe(1);
  });

  it('the same SKU in two different tenants is fine', async () => {
    expect(await pgCode(insertProduct(A, { name: 'Shared SKU in A', sku: 'SHARED-1' }))).toBe('ok');
    expect(await pgCode(insertProduct(B, { name: 'Shared SKU in B', sku: 'SHARED-1' }))).toBe('ok');
    for (const tenant of [A, B]) {
      const rows = await q<{ n: number }>(
        tenant,
        sql`select count(*)::int as n from deal.product where sku = 'SHARED-1'`,
      );
      expect(rows[0]?.n).toBe(1);
    }
  });

  it('products without a SKU never collide with each other', async () => {
    expect(await pgCode(insertProduct(A, { name: 'No SKU one', sku: null }))).toBe('ok');
    expect(await pgCode(insertProduct(A, { name: 'No SKU two', sku: null }))).toBe('ok');
  });

  it('a blank SKU is refused, so an empty string cannot stand in for "no SKU" and collide', async () => {
    expect(await pgCode(insertProduct(A, { name: 'Blank SKU', sku: '' }))).toBe(CHECK_VIOLATION);
    expect(await pgCode(insertProduct(A, { name: 'Spaces SKU', sku: '   ' }))).toBe(CHECK_VIOLATION);
  });
});

describe('money rules follow deal.deal', () => {
  it('a negative price and a currency that is not three capital letters are refused; a valid one is accepted', async () => {
    expect(await pgCode(insertProduct(A, { name: 'Negative price', priceMinor: -1 }))).toBe(CHECK_VIOLATION);
    expect(await pgCode(insertProduct(A, { name: 'Lowercase currency', currency: 'aed' }))).toBe(
      CHECK_VIOLATION,
    );
    expect(await pgCode(insertProduct(A, { name: 'Long currency', currency: 'AEDX' }))).toBe(CHECK_VIOLATION);
    expect(await pgCode(insertProduct(A, { name: 'Free sample', priceMinor: 0, currency: 'AED' }))).toBe(
      'ok',
    );
  });

  it('a new product is active by default', async () => {
    const id = await insertProduct(A, { name: 'Default active' });
    expect(await q(A, sql`select active from deal.product where id = ${id}::uuid`)).toEqual([
      { active: true },
    ]);
  });
});
