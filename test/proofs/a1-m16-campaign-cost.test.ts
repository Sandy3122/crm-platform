// Proof A1, the table M16-16 adds: inquiry.campaign_cost (what an ad campaign cost per month, typed by the business).
// Row level security forced with exactly the standard policy, a tenant id that defaults from the context, the tenant in every key,
// a composite foreign key to the field definition; the rights of the application role (select, insert, delete; update of the amount
// and its bookkeeping only, never of the field, the option, the month or the currency), of the deletion role, and of the others;
// each tenant reads only its own rows; another tenant's statements change nothing; a write that names another tenant, or another
// tenant's field, is refused; the checks that keep a row a whole month, a currency code and a whole amount from 0. Both tenants hold
// rows, so no check passes by seeing nothing. Real PostgreSQL 18, synthetic data.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { createFieldDefinition } from '../../src/platform/fields/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { platformPermissions } from '../../src/platform/policy/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'inquiry.campaign_cost';
const clock = new TestClock('2032-03-01T08:00:00Z');
const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
let t: TestDb;
let pg: Client;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let fieldA: string;
let fieldB: string;
let rowA: string;
let rowB: string;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Campaign cost proof A', 'AE');
  B = await makeTenant(t.db, 'Campaign cost proof B', 'IN');
  const field = (tenantId: string) =>
    t.db.withTenant(
      tenantId,
      async (tx) =>
        (
          await createFieldDefinition(tx, clock, platformPermissions(), actor, {
            entityType: 'inquiry',
            permission: null,
            key: 'campaign_group',
            label: 'Campaign group',
            type: 'choice',
            options: [{ label: 'Spring' }],
          } as never)
        ).id,
    );
  fieldA = await field(A.tenantId);
  fieldB = await field(B.tenantId);
  rowA = uuidv7();
  rowB = uuidv7();
  for (const [tenant, id, f, currency] of [
    [A, rowA, fieldA, 'AED'],
    [B, rowB, fieldB, 'INR'],
  ] as const)
    await pg.query(
      `insert into ${TABLE} (tenant_id, id, field_id, option_id, month, currency, amount_minor) values ($1, $2, $3, 'spring', '2032-02-01', $4, 1000)`,
      [tenant.tenantId, id, f, currency],
    );
}, 90_000);
afterAll(async () => t?.dispose());

const app = <R = Record<string, unknown>>(tn: typeof A, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tn.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
async function pgCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}
const DENIED = '42501';
const FOREIGN_KEY = '23503';
const CHECK = '23514';
const UNIQUE = '23505';
const priv = async (role: string, p: string) =>
  (await pg.query('select has_table_privilege($1, $2::regclass, $3) as ok', [role, TABLE, p])).rows[0]
    .ok as boolean;
const colPriv = async (role: string, column: string, p: 'SELECT' | 'UPDATE' | 'INSERT') =>
  (await pg.query('select has_column_privilege($1, $2::regclass, $3, $4) as ok', [role, TABLE, column, p]))
    .rows[0].ok as boolean;

describe('the new table is a tenant table like the others', () => {
  it('row level security is on and forced, with the one standard policy, a tenant id that defaults from the context, and the tenant in every key', async () => {
    const flags = (
      await pg.query(
        'select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = $1::regclass',
        [TABLE],
      )
    ).rows[0];
    expect(flags).toEqual({ enabled: true, forced: true });
    const policies = (
      await pg.query('select qual, with_check from pg_policies where schemaname = $1 and tablename = $2', [
        'inquiry',
        'campaign_cost',
      ])
    ).rows;
    expect(policies).toHaveLength(1);
    expect(String(policies[0].qual)).toMatch(/tenant_id = platform\.current_tenant_id\(\)/);
    const col = (
      await pg.query(
        `select a.attnotnull as not_null, pg_get_expr(d.adbin, d.adrelid) as def
           from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
          where a.attrelid = $1::regclass and a.attname = 'tenant_id'`,
        [TABLE],
      )
    ).rows[0];
    expect(col.not_null).toBe(true);
    expect(col.def).toContain('current_tenant_id');
    const keys = (
      await pg.query(
        `select i.indexrelid::regclass::text as name, array_agg(a.attname::text order by a.attnum) as cols
           from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
          where i.indrelid = $1::regclass and (i.indisunique or i.indisprimary) group by 1`,
        [TABLE],
      )
    ).rows;
    expect(keys.length).toBe(2);
    for (const k of keys) expect(k.cols, k.name).toContain('tenant_id');
    const fk = (
      await pg.query(
        `select pg_get_constraintdef(c.oid) as def from pg_constraint c where c.conrelid = $1::regclass and c.contype = 'f'`,
        [TABLE],
      )
    ).rows.map((r) => r.def as string);
    expect(
      fk.some((d) =>
        /FOREIGN KEY \(tenant_id, field_id\) REFERENCES platform\.field_definition\(tenant_id, id\)/.test(d),
      ),
      fk.join(' | '),
    ).toBe(true);
  });

  it('the application role selects, inserts and deletes, and updates the amount and its bookkeeping only; the deletion role deletes; the others have no right', async () => {
    for (const p of ['SELECT', 'INSERT', 'DELETE']) expect(await priv('crm_app', p), p).toBe(true);
    expect(await priv('crm_app', 'TRUNCATE')).toBe(false);
    for (const c of ['amount_minor', 'version', 'updated_at', 'updated_by'])
      expect(await colPriv('crm_app', c, 'UPDATE'), c).toBe(true);
    for (const c of ['tenant_id', 'id', 'field_id', 'option_id', 'month', 'currency', 'created_at'])
      expect(await colPriv('crm_app', c, 'UPDATE'), c).toBe(false);
    expect(
      await pgCode(app(A, sql`update inquiry.campaign_cost set currency = 'INR' where id = ${rowA}`)),
    ).toBe(DENIED);
    expect(
      await pgCode(app(A, sql`update inquiry.campaign_cost set month = '2032-01-01' where id = ${rowA}`)),
    ).toBe(DENIED);
    expect(await priv('crm_deleter', 'DELETE')).toBe(true);
    for (const role of ['crm_router', 'crm_dispatcher', 'crm_connector', 'crm_eraser'])
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
        expect(await priv(role, p), `${role} ${p}`).toBe(false);
  });
});

describe('isolation: the rows of the two businesses', () => {
  it("each business reads exactly its own row; B's statements on A's row change nothing", async () => {
    expect(
      (await app<{ id: string }>(A, sql`select id from inquiry.campaign_cost`)).map((r) => r.id),
    ).toEqual([rowA]);
    expect(
      (await app<{ id: string }>(B, sql`select id from inquiry.campaign_cost`)).map((r) => r.id),
    ).toEqual([rowB]);
    const changed = await app(
      B,
      sql`update inquiry.campaign_cost set amount_minor = 1, version = version + 1 where id = ${rowA} returning id`,
    );
    const gone = await app(B, sql`delete from inquiry.campaign_cost where id = ${rowA} returning id`);
    expect([changed, gone]).toEqual([[], []]);
    expect(
      (await pg.query(`select amount_minor::int as n, version from ${TABLE} where id = $1`, [rowA])).rows[0],
    ).toEqual({ n: 1000, version: 1 });
    // the same statement on B's own row does change it (so the check above is not a role without rights)
    expect(
      await app(B, sql`update inquiry.campaign_cost set amount_minor = 2000 where id = ${rowB} returning id`),
    ).toHaveLength(1);
  });

  it("a write that names another tenant is refused, one that points at another business's field is refused, the same for B's own field is accepted", async () => {
    const ins = (tn: typeof A, field: string, month: string, tenantId?: string) =>
      app(
        tn,
        tenantId
          ? sql`insert into inquiry.campaign_cost (tenant_id, field_id, option_id, month, currency, amount_minor) values (${tenantId}, ${field}, 'spring', ${month}, 'AED', 5)`
          : sql`insert into inquiry.campaign_cost (field_id, option_id, month, currency, amount_minor) values (${field}, 'spring', ${month}, 'AED', 5)`,
      );
    expect(await pgCode(ins(B, fieldA, '2032-03-01', A.tenantId))).toBe(DENIED);
    expect(await pgCode(ins(B, fieldA, '2032-03-01'))).toBe(FOREIGN_KEY);
    expect(await pgCode(ins(B, fieldB, '2032-03-01'))).toBe('ok');
    expect((await app(A, sql`select 1 from inquiry.campaign_cost`)).length).toBe(1);
  });
});

describe('what a row may hold', () => {
  const insert = (over: Record<string, unknown>) => {
    const v = { option_id: 'spring', month: '2031-06-01', currency: 'AED', amount_minor: 100, ...over };
    return app(
      A,
      sql`insert into inquiry.campaign_cost (field_id, option_id, month, currency, amount_minor)
          values (${fieldA}, ${v.option_id as string}, ${v.month as string}, ${v.currency as string}, ${v.amount_minor as number})`,
    );
  };
  it('a whole month, a currency code, a whole amount from 0 up to the limit; one amount per field, option, month and currency', async () => {
    expect(await pgCode(insert({ month: '2031-07-01', amount_minor: 0 }))).toBe('ok');
    expect(await pgCode(insert({ month: '2031-08-01', amount_minor: 100_000_000_000_000 }))).toBe('ok');
    expect(await pgCode(insert({ month: '2031-06-15' }))).toBe(CHECK);
    expect(await pgCode(insert({ currency: 'aed' }))).toBe(CHECK);
    expect(await pgCode(insert({ currency: 'AE' }))).toBe(CHECK);
    expect(await pgCode(insert({ amount_minor: -1 }))).toBe(CHECK);
    expect(await pgCode(insert({ amount_minor: 100_000_000_000_001 }))).toBe(CHECK);
    expect(await pgCode(insert({ option_id: '' }))).toBe(CHECK);
    expect(await pgCode(insert({ month: '2031-09-01' }))).toBe('ok');
    expect(await pgCode(insert({ month: '2031-09-01' }))).toBe(UNIQUE);
    expect(await pgCode(insert({ month: '2031-09-01', currency: 'INR' }))).toBe('ok');
  });
});
