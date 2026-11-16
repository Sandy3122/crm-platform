// M8-04: the Contact search rebuild. Rows of another pack or engine version (or missing rows) of live Contacts are
// rewritten through the one indexer, in batches, by `contact.search_rebuild`; the worker's hourly check enqueues it only
// when a stale row exists, never twice; a second run changes nothing; another tenant is never touched.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CONTACT_SEARCH_REBUILD_KIND,
  type ContactCtx,
  contactSearchRebuildKind,
  createContact,
  ensureContactSearchCurrent,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { INDEX_VERSION } from '../src/platform/search/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;
const clock = new TestClock('2026-11-16T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
registry.register(contactSearchRebuildKind({ batchSize: 3 }));

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
const ctx = (tx: Tx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
  origin: 'user',
});
const person = (tenant: T, name: string) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    createContact(ctx(tx), { name, locationId: tenant.locationIds[0] as string }),
  );
const rows = (tenant: T) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.search_entry')
      .select(['record_id', 'index_version', 'name_text', 'updated_at'])
      .where('entity_type', '=', 'contact')
      .orderBy('record_id')
      .execute(),
  );
const ensure = (tenant: T) =>
  t.db.withTenant(tenant.tenantId, (tx) => ensureContactSearchCurrent(tx, registry, clock, uuidv7()));
const items = (tenant: T) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['state'])
      .where('kind', '=', CONTACT_SEARCH_REBUILD_KIND)
      .execute(),
  );
const drain = async () => {
  for (let i = 0; i < 30; i++) {
    const ran = await new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'rebuild',
      concurrency: 1,
    }).runOnce();
    if (ran.length === 0) {
      clock.advance(2_000); // the next batch is due one second later
      const again = await new WorkerPool(t.db, registry, clock, {
        pool: 'd',
        workerId: 'rebuild',
        concurrency: 1,
      }).runOnce();
      if (again.length === 0) return;
    }
  }
};
const ids: string[] = [];

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Rebuild A', 'AE');
  B = await makeTenant(t.db, 'Rebuild B', 'IN');
  for (const n of [
    'Rebuilda One',
    'Rebuilda Two',
    'Rebuilda Three',
    'Rebuilda Four',
    'Rebuilda Five',
    'Rebuilda Six',
    'Rebuilda Seven',
  ])
    ids.push((await person(A, n)).id);
  await person(B, 'Otherbee Stale');
});
afterAll(async () => t?.dispose());

describe('contact.search_rebuild', () => {
  it('fresh rows carry the build index version, and the hourly check enqueues nothing', async () => {
    for (const r of await rows(A)) expect(r.index_version).toBe(INDEX_VERSION);
    expect(await ensure(A)).toBe(false);
    expect(await items(A)).toEqual([]);
  });

  it('stale and missing rows are rewritten in batches; the check never enqueues twice', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      await tx.db
        .updateTable('platform.search_entry')
        .set({ index_version: 'engine@old' })
        .where('record_id', 'in', ids.slice(0, 5))
        .execute();
      await tx.db
        .deleteFrom('platform.search_entry')
        .where('record_id', '=', ids[6] as string)
        .execute();
    });
    await t.db.withTenant(B.tenantId, (tx) =>
      tx.db.updateTable('platform.search_entry').set({ index_version: '' }).execute(),
    );
    expect(await ensure(A)).toBe(true);
    expect(await ensure(A)).toBe(true); // still stale: asks again, but the waiting item is not duplicated
    expect(await items(A)).toHaveLength(1);

    await drain();
    const after = await rows(A);
    expect(after).toHaveLength(7);
    for (const r of after) {
      expect(r.index_version).toBe(INDEX_VERSION);
      expect(r.name_text).toContain('rebuilda');
    }
    expect((await items(A)).map((i) => i.state)).toEqual(['done']);
    // the other tenant's stale row is untouched by tenant A's rebuild
    expect((await rows(B)).map((r) => r.index_version)).toEqual(['']);
  });

  it('a second run finds nothing stale and writes nothing', async () => {
    const before = await rows(A);
    expect(await ensure(A)).toBe(false);
    await drain();
    expect(await rows(A)).toEqual(before);
  });
});
