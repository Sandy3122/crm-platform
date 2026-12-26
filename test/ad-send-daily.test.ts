// M16-12a part 2b: Google's daily limit. The platform says `daily_limit` only when it certainly did not count the result. The sender
// gives the attempt back (no first attempt written), pauses EVERY business of its process for that platform until the next midnight
// in Los Angeles (`nextPacificMidnight`, from the platform clock, never a fixed offset), and sends again after it. Status checks of
// results Google already took are not paused. Real worker on real PostgreSQL 18, simulated platform; the clock stands on both sides of
// both 2034 clock changes (spring 12 March, autumn 5 November).
// `scope`: the platform says whether the limit is the app's (every business of this process waits, operations are told once per
// platform and day) or this account's only (this business waits until midnight in Los Angeles; the others go on).
// Not covered: a second process (the quota is shared, every other process learns it from its own first answer: at most one wasted
// request each; there is only one process here).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  connect,
  counted,
  HOUR,
  holdingSender,
  MINUTE,
  poolOf,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

let t: TestDb;
let root: Client;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
}, 120_000);
afterAll(async () => t?.dispose());

const APP = { kind: 'daily_limit', scope: 'app' } as never;
const ACCOUNT = { kind: 'daily_limit', scope: 'account' } as never;
const dailyAlerts = (rg: SenderRig, platform = 'google') =>
  rg.ops.filter((o) => o.platform === platform && /daily/.test(o.code));

// every case has its own clock and sender rig: a day cannot be lived twice, and the cases stand on both sides of both changes.
// Los Angeles changes at 02:00 local: spring 2034-03-12 10:00Z (PST, UTC-8, to PDT, UTC-7), autumn 2034-11-05 09:00Z (back).
const CASES: { name: string; at: string; until: string }[] = [
  {
    name: 'spring, the evening before the change: 23:05 in Los Angeles on 11 March (PST)',
    at: '2034-03-12T07:05:00Z',
    until: '2034-03-12T08:00:00.000Z',
  },
  {
    name: 'spring, the night of the change but before it: 01:30 PST on 12 March (09:30Z)',
    at: '2034-03-12T09:30:00Z',
    until: '2034-03-13T07:00:00.000Z',
  },
  {
    name: 'spring, after the change: 03:30 PDT on 12 March (10:30Z), midnight is UTC-7',
    at: '2034-03-12T10:30:00Z',
    until: '2034-03-13T07:00:00.000Z',
  },
  {
    name: 'autumn, the evening before the change: 23:10 PDT on 4 November',
    at: '2034-11-05T06:10:00Z',
    until: '2034-11-05T07:00:00.000Z',
  },
  {
    name: 'autumn, the repeated hour, first time: 01:30 PDT on 5 November (08:30Z), midnight is UTC-8',
    at: '2034-11-05T08:30:00Z',
    until: '2034-11-06T08:00:00.000Z',
  },
  {
    name: 'autumn, after the change: 01:30 PST on 5 November (09:30Z)',
    at: '2034-11-05T09:30:00Z',
    until: '2034-11-06T08:00:00.000Z',
  },
];

describe('daily_limit, scope app', () => {
  for (const c of CASES)
    it(`${c.name}: the attempt is given back, every business of the process waits until the next Pacific midnight, then both go once; operations told once`, async () => {
      const clock = new TestClock(c.at);
      const rg = senderRig(t, root, clock);
      const a = await ready(rg, 'daily-a', { kind: 'google' });
      const b = await ready(rg, 'daily-b', { kind: 'google' });
      const simA = simOf(rg, a.w, 'google');
      const simB = simOf(rg, b.w, 'google');
      simA.controls.will(APP);
      await connect(rg, a.w, 'google');
      await settle(rg);
      const row = await rowOf(rg, a.rowId);
      expect(row).toMatchObject({
        state: 'waiting',
        attempts: 0,
        first_attempt_at: null,
        last_attempt_at: null,
      });
      expect((row.next_attempt_at as Date).toISOString(), 'due at the next Pacific midnight').toBe(c.until);
      expect(counted(simA, a)).toBe(0);
      expect(dailyAlerts(rg), 'operations are told, once').toHaveLength(1);
      // another business of this process, same platform: its turn does not send either
      await connect(rg, b.w, 'google');
      await settle(rg);
      await tick(rg, 10 * MINUTE);
      expect(simB.controls.requests(), 'the quota is shared: nobody asks before midnight').toBe(0);
      expect(await rowOf(rg, b.rowId)).toMatchObject({
        state: 'waiting',
        attempts: 0,
        first_attempt_at: null,
      });
      expect(dailyAlerts(rg), 'not told again for the same day').toHaveLength(1);
      // the last second before midnight: still nothing
      clock.set(new Date(new Date(c.until).getTime() - 1000));
      await settle(rg);
      expect(simB.controls.requests()).toBe(0);
      // at midnight both go, once each
      clock.set(c.until);
      await tick(rg, 10 * MINUTE);
      expect((await rowOf(rg, a.rowId)).state).toBe('accepted');
      expect((await rowOf(rg, b.rowId)).state).toBe('accepted');
      expect(counted(simA, a)).toBe(1);
      expect(counted(simB, b)).toBe(1);
      expect(simA.controls.requests(), 'one wasted request, one real').toBe(2);
      expect(simB.controls.requests()).toBe(1);
    });

  it('operations are told once per platform and day, also when two requests were in the air together; the next day is a new alert', async () => {
    const clock = new TestClock('2034-05-02T12:00:00Z');
    const rg = senderRig(t, root, clock);
    const a = await ready(rg, 'daily-air-a', { kind: 'google' });
    const b = await ready(rg, 'daily-air-b', { kind: 'google' });
    const ha = holdingSender(rg, a.w, 'google').hold();
    const hb = holdingSender(rg, b.w, 'google').hold();
    await connect(rg, a.w, 'google');
    await connect(rg, b.w, 'google');
    const pool = poolOf(rg, 'c', 'daily-air', 4);
    await pool.dispatchOnce();
    await Promise.all([ha.entered, hb.entered]);
    ha.answer(APP);
    hb.answer(APP);
    await pool.stop();
    await settle(rg);
    expect(dailyAlerts(rg), 'two answers on one day, one alert').toHaveLength(1);
    // the next day the limit comes again (the platform still has it): a new alert
    const c = await ready(rg, 'daily-air-c', { kind: 'google' });
    const next = new Date(clock.now().getTime());
    next.setUTCDate(next.getUTCDate() + 1);
    next.setUTCHours(12, 0, 0, 0);
    clock.set(next);
    simOf(rg, c.w, 'google').controls.will(APP);
    await connect(rg, c.w, 'google');
    await tick(rg, MINUTE);
    expect(dailyAlerts(rg), 'a new day, a new alert').toHaveLength(2);
  });

  it('the pause is for sending only: a result Google already took is still asked about during it', async () => {
    const clock = new TestClock('2034-11-06T10:00:00Z');
    const rg = senderRig(t, root, clock);
    const waiting = await ready(rg, 'daily-check-a', { kind: 'google' });
    const taken = await ready(rg, 'daily-check-b', { kind: 'google' });
    const simT = simOf(rg, taken.w, 'google');
    simT.controls.will({ kind: 'take' });
    await connect(rg, taken.w, 'google');
    await settle(rg);
    expect((await rowOf(rg, taken.rowId)).state).toBe('checking');
    // now the platform's day is over for this process
    simOf(rg, waiting.w, 'google').controls.will(APP);
    await connect(rg, waiting.w, 'google');
    await settle(rg);
    expect((await rowOf(rg, waiting.rowId)).state).toBe('waiting');
    const asked = simT.controls.requests();
    simT.controls.settleTaken();
    await tick(rg, 3 * HOUR);
    expect(simT.controls.requests(), 'the question was asked during the pause').toBeGreaterThan(asked);
    expect((await rowOf(rg, taken.rowId)).state).toBe('accepted');
    expect((await rowOf(rg, waiting.rowId)).state, 'sending still waits for midnight').toBe('waiting');
  });

  it("mutation: a business whose platform is not Google is not paused by Google's limit", async () => {
    const clock = new TestClock('2034-11-07T10:00:00Z');
    const rg = senderRig(t, root, clock);
    const g = await ready(rg, 'daily-meta-g', { kind: 'google' });
    const m = await ready(rg, 'daily-meta-m');
    simOf(rg, g.w, 'google').controls.will(APP);
    await connect(rg, g.w, 'google');
    await settle(rg);
    await connect(rg, m.w, 'meta');
    await tick(rg, 10 * MINUTE);
    expect((await rowOf(rg, m.rowId)).state, 'Meta sends while Google waits').toBe('accepted');
    expect((await rowOf(rg, g.rowId)).state).toBe('waiting');
  });
});

describe('daily_limit, scope account', () => {
  it('only this business waits until midnight in Los Angeles; another business of the same process and platform goes on; no alert for the app', async () => {
    const clock = new TestClock('2034-03-12T10:30:00Z');
    const rg = senderRig(t, root, clock);
    const limited = await ready(rg, 'daily-acct-a', { kind: 'google' });
    const fine = await ready(rg, 'daily-acct-b', { kind: 'google' });
    simOf(rg, limited.w, 'google').controls.will(ACCOUNT);
    await connect(rg, limited.w, 'google');
    await settle(rg);
    const row = await rowOf(rg, limited.rowId);
    expect(row).toMatchObject({
      state: 'waiting',
      attempts: 0,
      first_attempt_at: null,
      last_attempt_at: null,
    });
    expect((row.next_attempt_at as Date).toISOString(), 'its own pause: the next Pacific midnight').toBe(
      '2034-03-13T07:00:00.000Z',
    );
    expect(counted(simOf(rg, limited.w, 'google'), limited)).toBe(0);
    await connect(rg, fine.w, 'google');
    await tick(rg, 10 * MINUTE);
    expect((await rowOf(rg, fine.rowId)).state, 'the other business is not paused').toBe('accepted');
    expect(counted(simOf(rg, fine.w, 'google'), fine)).toBe(1);
    // the limited business stays paused until midnight, then goes
    expect(simOf(rg, limited.w, 'google').controls.requests()).toBe(1);
    clock.set(new Date(new Date('2034-03-13T07:00:00.000Z').getTime() - 1000));
    await settle(rg);
    expect(simOf(rg, limited.w, 'google').controls.requests(), 'nothing before midnight').toBe(1);
    clock.set('2034-03-13T07:00:00.000Z');
    await tick(rg, 10 * MINUTE);
    expect((await rowOf(rg, limited.rowId)).state).toBe('accepted');
    expect(counted(simOf(rg, limited.w, 'google'), limited)).toBe(1);
  });
});
