// Proof A1, M17 coverage (M17-23; PADR-003, PADR-102): every table the M17 migrations (000100 to 000106) created is named
// in an A1 proof with the expectation its kind needs, read from the committed files (not a hand list, so a table added to
// one of them later cannot slip by). a1-pending-tables watches migrations/current.sql only; once a migration is committed
// nothing watched it until this guard.
//   - a table with tenant_id: row level security enabled and forced, exactly the one standard policy;
//   - a platform table (no tenant_id): a reasoned entry in tools/checks/db-catalog.ts, and no policy at all;
//   - the add-only logs refuse UPDATE and DELETE to the application role.
// The per-table behaviour (rights, triggers, cross-business reads and writes) is in a1-m17-operator, -payments, -platform,
// -founder-look and -notices.
import { readdirSync, readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../support/db.ts';

const CREATE_TABLE = /create table (?:if not exists )?(\w+\.\w+)/gi;
const M17 = readdirSync('migrations/committed').filter((f) => /^0001(0[0-6])-m17-/.test(f));
const tables = [
  ...new Set(
    M17.flatMap((f) =>
      [...readFileSync(`migrations/committed/${f}`, 'utf8').matchAll(CREATE_TABLE)].map(
        (m) => m[1] as string,
      ),
    ),
  ),
].sort();
const ADD_ONLY = [
  'platform.operator_action',
  'platform.operator_look_read',
  'platform.payment_provider_event',
];

let t: TestDb;
let pg0: pg.Client;
beforeAll(async () => {
  t = await createTestDb();
  pg0 = await t.raw('postgres');
}, 120_000);
afterAll(async () => t?.dispose());

describe('A1 coverage of the M17 tables (000100 to 000106)', () => {
  it('the seven migrations create the 19 tables of the milestone, each named in an A1 proof', () => {
    expect(M17).toHaveLength(7);
    expect(tables).toHaveLength(19);
    const proofs = readdirSync('test/proofs')
      .filter(
        (f) =>
          /^a1-.*\.test\.ts$/.test(f) && f !== 'a1-pending-tables.test.ts' && f !== 'a1-m17-coverage.test.ts',
      )
      .map((f) => readFileSync(`test/proofs/${f}`, 'utf8'))
      .join('\n');
    expect(tables.filter((table) => !proofs.includes(table))).toEqual([]);
  });

  it('each tenant table forces row level security with the standard policy; each platform table is approved and has none', async () => {
    const catalog = readFileSync('tools/checks/db-catalog.ts', 'utf8');
    const wrong: string[] = [];
    let tenantTables = 0;
    for (const table of tables) {
      const [schema, name] = table.split('.') as [string, string];
      const hasTenant =
        (
          await pg0.query(
            `select 1 from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = 'tenant_id'`,
            [schema, name],
          )
        ).rowCount === 1;
      const flags = (
        await pg0.query(
          'select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = $1::regclass',
          [table],
        )
      ).rows[0];
      const policies = (
        await pg0.query('select qual from pg_policies where schemaname = $1 and tablename = $2', [
          schema,
          name,
        ])
      ).rows.map((r) => String(r.qual));
      if (hasTenant) {
        tenantTables++;
        if (!flags.enabled || !flags.forced) wrong.push(`${table}: row level security not forced`);
        if (policies.length !== 1 || policies[0] !== '(tenant_id = platform.current_tenant_id())')
          wrong.push(`${table}: policies ${JSON.stringify(policies)}`);
      } else {
        if (!catalog.includes(`'${table}':`)) wrong.push(`${table}: no reasoned entry in db-catalog.ts`);
        if (policies.length > 0) wrong.push(`${table}: a platform table with a policy`);
      }
    }
    expect(wrong).toEqual([]);
    // ops_notice_dismissal and ops_notice_mail
    expect(tenantTables).toBe(2);
  });

  it('the add-only logs give the application role no UPDATE or DELETE', async () => {
    for (const table of ADD_ONLY) {
      expect(tables).toContain(table);
      for (const p of ['UPDATE', 'DELETE', 'TRUNCATE']) {
        // a column grant (the outcome of a callback, the ids offboarding empties) is not a table UPDATE
        const r = await pg0.query('select has_table_privilege($1, $2, $3) as ok', ['crm_app', table, p]);
        expect(r.rows[0].ok, `${table} ${p}`).toBe(false);
      }
    }
  });
});
