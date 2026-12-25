// M16-12a part 2a: no result is counted twice, and none is lost on the way. The real worker (`ad_results.send`, pool c) on real
// PostgreSQL 18 against a simulated platform that counts what reaches it, for the three kinds of id the platforms count by:
//   Meta lead id (the same event may be repeated within 48 hours), a WhatsApp ad click (never repeated), a Google click (always).
//   * the plain way: one request, `accepted`, the platform counts the event once, with the row's own event id
//   * a lost answer, and a 5xx that may have been taken: the same event id goes again (Meta, Google) and the platform counts ONE; a
//     WhatsApp ad lead is never sent a second time (`unknown` / `no_answer`); the attempt is kept, the first attempt is written
//   * a worker that dies after the call (its lease ends): the same; and the answer that comes back late writes nothing
//   * two workers at once, and two turns taken at once: one request per row
//   * a refusal after an earlier try that had no answer is `unknown`, never `refused`; a refusal on a clean first try is `refused`
//   * `first_attempt_at` stays empty while nothing may have reached the platform (429, an opt-out between the check and the request)
// Not covered here: the stops (test/ad-send-stops.test.ts), the answers and the wake-ups (test/ad-send-answers.test.ts).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { takeAdResultTurn } from '../src/modules/adresult/index.ts';
import { adSharingState } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import {
  connect,
  counted,
  HOUR,
  type Kind,
  MINUTE,
  move,
  poolOf,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
  until,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-09-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const KINDS: Kind[] = ['meta', 'whatsapp', 'google'];
const repeatable = (k: Kind) => k !== 'whatsapp';
const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));
const waitFor = async (what: () => boolean, ms = 10_000) => {
  const end = performance.now() + ms;
  while (!what()) {
    if (performance.now() > end) throw new Error('waited too long');
    await pause(25);
  }
};

describe.each(KINDS)('%s: one result, one count', (kind) => {
  it("the plain way: one request with the row's own event id, accepted, counted once", async () => {
    const x = await ready(r, `plain-${kind}`, { kind });
    const sim = simOf(r, x.w, x.platform);
    await connect(r, x.w, x.platform, kind === 'whatsapp' ? 'whatsapp' : 'results');
    await settle(r);
    const row = await rowOf(r, x.rowId);
    expect(row).toMatchObject({ state: 'accepted', attempts: 1, turn: 1, reason: null });
    expect(row.first_attempt_at).not.toBeNull();
    expect(row.last_attempt_at).not.toBeNull();
    expect(sim.controls.requests()).toBe(1);
    expect(counted(sim, x)).toBe(1);
    const got = sim.controls.received();
    expect(got).toHaveLength(1);
    expect(got[0]?.message.eventId).toBe(x.eventId);
    expect(got[0]?.mode).toBe('live');
    // nothing more happens later
    await tick(r, 2 * HOUR);
    expect(sim.controls.requests()).toBe(1);
  });

  it.each([
    ['a lost answer', { kind: 'lose' as const }],
    ['a 5xx that may have been taken', { kind: 'busy' as const, taken: 'maybe' as const }],
  ])(
    '%s: the platform has the event; the attempt counts; a repeat uses the same event id and is counted once',
    async (_name, behaviour) => {
      const x = await ready(r, `lost-${kind}`, { kind });
      const sim = simOf(r, x.w, x.platform);
      sim.controls.will(behaviour);
      await connect(r, x.w, x.platform, kind === 'whatsapp' ? 'whatsapp' : 'results');
      await settle(r);
      const first = await rowOf(r, x.rowId);
      expect(sim.controls.requests()).toBe(1);
      expect(counted(sim, x)).toBe(1);
      expect(first.attempts).toBe(1);
      expect(
        first.first_attempt_at,
        'the request may have arrived: the first attempt is written',
      ).not.toBeNull();
      if (!repeatable(kind)) {
        // a WhatsApp ad lead is never sent a second time
        expect(first).toMatchObject({ state: 'unknown', reason: 'no_answer', next_attempt_at: null });
        await tick(r, 2 * HOUR);
        await tick(r, 24 * HOUR);
        expect(sim.controls.requests(), 'no second request, ever').toBe(1);
        expect(counted(sim, x)).toBe(1);
        return;
      }
      expect(first).toMatchObject({ state: 'waiting', reason: null });
      expect(first.next_attempt_at, 'it comes back later, not at once').not.toBeNull();
      expect((first.next_attempt_at as Date).getTime()).toBeGreaterThan(clock.now().getTime());
      // not before its time
      await settle(r);
      expect(sim.controls.requests()).toBe(1);
      await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 20_000, max: 20 });
      const done = await rowOf(r, x.rowId);
      expect(done).toMatchObject({ state: 'accepted', attempts: 2 });
      expect(sim.controls.requests()).toBe(2);
      expect(counted(sim, x), 'the same event id: the platform counts it once').toBe(1);
      const ids = sim.controls.received().map((m) => m.message.eventId);
      expect(ids).toEqual([x.eventId, x.eventId]);
    },
  );

  it('a worker that dies after the call: its lease ends, the row is handled by the repeat rule, and the late answer writes nothing', async () => {
    const x = await ready(r, `dies-${kind}`, { kind });
    const sim = simOf(r, x.w, x.platform);
    sim.controls.will({ kind: 'hang' });
    await connect(r, x.w, x.platform, kind === 'whatsapp' ? 'whatsapp' : 'results');
    const dying = poolOf(r, 'c', 'dying');
    await dying.dispatchOnce();
    await waitFor(() => sim.controls.hanging() === 1);
    dying.abandon(); // as if the process were killed: nothing more is recorded by the pool
    expect(counted(sim, x), 'the platform received it').toBe(1);
    const sending = await rowOf(r, x.rowId);
    expect(sending).toMatchObject({ state: 'sending', attempts: 1, turn: 1 });
    expect(sending.last_attempt_at).not.toBeNull();
    // nothing happens while the lease holds
    await settle(r);
    expect((await rowOf(r, x.rowId)).state).toBe('sending');
    expect(sim.controls.requests()).toBe(1);
    // the lease ends (the work item's and the row's)
    clock.advance(2 * MINUTE);
    await settle(r);
    const after = await rowOf(r, x.rowId);
    if (!repeatable(kind)) {
      expect(after).toMatchObject({ state: 'unknown', reason: 'no_answer', attempts: 1 });
      expect(after.first_attempt_at).not.toBeNull();
    } else {
      expect(after.state).toBe('waiting');
      expect(after.first_attempt_at, 'the first attempt is the one that left').not.toBeNull();
    }
    // the answer of the dead worker arrives late: it writes nothing
    const before = await rowOf(r, x.rowId);
    sim.controls.release();
    await pause(400);
    expect(await rowOf(r, x.rowId)).toEqual(before);
    expect(sim.controls.hanging()).toBe(0);
    if (repeatable(kind)) {
      await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 20_000, max: 30 });
      expect(counted(sim, x), 'sent again with the same event id: still one').toBe(1);
      expect(sim.controls.requests()).toBe(2);
    } else {
      await tick(r, 24 * HOUR);
      expect(sim.controls.requests(), 'never again').toBe(1);
    }
  });

  it('a result that never gets an answer: Meta stops before 47 hours, WhatsApp after the first request, Google goes on', async () => {
    const x = await ready(r, `window-${kind}`, { kind });
    const sim = simOf(r, x.w, x.platform);
    sim.controls.willAlways({ kind: 'lose' });
    await connect(r, x.w, x.platform, kind === 'whatsapp' ? 'whatsapp' : 'results');
    await settle(r);
    const start = clock.now().getTime();
    const first = await rowOf(r, x.rowId);
    expect(first.first_attempt_at).not.toBeNull();
    for (let i = 0; i < 110; i++) {
      if ((await rowOf(r, x.rowId)).state !== 'waiting') break;
      clock.advance(30 * MINUTE);
      await settle(r);
    }
    const last = await rowOf(r, x.rowId);
    const times = sim.controls.received().map((m) => m.at.getTime() - start);
    if (kind === 'google') {
      expect(last.state, 'a Google click can be sent again as long as it is not too old').toBe('waiting');
      expect(times.length).toBeGreaterThan(3);
    } else if (kind === 'whatsapp') {
      expect(last).toMatchObject({ state: 'unknown', reason: 'no_answer' });
      expect(times).toHaveLength(1);
    } else {
      expect(last).toMatchObject({ state: 'unknown', reason: 'no_answer', next_attempt_at: null });
      expect(times.length).toBeGreaterThan(3);
      // no request at or after the 47th hour from the first
      expect(Math.max(...times)).toBeLessThan(47 * HOUR);
      const stop = sim.controls.requests();
      await tick(r, 24 * HOUR);
      expect(sim.controls.requests()).toBe(stop);
    }
  }, 120_000);
});

describe('two at once', () => {
  it.each(KINDS)(
    '%s: three workers claiming at once: every row is sent once and counted once (repeated)',
    async (kind) => {
      const first = await ready(r, `race-${kind}`, { kind });
      const platform = first.platform;
      const sim = simOf(r, first.w, platform);
      const rows = [first];
      for (let i = 1; i < 4; i++) rows.push(await ready(r, `race-${kind}-${i}`, { kind, like: first }));
      await connect(r, first.w, platform, kind === 'whatsapp' ? 'whatsapp' : 'results');
      const pools = [poolOf(r, 'c', 'race-1', 4), poolOf(r, 'c', 'race-2', 4), poolOf(r, 'c', 'race-3', 4)];
      for (let round = 0; round < 40; round++) {
        await Promise.all(pools.map((p) => p.runOnce()));
        clock.advance(4_000);
        const states = await Promise.all(rows.map((x) => rowOf(r, x.rowId)));
        if (states.every((s) => s.state === 'accepted')) break;
      }
      for (const x of rows) {
        expect((await rowOf(r, x.rowId)).state).toBe('accepted');
        expect(counted(sim, x)).toBe(1);
      }
      expect(sim.controls.requests(), 'one request per row').toBe(rows.length);
    },
  );

  it('two turns taken at the same moment for the same row: exactly one becomes a request (ten rounds)', async () => {
    const first = await ready(r, 'twoturns');
    const rows = [first];
    for (let i = 1; i < 10; i++) rows.push(await ready(r, `twoturns-${i}`, { like: first }));
    const sim = simOf(r, first.w, 'meta');
    await connect(r, first.w, 'meta');
    // the sender items the wake queued must not run: this test takes the turns itself
    await root.query(
      `update platform.work_item set state = 'dropped' where kind = 'ad_results.send' and tenant_id = $1`,
      [first.w.tn.tenantId],
    );
    const take = () =>
      t.db.withTenant(first.w.tn.tenantId, (tx) =>
        takeAdResultTurn(tx, clock.now(), 'meta', { sender: sim.sender, random: () => 0.5 }),
      );
    let requests = 0;
    for (let i = 0; i < rows.length; i++) {
      clock.advance(5_000);
      const got = await Promise.all([take(), take(), take()]);
      const made = got.filter((g) => g.kind === 'request');
      expect(made, `round ${i}: one request`).toHaveLength(1);
      requests += made.length;
      const sending = Number(
        (
          await root.query(
            `select count(*)::int as n from adresult.ad_result where tenant_id = $1 and state = 'sending'`,
            [first.w.tn.tenantId],
          )
        ).rows[0].n,
      );
      expect(sending, 'one row became sending per round, never the same twice').toBe(requests);
    }
    const dup = await root.query(
      `select count(*)::int as n from adresult.ad_result where tenant_id = $1 and (turn <> 1 or attempts <> 1) and state = 'sending'`,
      [first.w.tn.tenantId],
    );
    expect(Number(dup.rows[0].n)).toBe(0);
  });
});

describe('a refusal', () => {
  it.each(['meta', 'google'] as Kind[])(
    '%s: refused on a clean first try is `refused`; after an earlier try without an answer it is `unknown`',
    async (kind) => {
      const a = await ready(r, `refuse-clean-${kind}`, { kind });
      const simA = simOf(r, a.w, a.platform);
      simA.controls.will({ kind: 'refuse', code: 'bad_event' });
      await connect(r, a.w, a.platform);
      await settle(r);
      const clean = await rowOf(r, a.rowId);
      expect(clean).toMatchObject({
        state: 'refused',
        reason: 'platform_refused',
        provider_code: 'bad_event',
        attempts: 1,
      });
      expect(clean.first_attempt_at).not.toBeNull();
      await tick(r, 2 * HOUR);
      expect(simA.controls.requests(), 'a refusal is final: no second request').toBe(1);

      const b = await ready(r, `refuse-after-${kind}`, { kind });
      const simB = simOf(r, b.w, b.platform);
      simB.controls.will({ kind: 'lose' }, { kind: 'refuse', code: 'bad_event' });
      await connect(r, b.w, b.platform);
      await until(r, async () => (await rowOf(r, b.rowId)).state !== 'waiting', { stepMs: 20_000, max: 20 });
      const after = await rowOf(r, b.rowId);
      expect(after, 'the first request may have been counted: the refusal proves nothing').toMatchObject({
        state: 'unknown',
        reason: 'platform_refused',
        provider_code: 'bad_event',
      });
      expect(after.state).not.toBe('refused');
      expect(simB.controls.requests()).toBe(2);
    },
  );
});

describe('first_attempt_at stays empty while nothing may have reached the platform', () => {
  it('a 429 (busy that was certainly not taken): the attempt is given back, the first attempt stays empty, it is sent later with the same event id', async () => {
    const x = await ready(r, 'busy429');
    const sim = simOf(r, x.w, 'meta');
    const retryAt = new Date(clock.now().getTime() + 2 * MINUTE);
    sim.controls.will({ kind: 'busy', retryAt, taken: 'no' });
    await connect(r, x.w, 'meta');
    await settle(r);
    const row = await rowOf(r, x.rowId);
    expect(row).toMatchObject({ state: 'waiting', attempts: 0, first_attempt_at: null });
    expect(sim.controls.requests()).toBe(1);
    expect(counted(sim, x), 'not counted').toBe(0);
    expect((row.next_attempt_at as Date).getTime()).toBeGreaterThanOrEqual(retryAt.getTime());
    // nothing before the platform's time
    clock.advance(MINUTE);
    await settle(r);
    expect(sim.controls.requests()).toBe(1);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 20 });
    expect(counted(sim, x)).toBe(1);
    expect(sim.controls.received().map((m) => m.message.eventId)).toEqual([x.eventId, x.eventId]);
  });

  it('a 429 on a won result, the lead goes back, and later wins again for real: the row can open again and the platform counts the win once', async () => {
    const x = await ready(r, 'busy-then-win', { event: 'won' });
    const sim = simOf(r, x.w, 'meta');
    sim.controls.will({ kind: 'busy', retryAt: null, taken: 'no' });
    await connect(r, x.w, 'meta');
    await settle(r);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'waiting', attempts: 0, first_attempt_at: null });
    // the win was a mistake: the lead goes back, and the waiting result ends corrected (never sent)
    await move(r, x.w, x.leadId, 'booked');
    await tick(r, 2 * MINUTE);
    expect(await rowOf(r, x.rowId)).toMatchObject({
      state: 'not_sent',
      reason: 'corrected',
      first_attempt_at: null,
    });
    expect(counted(sim, x)).toBe(0);
    // a real win later: the same row opens again (it was never tried), and the platform counts the win once
    await move(r, x.w, x.leadId, 'won');
    await settle(r);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 20 });
    const row = await rowOf(r, x.rowId);
    expect(counted(sim, { ...x, eventId: row.event_id as string })).toBe(1);
  });

  it('an opt-out between the check and the request: no request leaves, the first attempt stays empty, the row ends opted out', async () => {
    const x = await ready(r, 'optbetween');
    const sim = simOf(r, x.w, 'meta');
    let calls = 0;
    r.check.sharing = async (tx, contactId) => {
      calls++;
      // the first read is the check of the turn; the second is the one right before the request
      return calls === 1 ? adSharingState(tx, contactId) : 'no';
    };
    try {
      await connect(r, x.w, 'meta');
      await settle(r);
      const row = await rowOf(r, x.rowId);
      expect(sim.controls.requests(), 'nothing left').toBe(0);
      expect(row.first_attempt_at).toBeNull();
      expect(row.last_attempt_at).toBeNull();
      expect(row.attempts).toBe(0);
      await tick(r, 5 * MINUTE);
      const end = await rowOf(r, x.rowId);
      expect(end).toMatchObject({ state: 'not_sent', reason: 'opted_out', attempts: 0 });
      expect(sim.controls.requests()).toBe(0);
    } finally {
      delete r.check.sharing;
    }
  });
});

void sql;
