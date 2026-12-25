// M16-11a (part 1): what a merge and an erasure do with a person's "yes" or "no" to sharing results (plan 3.4).
//   * merge: a "no" on either side goes to the survivor with the source `merge` and is the survivor's newest record, also when a clock
//     ran ahead; a "yes" goes over only when the survivor has no record; both histories stay; nothing is made up when neither side
//     has a record; an opt-out of marketing messages still carries over (the answer for the survivor is no)
//   * erasure: the person's records, and those of the duplicates merged into them, are deleted by the erasure role; another person's
//     records and another business's stay; nothing is deleted for a person who was not erased; a second run changes nothing
// Real PostgreSQL 18. Synthetic data only; time from the TestClock.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  clearErasedContact,
  confirmMerge,
  contactErasureKind,
  eraseContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import {
  consent,
  ctxOf,
  MINUTE,
  person,
  type Rig,
  rowsOf,
  say,
  stateOf,
  type Tenant,
} from './support/ad-sharing.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const KEYS = fingerprintKeys(randomBytes(32));
const ALL = new Grants(
  [
    'contacts.view',
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
let t: TestDb;
let A: Tenant;
let B: Tenant;
let rig: Rig;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Ad sharing merge A', 'AE');
  B = await makeTenant(t.db, 'Ad sharing merge B', 'AE');
  rig = { t, clock, registry };
}, 90_000);
afterAll(async () => t?.dispose());

const at = (minutes: number) => new Date(clock.now().getTime() + minutes * MINUTE);
async function merge(loser: string, survivor: string) {
  const p = await t.db.withTenant(A.tenantId, (tx) =>
    proposeMerge(ctxOf(rig, tx), { loserId: loser, survivorId: survivor }),
  );
  return t.db.withTenant(A.tenantId, (tx) => confirmMerge(ctxOf(rig, tx), p.id, {}));
}
const choices = async (id: string) => (await rowsOf(rig, A, id)).map((r) => `${r.choice}:${r.source}`);

describe('a merge keeps the "no" in both directions', () => {
  it('the loser said no (older) and the survivor yes (newer): the survivor is no, by a record with the source merge that is its newest; both histories stay', async () => {
    const loser = await person(rig, A, 'Merge Loser No');
    const survivor = await person(rig, A, 'Merge Survivor Yes');
    await say(rig, A, loser.id, 'no', at(-30));
    await say(rig, A, survivor.id, 'yes', at(-10));
    expect(await stateOf(rig, A, survivor.id)).toBe('yes');
    await merge(loser.id, survivor.id);
    expect(await stateOf(rig, A, survivor.id)).toBe('no');
    const rows = await rowsOf(rig, A, survivor.id);
    expect(rows[0]).toMatchObject({ choice: 'no', source: 'merge' });
    expect(rows.map((r) => r.choice).sort()).toEqual(['no', 'yes']);
    // the loser's own history is kept
    expect(await choices(loser.id)).toEqual(['no:staff']);
  });

  it('the survivor said no and the loser a newer yes: the survivor stays no, and the yes does not go over', async () => {
    const loser = await person(rig, A, 'Merge Loser Yes');
    const survivor = await person(rig, A, 'Merge Survivor No');
    await say(rig, A, survivor.id, 'no', at(-30));
    await say(rig, A, loser.id, 'yes', at(-10));
    await merge(loser.id, survivor.id);
    expect(await stateOf(rig, A, survivor.id)).toBe('no');
    expect(await choices(survivor.id)).toEqual(['no:staff']);
    expect(await choices(loser.id)).toEqual(['yes:staff']);
  });

  it('a yes goes over only when the survivor has no record; a survivor with a record of its own keeps it', async () => {
    const loser = await person(rig, A, 'Merge Loser Carries Yes');
    const empty = await person(rig, A, 'Merge Empty Survivor');
    await say(rig, A, loser.id, 'yes', at(-20));
    await merge(loser.id, empty.id);
    expect(await stateOf(rig, A, empty.id)).toBe('yes');
    expect(await choices(empty.id)).toEqual(['yes:merge']);

    const loser2 = await person(rig, A, 'Merge Loser Second Yes');
    const old = await person(rig, A, 'Merge Survivor Old Yes');
    await say(rig, A, old.id, 'yes', at(-40));
    await say(rig, A, loser2.id, 'yes', at(-20));
    await merge(loser2.id, old.id);
    expect(await choices(old.id)).toEqual(['yes:staff']);
  });

  it('both said no: still no; and a survivor whose clock ran ahead (a yes in the future) is still made no by the carried no', async () => {
    const loser = await person(rig, A, 'Merge Both No L');
    const survivor = await person(rig, A, 'Merge Both No S');
    await say(rig, A, loser.id, 'no', at(-5));
    await say(rig, A, survivor.id, 'no', at(-50));
    await merge(loser.id, survivor.id);
    expect(await stateOf(rig, A, survivor.id)).toBe('no');

    const l2 = await person(rig, A, 'Merge Ahead L');
    const s2 = await person(rig, A, 'Merge Ahead S');
    await say(rig, A, l2.id, 'no', at(-5));
    await say(rig, A, s2.id, 'yes', at(120)); // two hours ahead of the clock
    await merge(l2.id, s2.id);
    expect(await stateOf(rig, A, s2.id)).toBe('no');
  });

  it('nothing is made up: two people with no record have none after the merge', async () => {
    const loser = await person(rig, A, 'Merge Nothing L');
    const survivor = await person(rig, A, 'Merge Nothing S');
    await merge(loser.id, survivor.id);
    expect(await rowsOf(rig, A, survivor.id)).toEqual([]);
    expect(await stateOf(rig, A, survivor.id)).toBe('none');
  });

  it('an opt-out of marketing messages of the loser still stops the survivor after the merge', async () => {
    const loser = await person(rig, A, 'Merge Marketing L', { phone: true });
    const survivor = await person(rig, A, 'Merge Marketing S');
    await consent(rig, A, {
      pointId: loser.phoneId as string,
      contactId: loser.id,
      channel: 'whatsapp',
      kind: 'opt_out',
    });
    await merge(loser.id, survivor.id);
    expect(await stateOf(rig, A, survivor.id)).toBe('no');
  });

  it('only the survivor changes: another person of the business and a person of another business keep their rows', async () => {
    const loser = await person(rig, A, 'Merge Scope L');
    const survivor = await person(rig, A, 'Merge Scope S');
    const bystander = await person(rig, A, 'Merge Scope Bystander');
    const elsewhere = await person(rig, B, 'Merge Scope Other Business');
    await say(rig, A, loser.id, 'no', at(-9));
    await say(rig, A, bystander.id, 'yes', at(-9));
    await say(rig, B, elsewhere.id, 'yes', at(-9));
    await merge(loser.id, survivor.id);
    expect(await choices(bystander.id)).toEqual(['yes:staff']);
    expect(await stateOf(rig, B, elsewhere.id)).toBe('yes');
    expect(await rowsOf(rig, B, elsewhere.id)).toHaveLength(1);
  });
});

describe('an erasure removes the records', () => {
  const drain = async () => {
    for (let i = 0; i < 20; i++)
      if (
        (
          await new WorkerPool(t.db, registry, clock, {
            pool: 'd',
            workerId: 'ad-erase',
            concurrency: 2,
          }).runOnce()
        ).length === 0
      )
        return;
  };
  const erase = (id: string) =>
    t.db.withTenant(A.tenantId, (tx) => eraseContact(ctxOf(rig, tx), id, { keys: KEYS, grants: ALL }));

  it("deletes the person's records and those of a duplicate merged into them; the bystander's and another business's stay; a second run changes nothing", async () => {
    const victim = await person(rig, A, 'Erase Victim');
    const dup = await person(rig, A, 'Erase Duplicate');
    const bystander = await person(rig, A, 'Erase Bystander');
    const elsewhere = await person(rig, B, 'Erase Other Business');
    await say(rig, A, victim.id, 'no', at(-30));
    await say(rig, A, victim.id, 'yes', at(-20));
    await say(rig, A, dup.id, 'no', at(-25));
    await say(rig, A, bystander.id, 'no', at(-25));
    await say(rig, B, elsewhere.id, 'no', at(-25));
    await merge(dup.id, victim.id); // the survivor gets a record of source merge, the duplicate keeps its own
    expect((await rowsOf(rig, A, victim.id)).length, 'planted: rows to delete').toBeGreaterThanOrEqual(3);
    expect(await rowsOf(rig, A, dup.id)).toHaveLength(1);

    await erase(victim.id);
    await drain();
    expect(await rowsOf(rig, A, victim.id)).toEqual([]);
    expect(await rowsOf(rig, A, dup.id)).toEqual([]);
    expect(await choices(bystander.id)).toEqual(['no:staff']);
    expect(await rowsOf(rig, B, elsewhere.id)).toHaveLength(1);
    expect(await stateOf(rig, A, victim.id)).toBe('no');
    // idempotent
    expect(await clearErasedContact(t.db, A.tenantId, victim.id)).toBe('done');
    expect(await choices(bystander.id)).toEqual(['no:staff']);
  });

  it('nothing is deleted for a person who was not erased: asking the erasure role to clear them removes nothing', async () => {
    const p = await person(rig, A, 'Erase Not Erased');
    await say(rig, A, p.id, 'no');
    expect(await clearErasedContact(t.db, A.tenantId, p.id)).toBe('not_in_ledger');
    expect(await rowsOf(rig, A, p.id)).toHaveLength(1);
  });

  it("the erasure of business A cannot delete B's records, even for an id of B", async () => {
    const theirs = await person(rig, B, 'Erase Cross Business');
    await say(rig, B, theirs.id, 'no');
    expect(await clearErasedContact(t.db, A.tenantId, theirs.id)).toBe('not_in_ledger');
    expect(await rowsOf(rig, B, theirs.id)).toHaveLength(1);
  });
});
