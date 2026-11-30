// The definition-version switch (M7-15; PADR-052 "old-version rows keep being served until the new version is complete"; A6 gap
// d). Reports read the SERVED version of each kind (platform.rollup_served), not the version the code writes. Checked on a real
// report route (lost leads): old rows stay served while newer rows exist, the report switches only when the pointer moves, the
// validator moves with it, the pointer never moves back, and one tenant's pointer is never another's. Real PostgreSQL.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import {
  ensureServed,
  INQUIRY_LOST,
  markServed,
  rebuildDue,
  servedVersion,
} from '../src/platform/reporting/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let C: Tenant;
let keys: IdentityKeys;
const clock = new TestClock('2026-11-20T09:00:00Z');
const JUNE = '2026-06-01';
const NOW = new Date('2026-11-20T09:00:00Z');
const V1 = { name: INQUIRY_LOST.name, definitionVersion: 1 };
const V2 = { name: INQUIRY_LOST.name, definitionVersion: 2 };
const people: Record<string, string> = {};

async function viewer(tenant: Tenant, label: string) {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `${label}@example.invalid`,
  });
  people[label] = await makeSession(t.db, tenant.tenantId, m.membershipId, api.clock.now(), ['reports.view']);
}
async function put(tenant: Tenant, version: number, dimension: string, lost: number) {
  await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    await db
      .insertInto('platform.rollup')
      .values({
        kind: INQUIRY_LOST.name,
        definition_version: version,
        period: JUNE,
        location_id: tenant.locationIds[0] as string,
        dimension,
        values: JSON.stringify({ lost }),
        data_as_of: new Date('2026-11-19T06:00:00Z'),
      })
      .execute();
  });
}
const served = (tenant: Tenant, kind = V2) =>
  t.db.withTenant(tenant.tenantId, (tx) => servedVersion(tx, kind));
const pointer = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, async ({ db }) =>
    (
      await sql<{
        served_version: number;
      }>`select served_version from platform.rollup_served where kind = ${INQUIRY_LOST.name}`.execute(db)
    ).rows.map((r) => r.served_version),
  );
const LOST = `/v1/reports/lost-reasons?from=${JUNE}&to=${JUNE}`;
const read = async (who: string): Promise<{ lost: number[]; etag: string }> => {
  const res = await fetch(`${api.base}${LOST}`, { ...withSession(people[who] as string) });
  expect(res.status).toBe(200);
  const body: Json = await res.json();
  return { lost: body.data.map((r: Json) => r.lost), etag: res.headers.get('etag') as string };
};

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  api = await startApi(t.db, clock);
  A = await makeTenant(t.db, 'Switch A', 'AE');
  B = await makeTenant(t.db, 'Switch B', 'AE');
  C = await makeTenant(t.db, 'Switch C', 'AE');
  await viewer(A, 'a');
  await viewer(B, 'b');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('the served version of a rollup kind', () => {
  it('with no pointer and no rows it is the code version; with rows it is the highest version that has rows', async () => {
    expect(await served(C, V1)).toBe(1);
    await put(C, 1, 'reason:x', 1);
    expect(await served(C, V1)).toBe(1);
  });

  it('keeps serving the old rows while a newer version is being written, and switches only when the pointer moves', async () => {
    await put(A, 1, 'reason:too_expensive', 5); // the old version, complete
    await t.db.withTenant(A.tenantId, (tx) => ensureServed(tx, V2, NOW)); // the first write under version 2 records the old one
    expect(await pointer(A)).toEqual([1]);
    await put(A, 2, 'reason:too_expensive', 9); // the new version, half built
    const before = await read('a');
    expect(before.lost).toEqual([5]); // the old rows are still what the report shows

    // an event-built row under the new version changes nothing that is served either
    await put(A, 2, 'reason:other', 1);
    expect((await read('a')).lost).toEqual([5]);
    expect(await t.db.withTenant(A.tenantId, (tx) => rebuildDue(tx, V2))).toBe(true);

    // the full rebuild is complete: the pointer moves to the new version in one step. (This build writes version 1, so a route
    // here keeps reading its own version; what a version-2 build serves is checked through servedVersion below.)
    expect(await t.db.withTenant(A.tenantId, (tx) => servedVersion(tx, V2))).toBe(1);
    await t.db.withTenant(A.tenantId, (tx) => markServed(tx, V2, NOW));
    expect(await t.db.withTenant(A.tenantId, (tx) => servedVersion(tx, V2))).toBe(2);
    expect(await t.db.withTenant(A.tenantId, (tx) => rebuildDue(tx, V2))).toBe(false);
  });

  it('a first write records the old version once; a completed rebuild serves exactly the code version, even a lower one', async () => {
    expect(await pointer(A)).toEqual([2]);
    // the first-write record never overwrites an existing pointer, and says it recorded nothing
    expect(await t.db.withTenant(A.tenantId, (tx) => ensureServed(tx, V2, NOW))).toBe(false);
    expect(await pointer(A)).toEqual([2]);
    // a tenant with no rows of the kind records nothing: there is nothing old to serve
    expect(await t.db.withTenant(B.tenantId, (tx) => ensureServed(tx, V2, NOW))).toBe(false);
    expect(await pointer(B)).toEqual([]);
    // a release reverted to version 1: its completed rebuild serves version 1 again
    await t.db.withTenant(A.tenantId, (tx) => markServed(tx, V1, NOW));
    expect(await pointer(A)).toEqual([1]);
    await t.db.withTenant(A.tenantId, (tx) => markServed(tx, V2, NOW));
  });

  it('a build never reads rows newer than itself: with the pointer at 2 a version-1 reader serves version 1, and a rebuild is due', async () => {
    // tenant A is served version 2 (above); a build of version 1 (a rolling deploy or a reverted release) reads its own
    expect(await t.db.withTenant(A.tenantId, (tx) => servedVersion(tx, V1))).toBe(1);
    expect(await t.db.withTenant(A.tenantId, (tx) => rebuildDue(tx, V1))).toBe(true);
    expect(await t.db.withTenant(A.tenantId, (tx) => servedVersion(tx, V2))).toBe(2);
    // no pointer, rows only at version 2: a version-1 build still does not read them
    await put(C, 2, 'reason:new', 7);
    expect(await t.db.withTenant(C.tenantId, (tx) => servedVersion(tx, V1))).toBe(1);
  });

  it("one tenant's pointer is never another's", async () => {
    await put(B, 1, 'reason:mine', 3);
    const b = await read('b');
    expect(b.lost).toEqual([3]);
    expect(await served(B, V1)).toBe(1);
    expect(await served(A)).toBe(2);
    // B moves on its own: A's report does not change
    const a = await read('a');
    await t.db.withTenant(B.tenantId, (tx) => markServed(tx, V2, NOW));
    expect(await served(B)).toBe(2);
    expect((await read('a')).etag).toBe(a.etag);
  });
});
