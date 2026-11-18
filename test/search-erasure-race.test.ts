// Milestone review M3 (M8): a search rebuild and an erasure that run at the same moment never leave the erased
// person's search rows behind. The indexer reads the Contact row FOR SHARE, so it waits for the erasure's commit and
// then sees the erased status. Run many times, in both orders, to rule out luck (tests-and-proofs rule).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  contactErasureKind,
  createContact,
  eraseContact,
} from '../src/modules/contact/index.ts';
import { indexContact } from '../src/modules/contact/search-index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-11-18T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const keys = fingerprintKeys(randomBytes(32));
const ALL = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
    permission,
    scope: { type: 'tenant' as const },
  })),
);
type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
const ctx = (tx: Tx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
  origin: 'user',
});
const searchRows = (id: string) =>
  t.db.withTenant(A.tenantId, (tx) =>
    tx.db.selectFrom('platform.search_entry').select('record_id').where('record_id', '=', id).execute(),
  );
const rebuildOne = (id: string) => t.db.withTenant(A.tenantId, (tx) => indexContact(tx, clock, id));
const runErasureWork = async () => {
  const pool = new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'race', concurrency: 2 });
  for (let i = 0; i < 10; i++) if ((await pool.runOnce()).length === 0) return;
};

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Race A', 'AE');
  registry.register(contactErasureKind(t.db));
});
afterAll(async () => t?.dispose());

describe('a rebuild racing an erasure', () => {
  // The bad order: the rebuild has read the live Contact and written its rows, and its transaction is still open when
  // the erasure decision runs. Without the FOR SHARE read the erasure finishes at once, deletes nothing the rebuild has
  // not committed, and the rebuild then commits the erased person's rows. With it the erasure waits for the rebuild.
  it('leaves no search row of an erased Contact (rebuild open while the erasure decision runs, 6 rounds)', async () => {
    for (let round = 0; round < 6; round++) {
      const c = await t.db.withTenant(A.tenantId, (tx) =>
        createContact(ctx(tx), { name: `Racer${round}`, locationId: A.locationIds[0] as string }),
      );
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let indexed!: () => void;
      const wrote = new Promise<void>((r) => (indexed = r));
      const rebuild = t.db.withTenant(A.tenantId, async (tx) => {
        await indexContact(tx, clock, c.id);
        indexed();
        await gate; // the transaction stays open
      });
      await wrote;
      const work = t.db.withTenant(A.tenantId, (tx) => eraseContact(ctx(tx), c.id, { keys, grants: ALL }));
      await new Promise((r) => setTimeout(r, 400)); // the erasure runs now (or waits for the rebuild's lock)
      release();
      await Promise.all([rebuild, work]);
      await runErasureWork();
      expect(await searchRows(c.id), `round ${round}`).toEqual([]);
    }
  });

  it('three rebuilds and the erasure at the same moment leave nothing (6 rounds)', async () => {
    for (let round = 0; round < 6; round++) {
      const c = await t.db.withTenant(A.tenantId, (tx) =>
        createContact(ctx(tx), { name: `Racer${round}b`, locationId: A.locationIds[0] as string }),
      );
      const erasure = t.db.withTenant(A.tenantId, (tx) => eraseContact(ctx(tx), c.id, { keys, grants: ALL }));
      await Promise.all([rebuildOne(c.id), rebuildOne(c.id), rebuildOne(c.id), erasure]);
      await runErasureWork();
      expect(await searchRows(c.id), `round ${round}`).toEqual([]);
    }
  });
});
