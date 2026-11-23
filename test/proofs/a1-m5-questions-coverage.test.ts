// Proof A1, M5 coverage for the form questions table (M5-05; claude/14 section 2a; PADR-003, 019, 037): the table of
// migration block 13g (`inbound.form_question`, to become part of 000040) has row level security enabled and forced
// with exactly the standard policy, each tenant holds rows in it, tenant B cannot see, change or remove tenant A's
// rows, a row of tenant B cannot point at tenant A's route (the two-column foreign key carries the tenant), the app
// may change only the label, type and last-seen time, and nothing is visible without a tenant context. Kept apart from
// `a1-m5-coverage.test.ts` (the first three M5 tables), which this file does not change. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { recordFormQuestions } from '../../src/platform/inbound/form-map-store.ts';
import { connectRoute } from '../../src/platform/inbound/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

type Side = { tenantId: string; routeId: string };
const TABLE = 'inbound.form_question';
const clock = new TestClock('2026-11-23T12:00:00Z');
let t: TestDb;
let A: Side;
let B: Side;
let seq = 0;

async function seed(name: string): Promise<Side> {
  const tn = await makeTenant(t.db, name, 'AE');
  const n = ++seq;
  const routeId = await t.db.withConnector(tn.tenantId, (tx) =>
    connectRoute(tx, 'meta_leadgen', `15200${n}`),
  );
  await t.db.withTenant(tn.tenantId, (tx) =>
    recordFormQuestions(
      tx,
      routeId,
      `25200${n}`,
      [{ key: 'best_time', label: 'Best time to call', type: 'CUSTOM' }],
      clock.now(),
    ),
  );
  return { tenantId: tn.tenantId, routeId };
}

beforeAll(async () => {
  t = await createTestDb();
  A = await seed('M5 Questions A');
  B = await seed('M5 Questions B');
}, 60_000);
afterAll(async () => t?.dispose());

describe('A1 M5 form questions (migration block 13g)', () => {
  it(`${TABLE}: row level security enabled and forced, exactly the standard policy, tenant_id NOT NULL`, async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname::text from pg_policy p where p.polrelid = c.oid limit 1) as polname,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'inbound' and c.relname = 'form_question'`,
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

  it(`${TABLE}: each tenant sees its own rows only; tenant B cannot change or remove tenant A rows`, async () => {
    const rowsOf = (s: Side) =>
      t.db.withTenant(
        s.tenantId,
        async ({ db }) =>
          (
            await sql<{
              tenant_id: string;
              label: string;
            }>`select tenant_id, label from inbound.form_question`.execute(db)
          ).rows,
      );
    const a = await rowsOf(A);
    const b = await rowsOf(B);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(new Set(a.map((r) => r.tenant_id))).toEqual(new Set([A.tenantId]));
    expect(new Set(b.map((r) => r.tenant_id))).toEqual(new Set([B.tenantId]));
    const changed = await t.db.withTenant(B.tenantId, async ({ db }) =>
      Number(
        (
          await sql`update inbound.form_question set label = 'changed by B' where tenant_id = ${A.tenantId}`.execute(
            db,
          )
        ).numAffectedRows ?? 0,
      ),
    );
    expect(changed).toBe(0);
    expect((await rowsOf(A)).map((r) => r.label)).toEqual(['Best time to call']);
  });

  it("a row of tenant B cannot name tenant A's route (two-column foreign key)", async () => {
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        recordFormQuestions(
          tx,
          A.routeId,
          '2520099',
          [{ key: 'k', label: 'K', type: 'CUSTOM' }],
          clock.now(),
        ),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('the app may not delete a question nor move it to another route or form', async () => {
    for (const stmt of [
      sql`delete from inbound.form_question`,
      sql`update inbound.form_question set route_id = ${A.routeId}`,
      sql`update inbound.form_question set field_key = 'other'`,
    ])
      await expect(t.db.withTenant(A.tenantId, (tx) => stmt.execute(tx.db))).rejects.toThrow(
        /permission denied/,
      );
  });

  it('without a tenant context nothing is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*)::text as n from inbound.form_question`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });
});
