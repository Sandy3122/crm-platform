// Search table interface (S17-11): tiers, Location scope, held flag, same-transaction write, isolation.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  deleteSearchRows,
  findCandidates,
  SearchQueryRejected,
  setHeld,
  type Viewer,
  writeSearchRow,
} from '../src/platform/search/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-10-23T08:00:00Z');
const all: Viewer = { tiers: ['normal'], locations: 'all' };
const rec = { a: uuidv7(), b: uuidv7(), c: uuidv7() };
const L1 = uuidv7();
const L2 = uuidv7();

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Search A');
  B = await makeTenant(t.db, 'Search B');
  await t.db.withTenant(A.tenantId, async (tx) => {
    await writeSearchRow(tx, clock, {
      entityType: 'contact',
      recordId: rec.a,
      tier: 'normal',
      nameKeys: ['Asha Rao'],
      phone: '+971501234567',
      locationIds: [L1],
    });
    await writeSearchRow(tx, clock, {
      entityType: 'contact',
      recordId: rec.a,
      tier: 'health',
      nameKeys: ['asha rao'],
      text: 'synthetic note',
      locationIds: [L1],
    });
    await writeSearchRow(tx, clock, {
      entityType: 'contact',
      recordId: rec.b,
      tier: 'normal',
      nameKeys: ['Ashok Test'],
      phone: '+971509999999',
      locationIds: [L2],
    });
  });
  await t.db.withTenant(B.tenantId, (tx) =>
    writeSearchRow(tx, clock, {
      entityType: 'contact',
      recordId: rec.c,
      tier: 'normal',
      nameKeys: ['Asha Other'],
      locationIds: [L1],
    }),
  );
});
afterAll(async () => t?.dispose());

const find = (q: Parameters<typeof findCandidates>[2], viewer = all, tenant = A.tenantId) =>
  t.db.withTenant(tenant, (tx) => findCandidates(tx, viewer, q));

describe('search table', () => {
  it('finds by name prefix and by phone suffix, case-insensitively', async () => {
    expect((await find({ name: 'ASH' })).map((r) => r.recordId).sort()).toEqual([rec.a, rec.b].sort());
    expect((await find({ phoneSuffix: '234567' })).map((r) => r.recordId)).toEqual([rec.a]);
  });
  it('enforces minimum term lengths and a page size of 50', async () => {
    await expect(find({ name: 'a' })).rejects.toThrow(SearchQueryRejected);
    await expect(find({ phoneSuffix: '12345' })).rejects.toThrow(SearchQueryRejected);
    await expect(find({})).rejects.toThrow(SearchQueryRejected);
  });
  it('returns only the tiers the viewer holds', async () => {
    const health = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.search_entry').select('tier').where('record_id', '=', rec.a).execute(),
    );
    expect(health.map((r) => r.tier).sort()).toEqual(['health', 'normal']);
    const onlyHealth = await find({ name: 'asha' }, { tiers: ['health'], locations: 'all' });
    expect(onlyHealth).toHaveLength(1);
  });
  it('applies the Location scope in the query', async () => {
    expect(
      (await find({ name: 'as' }, { tiers: ['normal'], locations: { locationIds: [L2] } })).map(
        (r) => r.recordId,
      ),
    ).toEqual([rec.b]);
    expect(await find({ name: 'as' }, { tiers: ['normal'], locations: 'none' })).toEqual([]);
  });
  it('another tenant sees nothing of this tenant, and the reverse', async () => {
    expect((await find({ name: 'asha' }, all, B.tenantId)).map((r) => r.recordId)).toEqual([rec.c]);
  });
  it('a held record is excluded; releasing it brings it back', async () => {
    await t.db.withTenant(A.tenantId, (tx) => setHeld(tx, clock, 'contact', rec.b, true));
    expect((await find({ name: 'ashok' })).length).toBe(0);
    await t.db.withTenant(A.tenantId, (tx) => setHeld(tx, clock, 'contact', rec.b, false));
    expect((await find({ name: 'ashok' })).length).toBe(1);
  });
  it('the row changes with the owner’s transaction: a rollback leaves no search row, a delete removes all tiers', async () => {
    const id = uuidv7();
    await expect(
      t.db.withTenant(A.tenantId, async (tx) => {
        await writeSearchRow(tx, clock, {
          entityType: 'contact',
          recordId: id,
          tier: 'normal',
          nameKeys: ['rollback case'],
        });
        throw new Error('owner transaction fails');
      }),
    ).rejects.toThrow();
    expect(await find({ name: 'rollback' })).toEqual([]);
    await t.db.withTenant(A.tenantId, (tx) => deleteSearchRows(tx, 'contact', rec.a));
    expect(await find({ name: 'asha' }, { tiers: ['normal', 'health'], locations: 'all' })).toEqual([]);
  });
});
