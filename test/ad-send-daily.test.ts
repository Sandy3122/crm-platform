// M16-12a part 2b: Google's daily limit. The platform says `daily_limit` only when it certainly did not count the result. The sender
// gives the attempt back (no first attempt written), pauses EVERY business of its process for that platform until the next midnight
// in Los Angeles (`nextPacificMidnight`, from the platform clock, never a fixed offset), and sends again after it. Status checks of
// results Google already took are not paused. Real worker on real PostgreSQL 18, simulated platform; the clock stands on both sides of
// both 2034 clock changes (spring 12 March, autumn 5 November).
// Not covered: a second process (the quota is shared, every other process learns it from its own first answer: at most one wasted
// request each; there is only one process here).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  connect,
  counted,
  HOUR,
  MINUTE,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2034-03-12T07:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const LIMIT = { kind: 'daily_limit' } as never;

// the clock is moved forward only: the cases follow the calendar. `until` is the expected pause end.
const CASES: { name: string; at: string; until: string }[] = [
  {
    name: 'spring, before the change: about 23:10 in Los Angeles on 11 March (UTC-8)',
    at: '2034-03-12T07:05:00Z',
    until: '2034-03-12T08:00:00.000Z',
  },
  {
    name: 'spring, after the change: about 01:40 on 12 March (UTC-8, then UTC-7 until midnight)',
    at: '2034-03-12T09:30:00Z',
    until: '2034-03-13T07:00:00.000Z',
  },
  {
    name: 'autumn, before the change: about 23:15 on 4 November (UTC-7)',
    at: '2034-11-05T06:10:00Z',
    until: '2034-11-05T07:00:00.000Z',
  },
  {
    name: 'autumn, after the change: about 01:40 on 5 November (UTC-8)',
    at: '2034-11-05T09:30:00Z',
    until: '2034-11-06T08:00:00.000Z',
  },
];

describe('daily_limit', () => {
  for (const c of CASES)
    it(`${c.name}: the attempt is given back, every business of the process waits until the next Pacific midnight, then both go once`, async () => {
      clock.set(c.at);
      const a = await ready(r, 'daily-a', { kind: 'google' });
      const b = await ready(r, 'daily-b', { kind: 'google' });
      const simA = simOf(r, a.w, 'google');
      const simB = simOf(r, b.w, 'google');
      simA.controls.will(LIMIT);
      await connect(r, a.w, 'google');
      await settle(r);
      const row = await rowOf(r, a.rowId);
      expect(row).toMatchObject({
        state: 'waiting',
        attempts: 0,
        first_attempt_at: null,
        last_attempt_at: null,
      });
      expect((row.next_attempt_at as Date).toISOString(), 'due at the next Pacific midnight').toBe(c.until);
      expect(counted(simA, a)).toBe(0);
      // another business of this process, same platform: its turn does not send either
      await connect(r, b.w, 'google');
      await settle(r);
      await tick(r, 10 * MINUTE);
      expect(simB.controls.requests(), 'the quota is shared: nobody asks before midnight').toBe(0);
      expect(await rowOf(r, b.rowId)).toMatchObject({
        state: 'waiting',
        attempts: 0,
        first_attempt_at: null,
      });
      // the last second before midnight: still nothing
      clock.set(new Date(new Date(c.until).getTime() - 1000));
      await settle(r);
      expect(simB.controls.requests()).toBe(0);
      // at midnight both go, once each
      clock.set(c.until);
      await tick(r, 10 * MINUTE);
      expect((await rowOf(r, a.rowId)).state).toBe('accepted');
      expect((await rowOf(r, b.rowId)).state).toBe('accepted');
      expect(counted(simA, a)).toBe(1);
      expect(counted(simB, b)).toBe(1);
      expect(simA.controls.requests(), 'one wasted request, one real').toBe(2);
      expect(simB.controls.requests()).toBe(1);
    });

  it('the pause is for sending only: a result Google already took is still asked about during it', async () => {
    clock.set('2034-11-06T10:00:00Z');
    const waiting = await ready(r, 'daily-check-a', { kind: 'google' });
    const taken = await ready(r, 'daily-check-b', { kind: 'google' });
    const simT = simOf(r, taken.w, 'google');
    simT.controls.will({ kind: 'take' });
    await connect(r, taken.w, 'google');
    await settle(r);
    expect((await rowOf(r, taken.rowId)).state).toBe('checking');
    // now the platform's day is over for this process
    simOf(r, waiting.w, 'google').controls.will(LIMIT);
    await connect(r, waiting.w, 'google');
    await settle(r);
    expect((await rowOf(r, waiting.rowId)).state).toBe('waiting');
    const asked = simT.controls.requests();
    simT.controls.settleTaken();
    await tick(r, 3 * HOUR);
    expect(simT.controls.requests(), 'the question was asked during the pause').toBeGreaterThan(asked);
    expect((await rowOf(r, taken.rowId)).state).toBe('accepted');
    expect((await rowOf(r, waiting.rowId)).state, 'sending still waits for midnight').toBe('waiting');
  });

  it("mutation: a business whose platform is not Google is not paused by Google's limit", async () => {
    clock.set('2034-11-07T10:00:00Z');
    const g = await ready(r, 'daily-meta-g', { kind: 'google' });
    const m = await ready(r, 'daily-meta-m');
    simOf(r, g.w, 'google').controls.will(LIMIT);
    await connect(r, g.w, 'google');
    await settle(r);
    await connect(r, m.w, 'meta');
    await tick(r, 10 * MINUTE);
    expect((await rowOf(r, m.rowId)).state, 'Meta sends while Google waits').toBe('accepted');
    expect((await rowOf(r, g.rowId)).state).toBe('waiting');
  });
});
