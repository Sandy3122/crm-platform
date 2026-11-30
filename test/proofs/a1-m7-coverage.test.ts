// Proof A1, M7 coverage (M7-15; claude/14 section 2a; PADR-003, 019, 052): the table platform.rollup_served (which definition
// version of each report a tenant is served from) never crosses tenants. Two tenants hold different pointers for the SAME
// kind, so a leak would show as a changed answer. Cases: tenant B cannot read, change or create A's pointer; the platform
// context sees no tenant rows; the served version a reader resolves for B ignores A's pointer. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { markServed, servedVersion } from '../../src/platform/reporting/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let A: Tenant;
let B: Tenant;
const NOW = new Date('2026-11-20T09:00:00Z');
const KIND = { name: 'inquiry_lost', definitionVersion: 3 };

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'A1 M7 A', 'AE');
  B = await makeTenant(t.db, 'A1 M7 B', 'AE');
  await t.db.withTenant(A.tenantId, (tx) => markServed(tx, KIND, NOW)); // A is served version 3
  await t.db.withTenant(B.tenantId, (tx) => markServed(tx, { ...KIND, definitionVersion: 2 }, NOW)); // B version 2
});
afterAll(async () => t?.dispose());

const rowsOf = (tenant: Tenant) =>
  t.db.withTenant(
    tenant.tenantId,
    async ({ db }) =>
      (
        await sql<{
          tenant_id: string;
          served_version: number;
        }>`select tenant_id, served_version from platform.rollup_served`.execute(db)
      ).rows,
  );

describe('platform.rollup_served', () => {
  it("each tenant sees only its own pointer, and a pointer is not another's", async () => {
    expect(await rowsOf(A)).toEqual([{ tenant_id: A.tenantId, served_version: 3 }]);
    expect(await rowsOf(B)).toEqual([{ tenant_id: B.tenantId, served_version: 2 }]);
    expect(await t.db.withTenant(B.tenantId, (tx) => servedVersion(tx, KIND))).toBe(2);
  });

  it("tenant B cannot change A's pointer", async () => {
    const changed = await t.db.withTenant(B.tenantId, async ({ db }) =>
      sql`update platform.rollup_served set served_version = 99 where tenant_id = ${A.tenantId}`.execute(db),
    );
    expect(Number(changed.numAffectedRows ?? 0)).toBe(0);
    expect(await rowsOf(A)).toEqual([{ tenant_id: A.tenantId, served_version: 3 }]);
  });

  it('tenant B cannot create a pointer for A (the policy refuses the insert)', async () => {
    await expect(
      t.db.withTenant(B.tenantId, async ({ db }) =>
        sql`insert into platform.rollup_served (tenant_id, kind, served_version, switched_at)
            values (${A.tenantId}, 'funnel_activity', 1, ${NOW})`.execute(db),
      ),
    ).rejects.toThrow();
    expect((await rowsOf(A)).map((r) => r.served_version)).toEqual([3]);
  });

  it('the platform context sees no tenant rows', async () => {
    const seen = await t.db.withPlatform(
      async ({ db }) => (await sql`select 1 from platform.rollup_served`.execute(db)).rows.length,
    );
    expect(seen).toBe(0);
  });
});
