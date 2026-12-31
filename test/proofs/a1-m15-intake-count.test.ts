// Proof A1, the table M15-L adds: inbound.intake_count (the attempts refused or dropped before an inbox row existed, per hour).
// Row level security forced with exactly the standard policy, a tenant id that defaults from the context, the tenant in the key;
// each tenant reads only its own rows (both hold rows, so nothing passes by seeing nothing); a write that names another tenant is
// refused; another tenant's statements change nothing. Real PostgreSQL 18, synthetic data.
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'inbound.intake_count';
const HOUR = new Date('2032-03-01T08:00:00Z');
let t: TestDb;
let pg: Client;
type Tn = Awaited<ReturnType<typeof makeTenant>>;
let A: Tn;
let B: Tn;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Intake count proof A', 'AE');
  B = await makeTenant(t.db, 'Intake count proof B', 'IN');
}, 90_000);
afterAll(async () => t?.dispose());

const app = <R = Record<string, unknown>>(tn: Tn, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tn.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
async function pgCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}
/** a count row, planted by the owner role */
async function plant(tenantId: string, reason: string, count = 3): Promise<string> {
  const owner = randomUUID();
  await pg.query(
    `insert into inbound.intake_count (tenant_id, owner_kind, owner_id, reason, hour, count)
     values ($1, 'hosted_form', $2, $3, $4, $5)`,
    [tenantId, owner, reason, HOUR, count],
  );
  return owner;
}

describe('the new table is a tenant table like the others', () => {
  it('row level security is on and forced, with the one standard policy, a tenant id that defaults from the context, and the tenant in the key', async () => {
    const flags = (
      await pg.query(
        'select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = $1::regclass',
        [TABLE],
      )
    ).rows[0];
    expect(flags).toEqual({ enabled: true, forced: true });
    const policies = (
      await pg.query('select qual from pg_policies where schemaname = $1 and tablename = $2', [
        'inbound',
        'intake_count',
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
    const pk = (
      await pg.query(
        `select array_agg(a.attname::text order by a.attnum) as cols from pg_index i
           join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
          where i.indrelid = $1::regclass and i.indisprimary`,
        [TABLE],
      )
    ).rows[0].cols;
    expect(pk[0]).toBe('tenant_id');
  });

  it('the application role may select, insert and delete, and update only the count', async () => {
    const col = async (c: string) =>
      (await pg.query(`select has_column_privilege('crm_app', $1, $2, 'UPDATE') as ok`, [TABLE, c])).rows[0]
        .ok as boolean;
    expect(await col('count')).toBe(true);
    for (const c of ['tenant_id', 'owner_id', 'reason', 'hour']) expect(await col(c), c).toBe(false);
    expect(await pgCode(app(A, sql`update inbound.intake_count set reason = 'other'`))).toBe('42501');
  });
});

describe('isolation: the counts of two businesses', () => {
  it("B sees none of A's counts and sees its own; B's statements on A's rows change nothing; a write naming A is refused", async () => {
    const ownerA = await plant(A.tenantId, 'honeypot');
    const ownerB = await plant(B.tenantId, 'too_fast');
    const owners = async (tn: Tn) =>
      (await app<{ owner_id: string }>(tn, sql`select owner_id from inbound.intake_count`)).map(
        (x) => x.owner_id,
      );
    expect(await owners(A)).toContain(ownerA);
    expect(await owners(A)).not.toContain(ownerB);
    expect(await owners(B)).toContain(ownerB);
    expect(await owners(B)).not.toContain(ownerA);

    // B deletes and updates what is A's: nothing changes
    expect(
      (await app(B, sql`delete from inbound.intake_count where owner_id = ${ownerA} returning 1`)).length,
    ).toBe(0);
    expect(
      (await app(B, sql`update inbound.intake_count set count = 99 where owner_id = ${ownerA} returning 1`))
        .length,
    ).toBe(0);
    const kept = (await pg.query('select count from inbound.intake_count where owner_id = $1', [ownerA]))
      .rows;
    expect(kept).toEqual([{ count: 3 }]);

    // a write that names another tenant is refused (42501: the policy's check)
    expect(
      await pgCode(
        app(
          B,
          sql`insert into inbound.intake_count (tenant_id, owner_kind, owner_id, reason, hour, count)
              values (${A.tenantId}, 'hosted_form', ${randomUUID()}, 'honeypot', ${HOUR}, 1)`,
        ),
      ),
    ).toBe('42501');
    // the same insert without a tenant id lands in B's own (the default from the context)
    const mine = randomUUID();
    expect(
      await pgCode(
        app(
          B,
          sql`insert into inbound.intake_count (owner_kind, owner_id, reason, hour, count)
              values ('hosted_form', ${mine}, 'honeypot', ${HOUR}, 1)`,
        ),
      ),
    ).toBe('ok');
    expect(await owners(B)).toContain(mine);
    expect(await owners(A)).not.toContain(mine);
    // a count of zero is refused (negative case)
    expect(
      await pgCode(
        app(
          B,
          sql`insert into inbound.intake_count (owner_kind, owner_id, reason, hour, count)
              values ('hosted_form', ${randomUUID()}, 'honeypot', ${HOUR}, 0)`,
        ),
      ),
    ).toBe('23514');
  });
});
