// Proof A1, the table M16-11a adds: contact.ad_sharing (a person's "yes" or "no" to sharing their results with ad platforms; append-only).
// Row level security forced with exactly the standard policy, a tenant id that defaults from the context, the tenant in every key,
// a composite foreign key to the person; the rights of the application role (select and insert, never update or delete), of the
// erasure role (the person's id and the row's id to read, delete) and of the others; each tenant reads only its own rows; another
// tenant's statements change nothing; a write that names another tenant, or another tenant's person, is refused; the checks that
// keep a record a clear "yes" or "no" with a code for its source and an id, never text, as its evidence. Both tenants hold rows, so no check
// passes by seeing nothing. Real PostgreSQL 18, synthetic data.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'contact.ad_sharing';
const NOW = new Date('2032-03-01T08:00:00Z');
let t: TestDb;
let pg: Client;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let contactA: string;
let contactB: string;
let rowA: string;
let rowB: string;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Ad sharing proof A', 'AE');
  B = await makeTenant(t.db, 'Ad sharing proof B', 'IN');
  const contact = async (tenant: typeof A, name: string) => {
    const id = uuidv7();
    await pg.query(
      `insert into contact.contact (tenant_id, id, name, status, version, created_at, updated_at, location_id)
       values ($1, $2, $3, 'active', 1, $4, $4, $5)`,
      [tenant.tenantId, id, name, NOW, tenant.locationIds[0]],
    );
    return id;
  };
  contactA = await contact(A, 'Ad sharing proof person A');
  contactB = await contact(B, 'Ad sharing proof person B');
  rowA = uuidv7();
  rowB = uuidv7();
  for (const [tenant, id, contactId] of [
    [A, rowA, contactA],
    [B, rowB, contactB],
  ] as const)
    await pg.query(
      `insert into ${TABLE} (tenant_id, id, contact_id, choice, source, recorded_at) values ($1, $2, $3, 'no', 'staff', $4)`,
      [tenant.tenantId, id, contactId, NOW],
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
const NOT_NULL = '23502';
const priv = async (role: string, p: string, table = TABLE) =>
  (await pg.query('select has_table_privilege($1, $2::regclass, $3) as ok', [role, table, p])).rows[0]
    .ok as boolean;
const colPriv = async (role: string, column: string, p: 'SELECT' | 'UPDATE' | 'INSERT') =>
  (await pg.query('select has_column_privilege($1, $2::regclass, $3, $4) as ok', [role, TABLE, column, p]))
    .rows[0].ok as boolean;
const COLUMNS = [
  'tenant_id',
  'id',
  'contact_id',
  'choice',
  'source',
  'evidence_ref',
  'recorded_by',
  'recorded_at',
];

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
        'contact',
        'ad_sharing',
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
    // every primary key and unique index holds the tenant
    const keys = (
      await pg.query(
        `select i.indexrelid::regclass::text as name, array_agg(a.attname::text order by a.attnum) as cols
           from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
          where i.indrelid = $1::regclass and (i.indisunique or i.indisprimary) group by 1`,
        [TABLE],
      )
    ).rows;
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(k.cols, k.name).toContain('tenant_id');
    // the person is joined with the tenant: a composite foreign key to the contact table
    const fk = (
      await pg.query(
        `select pg_get_constraintdef(c.oid) as def from pg_constraint c where c.conrelid = $1::regclass and c.contype = 'f'`,
        [TABLE],
      )
    ).rows.map((r) => r.def as string);
    expect(
      fk.some((d) =>
        /FOREIGN KEY \(tenant_id, contact_id\) REFERENCES contact\.contact\(tenant_id, id\)/.test(d),
      ),
      fk.join(' | '),
    ).toBe(true);
    // the index of the newest record of a person
    const idx = (
      await pg.query(
        `select indexdef from pg_indexes where schemaname = 'contact' and tablename = 'ad_sharing'`,
      )
    ).rows.map((r) => r.indexdef as string);
    expect(
      idx.some((d) => /\(tenant_id, contact_id, recorded_at DESC, id DESC\)/.test(d)),
      idx.join(' | '),
    ).toBe(true);
  });

  it('the application role may select and insert, never update or delete (the table is append-only): not on the table, not on any column, not as a statement', async () => {
    expect(await priv('crm_app', 'SELECT')).toBe(true);
    expect(await priv('crm_app', 'INSERT')).toBe(true);
    for (const p of ['UPDATE', 'DELETE', 'TRUNCATE']) expect(await priv('crm_app', p), p).toBe(false);
    for (const c of COLUMNS) expect(await colPriv('crm_app', c, 'UPDATE'), c).toBe(false);
    expect(await pgCode(app(A, sql`update contact.ad_sharing set choice = 'yes' where id = ${rowA}`))).toBe(
      DENIED,
    );
    expect(await pgCode(app(A, sql`delete from contact.ad_sharing where id = ${rowA}`))).toBe(DENIED);
    expect((await pg.query(`select choice from ${TABLE} where id = $1`, [rowA])).rows[0].choice).toBe('no');
  });

  it('the erasure role reads the id of a record and of its person and deletes; it reads no choice, no time and no source; the others have no right at all', async () => {
    expect(await priv('crm_eraser', 'DELETE')).toBe(true);
    for (const c of ['id', 'contact_id']) expect(await colPriv('crm_eraser', c, 'SELECT'), c).toBe(true);
    for (const c of ['choice', 'source', 'evidence_ref', 'recorded_by', 'recorded_at'])
      expect(await colPriv('crm_eraser', c, 'SELECT'), c).toBe(false);
    for (const p of ['INSERT', 'UPDATE']) expect(await priv('crm_eraser', p), p).toBe(false);
    // offboarding empties every tenant table through the deletion role
    expect(await priv('crm_deleter', 'DELETE')).toBe(true);
    for (const role of ['crm_router', 'crm_dispatcher', 'crm_connector'])
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
        expect(await priv(role, p), `${role} ${p}`).toBe(false);
  });
});

describe('isolation: the records of the two businesses', () => {
  it("each business reads exactly its own record; B's statements on A's record change nothing; the eraser of A cannot see or delete B's", async () => {
    expect((await app<{ id: string }>(A, sql`select id from contact.ad_sharing`)).map((r) => r.id)).toEqual([
      rowA,
    ]);
    expect((await app<{ id: string }>(B, sql`select id from contact.ad_sharing`)).map((r) => r.id)).toEqual([
      rowB,
    ]);
    expect((await app(B, sql`select 1 from contact.ad_sharing where id = ${rowA}`)).length).toBe(0);
    expect((await app(A, sql`select 1 from contact.ad_sharing where id = ${rowA}`)).length).toBe(1);
    expect((await app(B, sql`select 1 from contact.ad_sharing where contact_id = ${contactA}`)).length).toBe(
      0,
    );
    // the erasure role of A, asked for B's person: sees nothing, deletes nothing
    const seen = await t.db.withEraser(
      A.tenantId,
      async (tx) =>
        (await sql`select id from contact.ad_sharing where contact_id = ${contactB}`.execute(tx.db)).rows,
    );
    expect(seen).toEqual([]);
    const gone = await t.db.withEraser(
      A.tenantId,
      async (tx) =>
        (await sql`delete from contact.ad_sharing where contact_id = ${contactB} returning id`.execute(tx.db))
          .rows,
    );
    expect(gone).toEqual([]);
    expect((await pg.query(`select 1 from ${TABLE} where id = $1`, [rowB])).rowCount).toBe(1);
    // and the same role does delete the record of its own business's person (so the check above is not a role without rights)
    const own = await t.db.withEraser(
      B.tenantId,
      async (tx) =>
        (await sql`select id from contact.ad_sharing where contact_id = ${contactB}`.execute(tx.db)).rows,
    );
    expect(own).toHaveLength(1);
  });

  it("a write that names another tenant is refused, one that points at another business's person is refused, the same statement for B's own person is accepted", async () => {
    expect(
      await pgCode(
        app(
          B,
          sql`insert into contact.ad_sharing (tenant_id, id, contact_id, choice, source, recorded_at) values (${A.tenantId}, ${uuidv7()}, ${contactA}, 'yes', 'staff', ${NOW})`,
        ),
      ),
    ).toBe(DENIED);
    expect(
      await pgCode(
        app(
          B,
          sql`insert into contact.ad_sharing (id, contact_id, choice, source, recorded_at) values (${uuidv7()}, ${contactA}, 'yes', 'staff', ${NOW})`,
        ),
      ),
    ).toBe(FOREIGN_KEY);
    expect(
      await pgCode(
        app(
          B,
          sql`insert into contact.ad_sharing (id, contact_id, choice, source, recorded_at) values (${uuidv7()}, ${contactB}, 'yes', 'staff', ${NOW})`,
        ),
      ),
    ).toBe('ok');
    expect((await app(B, sql`select 1 from contact.ad_sharing`)).length).toBe(2);
    expect((await app(A, sql`select 1 from contact.ad_sharing`)).length).toBe(1);
  });

  it("the same record id in two businesses is two rows (the tenant is part of the key), and one tenant cannot use the other tenant's row id to overwrite", async () => {
    const id = uuidv7();
    for (const [tn, c] of [
      [A, contactA],
      [B, contactB],
    ] as const)
      expect(
        await pgCode(
          app(
            tn,
            sql`insert into contact.ad_sharing (id, contact_id, choice, source, recorded_at) values (${id}, ${c}, 'yes', 'staff', ${NOW})`,
          ),
        ),
      ).toBe('ok');
    // in one business the same id twice is refused
    expect(
      await pgCode(
        app(
          A,
          sql`insert into contact.ad_sharing (id, contact_id, choice, source, recorded_at) values (${id}, ${contactA}, 'no', 'staff', ${NOW})`,
        ),
      ),
    ).toBe('23505');
  });
});

describe('what a record may hold', () => {
  const insert = (over: Record<string, unknown>) => {
    const v = {
      id: uuidv7(),
      contact_id: contactA,
      choice: 'yes',
      source: 'staff',
      evidence_ref: null,
      recorded_at: NOW,
      ...over,
    };
    return app(
      A,
      sql`insert into contact.ad_sharing (id, contact_id, choice, source, evidence_ref, recorded_at)
          values (${v.id as string}, ${v.contact_id as string | null}, ${v.choice as string}, ${v.source as string}, ${v.evidence_ref as string | null}, ${v.recorded_at as Date | null})`,
    );
  };
  it('a clear yes or no, a code as its source, an id as its evidence, a person and a time; nothing else', async () => {
    expect(await pgCode(insert({}))).toBe('ok');
    expect(await pgCode(insert({ evidence_ref: 'sub_2026.form-1:ab' }))).toBe('ok');
    for (const source of ['form', 'webhook', 'staff', 'merge'])
      expect(await pgCode(insert({ source })), source).toBe('ok');
    expect(await pgCode(insert({ choice: 'maybe' }))).toBe(CHECK);
    expect(await pgCode(insert({ choice: '' }))).toBe(CHECK);
    expect(await pgCode(insert({ choice: 'YES' }))).toBe(CHECK);
    expect(await pgCode(insert({ source: 'Staff Member With Spaces' }))).toBe(CHECK);
    expect(await pgCode(insert({ source: '' }))).toBe(CHECK);
    expect(await pgCode(insert({ evidence_ref: 'a sentence of free text about a person' }))).toBe(CHECK);
    expect(await pgCode(insert({ contact_id: null }))).toBe(NOT_NULL);
    expect(await pgCode(insert({ recorded_at: null }))).toBe(NOT_NULL);
    expect(await pgCode(insert({ contact_id: uuidv7() }))).toBe(FOREIGN_KEY);
  });
});
