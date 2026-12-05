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

  // The pointer is only the FIRST of three answers: with no pointer the code falls back to the highest definition
  // version that HAS rollup rows, and only then to its own version. That fallback reads platform.rollup, so it needs
  // its own isolation case (isolation-auditor, 2026-12-05): A's rows must not change the version B is served.
  //
  // Both builds ask as version 9, ABOVE A's rows. That matters: servedVersion caps its answer at the asking build's
  // own version, so if B asked as version 1 the cap alone would return 1 and the case could not fail whether the
  // fallback leaked or not. Asking as 9 makes a leak visible - B would be dragged down to A's 7.
  it("with no pointer, B's fallback ignores another tenant's rollup rows", async () => {
    const KIND9 = { name: 'funnel_activity', definitionVersion: 9 };
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`insert into platform.rollup
                  (kind, definition_version, period, location_id, values, data_as_of)
                values (${KIND9.name}, 7, '2026-11-01', ${A.locationIds[0] as string}, '{}'::jsonb, ${NOW})`.execute(
        db,
      );
    });
    // neither tenant has a pointer for this kind: A falls back to its own rows, B has none and keeps the code's version
    expect(await t.db.withTenant(A.tenantId, (tx) => servedVersion(tx, KIND9))).toBe(7);
    expect(await t.db.withTenant(B.tenantId, (tx) => servedVersion(tx, KIND9))).toBe(9);
  });

  it('the platform context sees no tenant rows', async () => {
    const seen = await t.db.withPlatform(
      async ({ db }) => (await sql`select 1 from platform.rollup_served`.execute(db)).rows.length,
    );
    expect(seen).toBe(0);
  });
});
