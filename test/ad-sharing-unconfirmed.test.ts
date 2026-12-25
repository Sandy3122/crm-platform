// M16-11a (part 1, audit): a "yes" that came from a form AFTER a "no" (or a STOP) of the person is kept, but unconfirmed: the row has
// `confirmed = false`, and such a row never decides anything. Only staff turn it into a "yes", by recording a normal "yes".
//   * state: an unconfirmed "yes" is never the answer, also when it is the newest row of all, and never beats a "no", a STOP or a tie
//   * merge, in both directions: it is not carried as a "yes" and does not hide the "no" that decides
//   * staff confirm with a normal "yes": only then the state changes; the unconfirmed row stays as it was
//   * the database refuses an unconfirmed "no": only a "yes" can be unconfirmed
// (the form paths are in ad-sharing-stranger.test.ts and ad-sharing-webhook.test.ts, the move, export and restore in
// ad-sharing-restore.test.ts, the history in the answer of the route in ad-sharing-api.test.ts)
// Real PostgreSQL 18. Synthetic data only; time from the TestClock.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordAdSharing } from '../src/modules/contact/ad-sharing.ts';
import { confirmMerge, proposeMerge } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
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
  unconfirmedOf,
} from './support/ad-sharing.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
let t: TestDb;
let A: Tenant;
let rig: Rig;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  A = await makeTenant(t.db, 'Ad sharing unconfirmed A', 'AE');
  rig = { t, clock, registry };
}, 90_000);
afterAll(async () => t?.dispose());

const minutes = (n: number) => new Date(clock.now().getTime() + n * MINUTE);
const merge = (loser: string, survivor: string) =>
  t.db.withTenant(A.tenantId, async (tx) => {
    const r = await proposeMerge(ctxOf(rig, tx), { loserId: loser, survivorId: survivor });
    await confirmMerge(ctxOf(rig, tx), r.id, {});
  });

describe('an unconfirmed "yes" never decides', () => {
  it('alone: none, never yes; after a "no", also when it is the newest row of all: no; at the same moment as the "no": no', async () => {
    const alone = await person(rig, A, 'Unconfirmed Alone');
    await say(rig, A, alone.id, 'yes', minutes(-5), { confirmed: false });
    expect(await unconfirmedOf(rig, A, alone.id)).toHaveLength(1);
    expect(await stateOf(rig, A, alone.id), 'planted: the row is there').toBe('none');

    const over = await person(rig, A, 'Unconfirmed Over No');
    await say(rig, A, over.id, 'no', minutes(-10));
    await say(rig, A, over.id, 'yes', minutes(-1), { confirmed: false });
    expect((await rowsOf(rig, A, over.id))[0]?.choice, 'planted: the newest row of all is the "yes"').toBe(
      'yes',
    );
    expect(await stateOf(rig, A, over.id)).toBe('no');

    const tie = await person(rig, A, 'Unconfirmed Tie');
    const at = minutes(-3);
    await say(rig, A, tie.id, 'no', at);
    await say(rig, A, tie.id, 'yes', at, { confirmed: false });
    expect(await stateOf(rig, A, tie.id)).toBe('no');
  });

  it('a confirmed "yes" before it stays the answer (yes), and a STOP stays no whatever it says', async () => {
    const had = await person(rig, A, 'Unconfirmed Had Yes');
    await say(rig, A, had.id, 'yes', minutes(-20));
    await say(rig, A, had.id, 'yes', minutes(-1), { confirmed: false });
    expect(await stateOf(rig, A, had.id)).toBe('yes');

    const stop = await person(rig, A, 'Unconfirmed Stop', { phone: true });
    await consent(rig, A, {
      pointId: stop.phoneId as string,
      contactId: stop.id,
      channel: 'whatsapp',
      kind: 'opt_out',
    });
    clock.advance(MINUTE);
    await say(rig, A, stop.id, 'yes', clock.now(), { confirmed: false });
    expect(await stateOf(rig, A, stop.id)).toBe('no');
  });

  it('staff confirm with a normal "yes": only then the state changes, and the unconfirmed row stays as it was', async () => {
    const p = await person(rig, A, 'Unconfirmed Staff');
    await say(rig, A, p.id, 'no', minutes(-30));
    const stranger = await say(rig, A, p.id, 'yes', minutes(-20), {
      confirmed: false,
      source: 'meta_lead_form',
    });
    expect(await stateOf(rig, A, p.id)).toBe('no');
    clock.advance(MINUTE);
    const r = await t.db.withTenant(A.tenantId, (tx) =>
      recordAdSharing(ctxOf(rig, tx), { contactId: p.id, choice: 'yes', source: 'staff' }),
    );
    expect(r.confirmed).toBe(true);
    expect(await stateOf(rig, A, p.id)).toBe('yes');
    expect(await unconfirmedOf(rig, A, p.id), "the stranger's row is still unconfirmed").toEqual([stranger]);
    // and a "no" after that is the answer again
    clock.advance(MINUTE);
    await t.db.withTenant(A.tenantId, (tx) =>
      recordAdSharing(ctxOf(rig, tx), { contactId: p.id, choice: 'no', source: 'staff' }),
    );
    expect(await stateOf(rig, A, p.id)).toBe('no');
  });
});

describe('the database refuses an unconfirmed "no"', () => {
  it('only a "yes" can be unconfirmed: an unconfirmed "no" is refused by a check, an unconfirmed "yes" is kept', async () => {
    const p = await person(rig, A, 'Unconfirmed Check');
    await expect(say(rig, A, p.id, 'no', minutes(-1), { confirmed: false })).rejects.toMatchObject({
      code: '23514',
    });
    expect(await rowsOf(rig, A, p.id)).toEqual([]);
    await say(rig, A, p.id, 'yes', minutes(-1), { confirmed: false });
    expect(await rowsOf(rig, A, p.id)).toHaveLength(1);
  });
});

describe('a merge, in both directions, does not take an unconfirmed "yes" for an answer', () => {
  for (const [name, direction] of [
    ['the person with the unconfirmed "yes" is the loser', 'loser'],
    ['the person with the unconfirmed "yes" is the survivor', 'survivor'],
  ] as const) {
    it(`${name}: the answer of the other person's "no" stays, and nothing becomes "yes"`, async () => {
      const unsure = await person(rig, A, `Unconfirmed Merge ${direction} Unsure`);
      const sure = await person(rig, A, `Unconfirmed Merge ${direction} Sure`);
      await say(rig, A, sure.id, 'no', minutes(-30));
      await say(rig, A, unsure.id, 'yes', minutes(-10), { confirmed: false });
      const [loser, survivor] = direction === 'loser' ? [unsure, sure] : [sure, unsure];
      await merge(loser.id, survivor.id);
      expect(await stateOf(rig, A, survivor.id), 'the "no" of the other person decides').toBe('no');
      expect(
        (await rowsOf(rig, A, survivor.id)).filter((r) => r.choice === 'yes' && r.source === 'merge'),
      ).toEqual([]);
    });

    it(`${name}: with a "no" of their own newer than the other's and an unconfirmed "yes" newest of all, the survivor is still no`, async () => {
      const unsure = await person(rig, A, `Unconfirmed Merge Own ${direction} Unsure`);
      const other = await person(rig, A, `Unconfirmed Merge Own ${direction} Other`);
      await say(rig, A, unsure.id, 'no', minutes(-30));
      await say(rig, A, unsure.id, 'yes', minutes(-5), { confirmed: false });
      const [loser, survivor] = direction === 'loser' ? [unsure, other] : [other, unsure];
      await merge(loser.id, survivor.id);
      expect(await stateOf(rig, A, survivor.id)).toBe('no');
    });
  }

  it('an unconfirmed "yes" alone on the loser is not carried over as a "yes" to a survivor with no record', async () => {
    const loser = await person(rig, A, 'Unconfirmed Merge Alone Loser');
    const survivor = await person(rig, A, 'Unconfirmed Merge Alone Survivor');
    await say(rig, A, loser.id, 'yes', minutes(-5), { confirmed: false });
    await merge(loser.id, survivor.id);
    expect(await stateOf(rig, A, survivor.id)).not.toBe('yes');
    const unsure = new Set(await unconfirmedOf(rig, A, survivor.id));
    expect(
      (await rowsOf(rig, A, survivor.id)).filter((r) => r.choice === 'yes' && !unsure.has(r.id)),
      'no confirmed "yes" was made',
    ).toEqual([]);
  });
});
