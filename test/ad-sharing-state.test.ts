// M16-11a (part 1): the one answer to "may this person's results be shared with an ad platform?" (plan .local/m16-plans/m16-11-12a-plan.md,
// section 3.2, and the criteria of M16-11a in docs/build/TASKS-M16.md). Written from the criteria, not from the code.
//   * no record: `none` (the person may be shared); a "no" stops; a "yes" is kept; the newest own record decides, and at the same
//     moment the "no" wins, whichever of the two was written first
//   * an opt-out from marketing messages on ANY channel stops it too, also on a number nobody owns or shares with others; a message
//     opt-in is never a "yes"; an opt-out of transactional messages does not count
//   * a "no" never disappears silently: when the phone or e-mail with a STOP is removed or goes to another person, a record of the
//     source `point_removed` keeps the person at "no" (a newer "yes" of their own then wins); a person without a STOP gets none, and an
//     erasure makes none; the same for an opt-out of the number itself
//   * an inactive person (merged, erased) is "no"; a database fault is thrown, never read as "none"
//   * two sides at the same moment: the answer is still "no"
// Real PostgreSQL 18. Synthetic data only; time from the TestClock.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adSharingState, adSharingStatus } from '../src/modules/contact/ad-sharing.ts';
import {
  addContactPoint,
  confirmMerge,
  contactErasureKind,
  eraseContact,
  placeContactHold,
  proposeMerge,
  releaseContactHold,
  removeContactPoint,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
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
let t: TestDb;
let A: Tenant;
let B: Tenant;
let rig: Rig;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Ad sharing state A', 'AE');
  B = await makeTenant(t.db, 'Ad sharing state B', 'AE');
  rig = { t, clock, registry };
}, 90_000);
afterAll(async () => t?.dispose());

let tieSeq = 0;
const reasonOf = (id: string) => t.db.withTenant(A.tenantId, (tx) => adSharingStatus(tx, id));
const minutes = (n: number) => new Date(clock.now().getTime() + n * MINUTE);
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

describe('no record, "no" and "yes"', () => {
  it('a person without any record may be shared: the answer is none; a person with a "no" never is, and another person is not touched', async () => {
    const open = await person(rig, A, 'Ad State Open');
    const closed = await person(rig, A, 'Ad State Closed');
    expect(await stateOf(rig, A, open.id)).toBe('none');
    await say(rig, A, closed.id, 'no');
    expect(await stateOf(rig, A, closed.id)).toBe('no');
    // planted: the answer is not the same for everybody
    expect(await stateOf(rig, A, open.id)).toBe('none');
  });

  it('a "yes" is kept: the answer is yes', async () => {
    const p = await person(rig, A, 'Ad State Yes');
    await say(rig, A, p.id, 'yes');
    expect(await stateOf(rig, A, p.id)).toBe('yes');
  });

  it('the newest own record decides: no, then a later yes is yes; yes, then a later no is no; the older rows stay', async () => {
    const p = await person(rig, A, 'Ad State Order');
    await say(rig, A, p.id, 'no', minutes(-30));
    await say(rig, A, p.id, 'yes', minutes(-10));
    expect(await stateOf(rig, A, p.id)).toBe('yes');
    await say(rig, A, p.id, 'no', minutes(-5));
    expect(await stateOf(rig, A, p.id)).toBe('no');
    await say(rig, A, p.id, 'yes', minutes(-1));
    expect(await stateOf(rig, A, p.id)).toBe('yes');
    expect((await rowsOf(rig, A, p.id)).map((r) => r.choice)).toEqual(['yes', 'no', 'yes', 'no']);
  });

  it('a "no" of an older day does not beat a newer "yes"', async () => {
    const p = await person(rig, A, 'Ad State Dates');
    await say(rig, A, p.id, 'no', minutes(-60 * 24 * 40));
    await say(rig, A, p.id, 'yes', minutes(-60 * 24 * 39));
    expect(await stateOf(rig, A, p.id)).toBe('yes');
  });

  it('at the same moment the "no" wins, whichever was written first and whichever id is larger', async () => {
    const at = minutes(-3);
    for (const order of ['yes first', 'no first'] as const)
      for (const smallerIdIsNo of [true, false]) {
        const p = await person(rig, A, `Ad State Tie ${order} ${smallerIdIsNo}`);
        // ids that sort before and after every other id, a different pair for every person
        const n = String(++tieSeq).padStart(12, '0');
        const [lo, hi] = [`00000000-0000-7000-8000-${n}`, `ffffffff-ffff-7fff-8fff-${n}`];
        const noId = smallerIdIsNo ? lo : hi;
        const yesId = smallerIdIsNo ? hi : lo;
        if (order === 'yes first') {
          await say(rig, A, p.id, 'yes', at, { id: yesId });
          await say(rig, A, p.id, 'no', at, { id: noId });
        } else {
          await say(rig, A, p.id, 'no', at, { id: noId });
          await say(rig, A, p.id, 'yes', at, { id: yesId });
        }
        expect(await stateOf(rig, A, p.id), `${order} ${smallerIdIsNo}`).toBe('no');
      }
  });
});

describe('an opt-out from marketing messages stops results too', () => {
  it.each([
    ['whatsapp', 'phone'],
    ['sms', 'phone'],
    ['voice', 'phone'],
    ['email', 'email'],
  ] as const)(
    'an opt-out on %s of a linked point: no, and a "yes" to sharing does not undo it',
    async (channel, kind) => {
      const p = await person(rig, A, `Ad State Stop ${channel}`, { phone: true, email: true });
      expect(await stateOf(rig, A, p.id)).toBe('none');
      const pointId = (kind === 'phone' ? p.phoneId : p.emailId) as string;
      await consent(rig, A, { pointId, contactId: p.id, channel, kind: 'opt_out' });
      expect(await stateOf(rig, A, p.id)).toBe('no');
      // staff may record a "yes" during an opt-out; the answer stays no
      clock.advance(MINUTE);
      await say(rig, A, p.id, 'yes');
      expect(await stateOf(rig, A, p.id)).toBe('no');
    },
  );

  it('a later opt-in of the same person on the same point takes the opt-out back (the newest voice of that person counts)', async () => {
    const p = await person(rig, A, 'Ad State Back', { phone: true });
    await consent(rig, A, {
      pointId: p.phoneId as string,
      contactId: p.id,
      channel: 'whatsapp',
      kind: 'opt_out',
    });
    expect(await stateOf(rig, A, p.id)).toBe('no');
    clock.advance(MINUTE);
    await consent(rig, A, {
      pointId: p.phoneId as string,
      contactId: p.id,
      channel: 'whatsapp',
      kind: 'opt_in',
    });
    // an opt-in is never a "yes" to sharing: nobody said it
    expect(await stateOf(rig, A, p.id)).toBe('none');
  });

  it('a message opt-in is never a yes, on any channel', async () => {
    const p = await person(rig, A, 'Ad State OptIn', { phone: true, email: true });
    for (const [channel, pointId] of [
      ['whatsapp', p.phoneId],
      ['sms', p.phoneId],
      ['email', p.emailId],
    ] as const)
      await consent(rig, A, { pointId: pointId as string, contactId: p.id, channel, kind: 'opt_in' });
    expect(await stateOf(rig, A, p.id)).toBe('none');
  });

  it('an opt-out of transactional messages does not count', async () => {
    const p = await person(rig, A, 'Ad State Transactional', { phone: true });
    await consent(rig, A, {
      pointId: p.phoneId as string,
      contactId: p.id,
      channel: 'whatsapp',
      kind: 'opt_out',
      purpose: 'transactional',
    });
    expect(await stateOf(rig, A, p.id)).toBe('none');
  });

  it('an opt-out of the number itself (a record of no person) stops everyone who uses the number; another number is not touched', async () => {
    const stopped = await person(rig, A, 'Ad State Number', { phone: true });
    const free = await person(rig, A, 'Ad State Other Number', { phone: true });
    await consent(rig, A, { pointId: stopped.phoneId as string, channel: 'sms', kind: 'opt_out' });
    expect(await stateOf(rig, A, stopped.id)).toBe('no');
    expect(await stateOf(rig, A, free.id)).toBe('none');
  });

  it('on a shared number the opt-out of the other person stops this person too', async () => {
    const number = '+97150088' + '7001';
    const mother = await person(rig, A, 'Ad State Mother', { phone: number });
    const child = await person(rig, A, 'Ad State Child', { phone: number });
    expect(child.phoneId).toBe(mother.phoneId);
    expect(await stateOf(rig, A, child.id)).toBe('none');
    await consent(rig, A, {
      pointId: mother.phoneId as string,
      contactId: mother.id,
      channel: 'whatsapp',
      kind: 'opt_out',
    });
    expect(await stateOf(rig, A, mother.id)).toBe('no');
    expect(await stateOf(rig, A, child.id)).toBe('no');
  });
});

describe('a "no" does not disappear when the number or the e-mail goes', () => {
  it('the phone is removed from the person: still no; a newer yes then makes it yes, an older yes does not', async () => {
    const p = await person(rig, A, 'Ad State Removed', { phone: true });
    await say(rig, A, p.id, 'yes', minutes(-5)); // older than the opt-out below
    await consent(rig, A, {
      pointId: p.phoneId as string,
      contactId: p.id,
      channel: 'whatsapp',
      kind: 'opt_out',
    });
    expect(await stateOf(rig, A, p.id)).toBe('no');
    await t.db.withTenant(A.tenantId, (tx) => removeContactPoint(ctxOf(rig, tx), p.id, p.phoneId as string));
    expect(await stateOf(rig, A, p.id)).toBe('no');
    const kept = (await rowsOf(rig, A, p.id)).filter((r) => r.source === 'point_removed');
    expect(
      kept.map((r) => r.choice),
      'a record keeps the "no" the moment the number goes',
    ).toEqual(['no']);
    expect(new Date(kept[0]?.recorded_at as Date).getTime()).toBe(clock.now().getTime());
    expect((await reasonOf(p.id)).reason, 'the reason of such a "no" is the opt-out').toBe(
      'marketing_opt_out',
    );
    await say(rig, A, p.id, 'yes', minutes(-4)); // still older than the opt-out
    expect(await stateOf(rig, A, p.id)).toBe('no');
    clock.advance(MINUTE);
    await say(rig, A, p.id, 'yes', clock.now()); // newer than the opt-out
    expect(await stateOf(rig, A, p.id)).toBe('yes');
  });

  it('the e-mail is removed: still no', async () => {
    const p = await person(rig, A, 'Ad State Removed Mail', { email: true });
    await consent(rig, A, {
      pointId: p.emailId as string,
      contactId: p.id,
      channel: 'email',
      kind: 'opt_out',
    });
    await t.db.withTenant(A.tenantId, (tx) => removeContactPoint(ctxOf(rig, tx), p.id, p.emailId as string));
    expect(await stateOf(rig, A, p.id)).toBe('no');
    expect((await rowsOf(rig, A, p.id)).map((r) => [r.choice, r.source])).toEqual([['no', 'point_removed']]);
    expect((await reasonOf(p.id)).reason).toBe('marketing_opt_out');
  });

  it('a number shared by two people, where only the other person opted out: removing it from the first makes no record and the first is none; the other stays no', async () => {
    const first = await person(rig, A, 'Ad State Shared First', { phone: true });
    const other = await person(rig, A, 'Ad State Shared Other', { phone: first.phone as string });
    expect(other.phoneId).toBe(first.phoneId);
    await consent(rig, A, {
      pointId: other.phoneId as string,
      contactId: other.id,
      channel: 'whatsapp',
      kind: 'opt_out',
    });
    expect(
      await stateOf(rig, A, first.id),
      'planted: the opt-out of the other person reaches the first',
    ).toBe('no');
    await t.db.withTenant(A.tenantId, (tx) =>
      removeContactPoint(ctxOf(rig, tx), first.id, first.phoneId as string),
    );
    expect(await rowsOf(rig, A, first.id), 'the "no" is not the first person\'s').toEqual([]);
    expect(await stateOf(rig, A, first.id)).toBe('none');
    expect(await stateOf(rig, A, other.id)).toBe('no');
  });

  it('a person without an opt-out gets no such record when a point goes, and stays none; an opt-in of messages is not an opt-out', async () => {
    const p = await person(rig, A, 'Ad State Removed Plain', { phone: true, email: true });
    await consent(rig, A, {
      pointId: p.emailId as string,
      contactId: p.id,
      channel: 'email',
      kind: 'opt_in',
    });
    await t.db.withTenant(A.tenantId, async (tx) => {
      await removeContactPoint(ctxOf(rig, tx), p.id, p.phoneId as string);
      await removeContactPoint(ctxOf(rig, tx), p.id, p.emailId as string);
    });
    expect(await rowsOf(rig, A, p.id)).toEqual([]);
    expect(await stateOf(rig, A, p.id)).toBe('none');
  });

  it('the number goes to another person: the first stays no, and the new owner of the number is not stopped by it', async () => {
    const first = await person(rig, A, 'Ad State First Owner', { phone: true });
    const second = await person(rig, A, 'Ad State Second Owner');
    await consent(rig, A, {
      pointId: first.phoneId as string,
      contactId: first.id,
      channel: 'sms',
      kind: 'opt_out',
    });
    await t.db.withTenant(A.tenantId, async (tx) => {
      const c = ctxOf(rig, tx);
      await removeContactPoint(c, first.id, first.phoneId as string);
      await addContactPoint(c, second.id, { kind: 'phone', value: first.phone as string });
    });
    expect(await stateOf(rig, A, first.id)).toBe('no');
    expect((await rowsOf(rig, A, first.id)).map((r) => [r.choice, r.source])).toEqual([
      ['no', 'point_removed'],
    ]);
    expect(await stateOf(rig, A, second.id)).toBe('none');
    expect(await rowsOf(rig, A, second.id), 'the new owner gets nothing').toEqual([]);
  });

  it('the same for an e-mail address that goes to another person', async () => {
    const first = await person(rig, A, 'Ad State First Mail', { email: true });
    const second = await person(rig, A, 'Ad State Second Mail');
    await consent(rig, A, {
      pointId: first.emailId as string,
      contactId: first.id,
      channel: 'email',
      kind: 'opt_out',
    });
    await t.db.withTenant(A.tenantId, async (tx) => {
      const c = ctxOf(rig, tx);
      await removeContactPoint(c, first.id, first.emailId as string);
      await addContactPoint(c, second.id, { kind: 'email', value: first.email as string });
    });
    expect(await stateOf(rig, A, first.id)).toBe('no');
    expect(await stateOf(rig, A, second.id)).toBe('none');
  });

  it('a person who removes the number that has an opt-out of the number itself (a record of no person) stays no, by a record of the source point_removed', async () => {
    const p = await person(rig, A, 'Ad State Left Number', { phone: true });
    await consent(rig, A, { pointId: p.phoneId as string, channel: 'sms', kind: 'opt_out' });
    expect(await stateOf(rig, A, p.id)).toBe('no');
    await t.db.withTenant(A.tenantId, (tx) => removeContactPoint(ctxOf(rig, tx), p.id, p.phoneId as string));
    expect(await stateOf(rig, A, p.id)).toBe('no');
    expect((await rowsOf(rig, A, p.id)).map((r) => [r.choice, r.source])).toEqual([['no', 'point_removed']]);
  });
});

describe('a person who is not active, and a fault of the database', () => {
  it('a merged person and an erased person are no; the survivor and others are not', async () => {
    const keep = await person(rig, A, 'Ad State Survivor');
    const dup = await person(rig, A, 'Ad State Duplicate');
    const gone = await person(rig, A, 'Ad State Erased');
    const other = await person(rig, A, 'Ad State Bystander');
    const proposal = await t.db.withTenant(A.tenantId, (tx) =>
      proposeMerge(ctxOf(rig, tx), { loserId: dup.id, survivorId: keep.id }),
    );
    await t.db.withTenant(A.tenantId, (tx) => confirmMerge(ctxOf(rig, tx), proposal.id, {}));
    expect(await stateOf(rig, A, dup.id)).toBe('no');
    await t.db.withTenant(A.tenantId, (tx) =>
      eraseContact(ctxOf(rig, tx), gone.id, { keys: KEYS, grants: ALL }),
    );
    for (let i = 0; i < 10; i++)
      if (
        (
          await new WorkerPool(t.db, registry, clock, {
            pool: 'd',
            workerId: 'ad-state',
            concurrency: 2,
          }).runOnce()
        ).length === 0
      )
        break;
    expect(await stateOf(rig, A, gone.id)).toBe('no');
    expect(
      await rowsOf(rig, A, gone.id),
      'an erasure leaves no record, not even a point_removed one',
    ).toEqual([]);
    expect(await stateOf(rig, A, keep.id)).toBe('none');
    expect(await stateOf(rig, A, other.id)).toBe('none');
  });

  it('an erased person who had a STOP on their number leaves no record behind (the erasure removes the point and makes no point_removed record)', async () => {
    const gone = await person(rig, A, 'Ad State Erased Stop', { phone: true });
    await consent(rig, A, {
      pointId: gone.phoneId as string,
      contactId: gone.id,
      channel: 'whatsapp',
      kind: 'opt_out',
    });
    await t.db.withTenant(A.tenantId, (tx) =>
      eraseContact(ctxOf(rig, tx), gone.id, { keys: KEYS, grants: ALL }),
    );
    for (let i = 0; i < 10; i++)
      if (
        (
          await new WorkerPool(t.db, registry, clock, {
            pool: 'd',
            workerId: 'ad-state-e',
            concurrency: 2,
          }).runOnce()
        ).length === 0
      )
        break;
    expect(await rowsOf(rig, A, gone.id)).toEqual([]);
    expect(await stateOf(rig, A, gone.id)).toBe('no');
  });

  it('a person under a retention hold is not shared (the same answer as an opt-out), also with a yes; when the hold is released the answer is the one before', async () => {
    const held = await person(rig, A, 'Ad State Held');
    const other = await person(rig, A, 'Ad State Not Held');
    await say(rig, A, held.id, 'yes', minutes(-5));
    await say(rig, A, other.id, 'yes', minutes(-5));
    expect(await stateOf(rig, A, held.id)).toBe('yes');
    await t.db.withTenant(A.tenantId, (tx) =>
      placeContactHold(ctxOf(rig, tx), held.id, { reason: 'dispute', reviewOn: '2040-01-01' }),
    );
    expect(await stateOf(rig, A, held.id)).toBe('no');
    expect(await stateOf(rig, A, other.id)).toBe('yes');
    await t.db.withTenant(A.tenantId, (tx) => releaseContactHold(ctxOf(rig, tx), held.id, 'resolved'));
    expect(await stateOf(rig, A, held.id)).toBe('yes');
  });

  it("another business's person: B's own answer is its yes, and asking from A with B's id never gives B's yes", async () => {
    const theirs = await person(rig, B, 'Ad State Theirs');
    await say(rig, B, theirs.id, 'yes');
    expect(await stateOf(rig, B, theirs.id)).toBe('yes');
    // asked from A, with B's id: A has no such person and no row of B's is visible, so the answer is never B's yes
    expect(await stateOf(rig, A, theirs.id)).not.toBe('yes');
  });

  it('a fault of the database is thrown, never read as none or yes', async () => {
    const p = await person(rig, A, 'Ad State Fault');
    await say(rig, A, p.id, 'no');
    const root = await t.raw('postgres');
    await root.query('begin');
    await root.query('lock table contact.ad_sharing in access exclusive mode');
    try {
      await expect(
        t.db.withTenant(A.tenantId, async (tx) => {
          await sql`set local lock_timeout = '300ms'`.execute(tx.db);
          return adSharingState(tx, p.id);
        }),
      ).rejects.toThrow();
    } finally {
      await root.query('rollback');
    }
    // and without the fault it answers again
    expect(await stateOf(rig, A, p.id)).toBe('no');
  });
});

describe('two sides at the same moment', () => {
  it('a "yes" and a "no" written at the same moment, in two connections, leave the answer no, every time', async () => {
    const at = clock.now();
    for (let round = 0; round < 12; round++) {
      const p = await person(rig, A, `Ad State Race ${round}`);
      await Promise.all([say(rig, A, p.id, 'yes', at), say(rig, A, p.id, 'no', at)]);
      expect(await stateOf(rig, A, p.id), `round ${round}`).toBe('no');
      expect(await rowsOf(rig, A, p.id)).toHaveLength(2);
    }
  });

  it('an opt-out from marketing and a "yes" to sharing written at the same moment leave the answer no, every time', async () => {
    for (let round = 0; round < 8; round++) {
      const p = await person(rig, A, `Ad State Race Marketing ${round}`, { phone: true });
      await Promise.all([
        say(rig, A, p.id, 'yes'),
        consent(rig, A, {
          pointId: p.phoneId as string,
          contactId: p.id,
          channel: 'whatsapp',
          kind: 'opt_out',
        }),
      ]);
      expect(await stateOf(rig, A, p.id), `round ${round}`).toBe('no');
    }
  });
});

describe('the answer a caller must not guess', () => {
  it('has exactly the three values and never an empty or boolean answer', async () => {
    const p = await person(rig, A, 'Ad State Values');
    const seen = new Set<unknown>();
    seen.add(await t.db.withTenant(A.tenantId, (tx) => adSharingState(tx, p.id)));
    await say(rig, A, p.id, 'yes', minutes(-2));
    seen.add(await t.db.withTenant(A.tenantId, (tx) => adSharingState(tx, p.id)));
    await say(rig, A, p.id, 'no', minutes(-1));
    seen.add(await t.db.withTenant(A.tenantId, (tx) => adSharingState(tx, p.id)));
    expect([...seen].sort()).toEqual(['no', 'none', 'yes']);
  });
});

describe('a clock that is behind', () => {
  it('a "no" written with a clock that is behind a newer "yes" still wins: yes at +2 s, then no at +1 s', async () => {
    const { recordAdSharing } = await import('../src/modules/contact/ad-sharing.ts');
    for (let round = 0; round < 3; round++) {
      const p = await person(rig, A, `Ad State Behind ${round}`);
      const real = clock.now().getTime();
      const ahead = { now: () => new Date(real + 2000) } as unknown as TestClock;
      const behind = { now: () => new Date(real + 1000) } as unknown as TestClock;
      await t.db.withTenant(A.tenantId, (tx) =>
        recordAdSharing(
          { ...ctxOf(rig, tx), clock: ahead },
          { contactId: p.id, choice: 'yes', source: 'staff' },
        ),
      );
      await t.db.withTenant(A.tenantId, (tx) =>
        recordAdSharing(
          { ...ctxOf(rig, tx), clock: behind },
          { contactId: p.id, choice: 'no', source: 'staff' },
        ),
      );
      expect(await stateOf(rig, A, p.id), `round ${round}`).toBe('no');
      expect((await rowsOf(rig, A, p.id)).map((r) => r.choice).sort()).toEqual(['no', 'yes']);
    }
  });

  it('the other way round stays as it is: a "yes" written with a clock behind an older "no" does not undo it', async () => {
    const { recordAdSharing } = await import('../src/modules/contact/ad-sharing.ts');
    const p = await person(rig, A, 'Ad State Behind Yes');
    const real = clock.now().getTime();
    const ahead = { now: () => new Date(real + 2000) } as unknown as TestClock;
    const behind = { now: () => new Date(real + 1000) } as unknown as TestClock;
    await t.db.withTenant(A.tenantId, (tx) =>
      recordAdSharing(
        { ...ctxOf(rig, tx), clock: ahead },
        { contactId: p.id, choice: 'no', source: 'staff' },
      ),
    );
    await t.db.withTenant(A.tenantId, (tx) =>
      recordAdSharing(
        { ...ctxOf(rig, tx), clock: behind },
        { contactId: p.id, choice: 'yes', source: 'staff' },
      ),
    );
    expect(await stateOf(rig, A, p.id)).toBe('no');
  });
});
