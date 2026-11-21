// The worker arms its per-tenant jobs (the nightly reporting rebuild, the inactivity sweep, the messaging checks) by
// listing the tenants. The application role sees only the row of the tenant it is acting for, so without a tenant
// context it sees NONE (tenant_self policy): listing tenants through `withPlatform` silently arms nothing. The one
// right way is the dispatcher role (`runnableTenantIds`). This test pins both facts, so nobody lists tenants the old
// way again.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runnableTenantIds } from '../src/platform/tenancy/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Listing A', 'AE');
  B = await makeTenant(t.db, 'Listing B', 'IN');
});
afterAll(async () => t?.dispose());

describe('listing the tenants for the worker', () => {
  it('the application role without a tenant context sees no tenant (why the old listing armed nothing)', async () => {
    const rows = await t.db.withPlatform(({ db: d }) =>
      d.selectFrom('platform.tenant').select('id').execute(),
    );
    expect(rows).toEqual([]);
  });

  it('the dispatcher listing sees every active tenant, ids only', async () => {
    const ids = await runnableTenantIds(t.db);
    expect(ids).toEqual(expect.arrayContaining([A.tenantId, B.tenantId]));
  });

  it('the worker code lists tenants only through runnableTenantIds, never through withPlatform', () => {
    for (const file of ['src/platform/runtime/index.ts', 'src/app/worker.ts']) {
      const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
      expect(text, file).toContain('runnableTenantIds(');
      expect(text, file).not.toMatch(
        /withPlatform\([^)]*\)\s*=>[\s\S]{0,80}selectFrom\('platform\.tenant'\)/,
      );
    }
  });
});
