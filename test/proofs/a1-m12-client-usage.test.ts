// Proof A1, the table M12-16 adds: platform.service_client_usage (calls per service client, day and code). Row level
// security forced with exactly the standard policy, tenant_id NOT NULL; each tenant sees only its own rows, nobody without a
// tenant context; a write that names another tenant, or another tenant's client, is refused. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { registerClient } from '../support/service-client.ts';

const TABLE = 'platform.service_client_usage';
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
const A = { id: '', client: '' };
const B = { id: '', client: '' };

const run = (tenantId: string, text: string) =>
  t.db.withTenant(tenantId, (tx) => sql.raw<{ n: number }>(text).execute(tx.db));
const sqlstate = (tenantId: string, text: string) =>
  run(tenantId, text).then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );
const count = async (tenantId: string, where = 'true') =>
  (await run(tenantId, `select count(*)::int as n from ${TABLE} where ${where}`)).rows[0]?.n;
const insert = (tenantId: string, clientId: string, measure = 'requests') =>
  `insert into ${TABLE} (tenant_id, service_client_id, day, measure, n, updated_at)
   values ('${tenantId}', '${clientId}', '2026-12-22', '${measure}', 1, '2026-12-22T09:00:00Z')`;

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  for (const [s, name, country] of [
    [A, 'A1M12 Usage One', 'AE'],
    [B, 'A1M12 Usage Two', 'IN'],
  ] as const) {
    const tenant = await makeTenant(t.db, name, country);
    s.id = tenant.tenantId;
    s.client = (await registerClient(t.db, tenant)).id;
    await root.query(insert(s.id, s.client));
  }
}, 120_000);
afterAll(async () => t?.dispose());

describe(`A1 coverage: ${TABLE}`, () => {
  it('row security forced, exactly the standard policy, tenant_id NOT NULL', async () => {
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select array_agg(p.polname || ' ' || pg_get_expr(p.polqual, p.polrelid)) from pg_policy p
                where p.polrelid = c.oid) as policies,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c where c.oid = to_regclass($1)`,
      [TABLE],
    );
    expect(r.rows[0]).toEqual({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: ['tenant_isolation (tenant_id = platform.current_tenant_id())'],
      notnull: true,
    });
  });

  it('each tenant sees, changes and deletes its own rows only; without a tenant context nothing is visible', async () => {
    expect(await count(A.id)).toBe(1);
    expect(await count(A.id, `tenant_id = '${B.id}'`)).toBe(0);
    await run(A.id, `update ${TABLE} set n = 99`);
    await run(A.id, `delete from ${TABLE} where service_client_id = '${B.client}'`);
    const b = await root.query(`select n::int as n from ${TABLE} where tenant_id = $1`, [B.id]);
    expect(b.rows).toEqual([{ n: 1 }]);
    const none = await t.db.withPlatform((tx) =>
      sql.raw<{ n: number }>(`select count(*)::int as n from ${TABLE}`).execute(tx.db),
    );
    expect(none.rows[0]?.n).toBe(0);
  });

  it("a row for another tenant, or for another tenant's client, is refused; the own one is accepted", async () => {
    expect(await sqlstate(A.id, insert(B.id, B.client, 'deprecated_calls'))).toBe('42501');
    expect(await sqlstate(A.id, insert(A.id, B.client, 'deprecated_calls'))).toBe('23503');
    expect(await sqlstate(A.id, insert(A.id, A.client, 'deprecated_calls'))).toBe('ok');
  });
});
