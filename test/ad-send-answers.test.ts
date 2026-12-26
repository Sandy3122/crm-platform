// M16-12a part 2a: what the platform's answers do, and that nothing is lost without a word. The real worker on real PostgreSQL 18
// against a simulated platform.
//   * access expired: the row waits with no attempt and its time unchanged, the connection says so, the administrators are told once,
//     the sender does not loop, a new connection or a healthy connection wakes it (and the row goes with the same event id), and the
//     hourly check ends what is too old and wakes a sender that died
//   * blocked: the channel's rows end `platform_blocked` and no more requests leave; the administrators are told
//   * a WhatsApp connection that is unhealthy does not stop the main channel
//   * a result the platform took (`taken`) is asked about later until it is `accepted`, or ends `unknown` without a sender that can ask
//     or when the platform cannot say (`not_known`, M16-14b), or when every question past the 24 hours is answered busy
//   * the sender that cannot be opened (no simulator): rows stay as they are, operations are told, the hourly check comes back
//   * no busy loop: the sender is claimed a few times, not again and again, while a channel cannot send
// Not covered: Google's daily limit and the stop command (part 2b), the real adapters.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adResultWakeOf,
  ensureAdResultSenders,
  getAdConnection,
  setAdConnectionHealth,
} from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  admin,
  connect,
  counted,
  DAY,
  HOUR,
  MINUTE,
  ready,
  rowOf,
  type SenderRig,
  senderItems,
  senderRig,
  settle,
  simOf,
  tick,
  until,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-11-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const sendClaims = (tenantId: string) =>
  r.claims.filter((c) => c.kind === 'ad_results.send' && c.tenantId === tenantId).length;
const health = (tenantId: string, id: string) =>
  t.db.withTenant(tenantId, async (tx) => getAdConnection(tx, id));
const noticesTo = (email: string, kind: string) =>
  r.mail.adminNotices.filter((m) => m.to === email && m.kind === kind);
const hourly = (w: { tn: { tenantId: string } }) =>
  t.db.withTenant(w.tn.tenantId, (tx) => ensureAdResultSenders(tx, r.reg, clock, uuidv7()));

describe('access expired', () => {
  it('the row waits with no attempt and its time unchanged; the connection says so; the administrators are told once; the sender does not loop', async () => {
    const x = await ready(r, 'expired');
    const boss = await admin(r, x.w, 'expired');
    const sim = simOf(r, x.w, 'meta');
    sim.controls.expireAccess('expired');
    const due = (await rowOf(r, x.rowId)).next_attempt_at as Date;
    const conn = await connect(r, x.w, 'meta');
    r.claims.length = 0;
    await settle(r);
    const row = await rowOf(r, x.rowId);
    expect(row).toMatchObject({ state: 'waiting', attempts: 0, first_attempt_at: null, turn: 1 });
    expect(row.next_attempt_at, 'its time stays as it was, never empty').toEqual(due);
    expect(sim.controls.requests()).toBe(1);
    const c = await health(x.w.tn.tenantId, conn.id);
    expect(c?.health).toBe('access_expired');
    expect(noticesTo(boss, 'ad_results_access_expired')).toHaveLength(1);
    // no loop: the sender is not claimed again and again while the channel cannot send (one more turn at once is the pace's own)
    await tick(r, 10_000);
    const after = sendClaims(x.w.tn.tenantId);
    expect(after).toBeLessThanOrEqual(3);
    for (let i = 0; i < 12; i++) await tick(r, 10 * MINUTE);
    expect(sendClaims(x.w.tn.tenantId), 'two hours of an expired connection: no more turns').toBe(after);
    expect(sim.controls.requests()).toBe(1);
    expect(noticesTo(boss, 'ad_results_access_expired'), 'told once').toHaveLength(1);
  });

  it('a new connection wakes it: the row goes with the same event id and the platform counts it once', async () => {
    const x = await ready(r, 'expired-new');
    const sim = simOf(r, x.w, 'meta');
    sim.controls.expireAccess('expired');
    await connect(r, x.w, 'meta');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state).toBe('waiting');
    sim.controls.reconnect();
    await tick(r, 3 * HOUR);
    expect((await rowOf(r, x.rowId)).state, 'nothing until the business connects').toBe('waiting');
    await connect(r, x.w, 'meta');
    await settle(r);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted');
    expect(counted(sim, x)).toBe(1);
    // the request that was answered "access expired" and the one that was accepted carry the same event id
    expect(new Set(sim.controls.received().map((m) => m.message.eventId))).toEqual(new Set([x.eventId]));
  });

  it('a connection that is healthy again wakes it too', async () => {
    const x = await ready(r, 'expired-health');
    const sim = simOf(r, x.w, 'meta');
    sim.controls.expireAccess('expired');
    const conn = await connect(r, x.w, 'meta');
    await settle(r);
    sim.controls.reconnect();
    await t.db.withTenant(x.w.tn.tenantId, (tx) =>
      setAdConnectionHealth(
        tx,
        clock.now(),
        conn.id,
        'ok',
        null,
        adResultWakeOf(() => r.reg, clock),
      ),
    );
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted');
    expect(counted(sim, x)).toBe(1);
  });

  it('a result too old for the platform ends too_old by the hourly check, also while access is expired; one that is not too old stays', async () => {
    const old = await ready(r, 'expired-old');
    const sim = simOf(r, old.w, 'meta');
    sim.controls.expireAccess('expired');
    await connect(r, old.w, 'meta');
    await settle(r);
    clock.advance(3 * DAY);
    await hourly(old.w);
    expect((await rowOf(r, old.rowId)).state, 'three days is not too old for Meta').toBe('waiting');
    clock.advance(5 * DAY);
    await hourly(old.w);
    expect(await rowOf(r, old.rowId)).toMatchObject({ state: 'not_sent', reason: 'too_old', attempts: 0 });
    expect(sim.controls.requests()).toBe(1);
  });
});

describe('every open row has a wake or is found by the hourly check', () => {
  it('a row is woken when it is made; a sender item that is gone or dead is queued again by the hourly check', async () => {
    const x = await ready(r, 'wake');
    // the lead was made after the rule: the consumer woke the sender (an item was queued, ran, and found no connection)
    expect(r.ops.some((o) => o.tenantId === x.w.tn.tenantId && o.code === 'no_connection')).toBe(true);
    const sim = simOf(r, x.w, 'meta');
    // the connection is made, and the item that its wake queued is lost (it died): the hourly check finds the open row
    await connect(r, x.w, 'meta');
    await root.query(
      `update platform.work_item set state = 'dead' where tenant_id = $1 and kind = 'ad_results.send'`,
      [x.w.tn.tenantId],
    );
    expect(await senderItems(r, x.w.tn.tenantId, 'meta')).toBe(0);
    await settle(r);
    expect(sim.controls.requests(), 'nobody was woken').toBe(0);
    expect(await hourly(x.w), 'the hourly check wakes it').toBeGreaterThanOrEqual(1);
    expect(await senderItems(r, x.w.tn.tenantId, 'meta')).toBe(1);
    await settle(r);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted');
    expect(counted(sim, x)).toBe(1);
    // nothing open and nothing queued: the check does nothing; and it does not queue a second item for one it has
    expect(await hourly(x.w)).toBe(0);
  });

  it('a business without a sender opened for it (no simulator): rows stay as they are, operations are told, the check comes back', async () => {
    const x = await ready(r, 'nosender');
    r.senders = false;
    try {
      await connect(r, x.w, 'meta');
      await tick(r, 10 * MINUTE);
      expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'waiting', attempts: 0, turn: 0 });
      expect(r.ops.some((o) => o.tenantId === x.w.tn.tenantId && o.code === 'no_sender')).toBe(true);
      expect(await hourly(x.w)).toBeGreaterThanOrEqual(1);
    } finally {
      r.senders = true;
    }
    const sim = simOf(r, x.w, 'meta');
    await tick(r, MINUTE);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted');
    expect(counted(sim, x)).toBe(1);
  });
});

describe('blocked', () => {
  it("the first request is answered blocked: the row and the channel's other waiting rows end platform_blocked, no more requests leave, the connection says blocked, the administrators are told", async () => {
    const a = await ready(r, 'blocked');
    const b = await ready(r, 'blocked-2', { like: a });
    const boss = await admin(r, a.w, 'blocked');
    const sim = simOf(r, a.w, 'meta');
    sim.controls.block(true);
    const conn = await connect(r, a.w, 'meta');
    await settle(r);
    await tick(r, 10 * MINUTE);
    for (const x of [a, b]) {
      const row = await rowOf(r, x.rowId);
      expect(row, 'a row that was never tried is not_sent').toMatchObject({
        state: 'not_sent',
        reason: 'platform_blocked',
      });
      expect(row.finished_at).not.toBeNull();
    }
    expect(sim.controls.requests()).toBe(1);
    expect((await health(a.w.tn.tenantId, conn.id))?.health).toBe('blocked');
    expect(noticesTo(boss, 'ad_results_blocked')).toHaveLength(1);
    await tick(r, 3 * HOUR);
    expect(sim.controls.requests()).toBe(1);
  });
});

describe('the channels do not stop each other', () => {
  it('a WhatsApp connection that is unhealthy: a Meta main result still goes, the WhatsApp one waits without an attempt', async () => {
    const main = await ready(r, 'channels');
    const wa = await ready(r, 'channels-wa', { kind: 'whatsapp', like: main });
    const sim = simOf(r, main.w, 'meta');
    const mainConn = await connect(r, main.w, 'meta', 'results');
    const waConn = await connect(r, main.w, 'meta', 'whatsapp');
    await t.db.withTenant(main.w.tn.tenantId, (tx) =>
      setAdConnectionHealth(tx, clock.now(), waConn.id, 'access_expired', 'expired'),
    );
    expect(mainConn.id).not.toBe(waConn.id);
    await settle(r);
    await until(r, async () => (await rowOf(r, main.rowId)).state === 'accepted');
    expect(counted(sim, main)).toBe(1);
    expect(await rowOf(r, wa.rowId)).toMatchObject({ state: 'waiting', attempts: 0, first_attempt_at: null });
    expect(counted(sim, wa)).toBe(0);
    // healthy again: it goes
    await t.db.withTenant(main.w.tn.tenantId, (tx) =>
      setAdConnectionHealth(
        tx,
        clock.now(),
        waConn.id,
        'ok',
        null,
        adResultWakeOf(() => r.reg, clock),
      ),
    );
    await until(r, async () => (await rowOf(r, wa.rowId)).state === 'accepted');
    expect(counted(sim, wa)).toBe(1);
  });
});

describe('a result the platform took', () => {
  it('is asked about later and ends accepted; it never counts twice', async () => {
    const x = await ready(r, 'taken', { kind: 'google' });
    const sim = simOf(r, x.w, 'google');
    sim.controls.will({ kind: 'take' });
    await connect(r, x.w, 'google');
    await settle(r);
    const taken = await rowOf(r, x.rowId);
    expect(taken).toMatchObject({ state: 'checking', attempts: 1 });
    expect(taken.request_id).not.toBeNull();
    expect(taken.first_attempt_at).not.toBeNull();
    expect((taken.next_attempt_at as Date).getTime()).toBeGreaterThan(clock.now().getTime());
    await tick(r, 31 * MINUTE + 5_000);
    expect((await rowOf(r, x.rowId)).state, 'the platform is still working').toBe('checking');
    sim.controls.settleTaken();
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', {
      stepMs: 30 * MINUTE,
      max: 12,
    });
    expect(counted(sim, x)).toBe(1);
    expect(sim.controls.received(), 'asking is not sending again').toHaveLength(1);
  });

  it('a sender that cannot ask ends the row unknown (no answer) and operations are told', async () => {
    const x = await ready(r, 'nocheck', { kind: 'google' });
    const sim = simOf(r, x.w, 'google');
    // the same platform, without the question
    const key = `${x.w.tn.tenantId}:google`;
    r.sims.set(key, {
      controls: sim.controls,
      sender: { platform: sim.sender.platform, limits: sim.sender.limits, send: sim.sender.send },
    });
    sim.controls.will({ kind: 'take' });
    await connect(r, x.w, 'google');
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'unknown', {
      stepMs: 30 * MINUTE,
      max: 6,
    });
    expect(await rowOf(r, x.rowId)).toMatchObject({
      state: 'unknown',
      reason: 'no_answer',
      next_attempt_at: null,
    });
    expect(r.ops.some((o) => o.tenantId === x.w.tn.tenantId && o.code === 'no_check')).toBe(true);
  });

  it('the platform says later at the question: sent again with the same event id; refused at the question: refused', async () => {
    const x = await ready(r, 'taken-later', { kind: 'google' });
    const sim = simOf(r, x.w, 'google');
    sim.controls.will({ kind: 'take' });
    sim.controls.checkWill({ kind: 'later', retryAt: new Date(clock.now().getTime() + HOUR) });
    await connect(r, x.w, 'google');
    await settle(r);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', {
      stepMs: 15 * MINUTE,
      max: 20,
    });
    expect(counted(sim, x)).toBe(1);
    expect(sim.controls.received().map((m) => m.message.eventId)).toEqual([x.eventId, x.eventId]);

    const y = await ready(r, 'taken-refused', { kind: 'google' });
    const simY = simOf(r, y.w, 'google');
    simY.controls.will({ kind: 'take' });
    simY.controls.checkWill({ kind: 'refuse', code: 'bad_click' });
    await connect(r, y.w, 'google');
    await until(r, async () => (await rowOf(r, y.rowId)).state === 'refused', {
      stepMs: 15 * MINUTE,
      max: 20,
    });
    expect(await rowOf(r, y.rowId)).toMatchObject({
      state: 'refused',
      reason: 'platform_refused',
      provider_code: 'bad_click',
    });
  });

  it('M16-14b: the platform cannot say at the question (not_known): the row ends unknown (no answer), never accepted or refused, and is not sent again', async () => {
    const x = await ready(r, 'taken-not-known', { kind: 'google' });
    const sim = simOf(r, x.w, 'google');
    sim.controls.will({ kind: 'take' });
    sim.controls.checkWill({ kind: 'not_known' });
    await connect(r, x.w, 'google');
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'unknown', {
      stepMs: 15 * MINUTE,
      max: 20,
    });
    expect(await rowOf(r, x.rowId)).toMatchObject({
      state: 'unknown',
      reason: 'no_answer',
      next_attempt_at: null,
    });
    expect(sim.controls.received(), 'not sent again').toHaveLength(1);
  });

  it('M16-14b: questions answered busy past the 24 hours end the row unknown (no answer); it does not stay checking for ever', async () => {
    const x = await ready(r, 'taken-busy', { kind: 'google' });
    const sim = simOf(r, x.w, 'google');
    sim.controls.will({ kind: 'take' });
    sim.controls.checkWill(...Array.from({ length: 200 }, () => ({ kind: 'busy' }) as const));
    await connect(r, x.w, 'google');
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'unknown', {
      stepMs: HOUR,
      max: 48,
    });
    expect(await rowOf(r, x.rowId)).toMatchObject({
      state: 'unknown',
      reason: 'no_answer',
      next_attempt_at: null,
    });
    expect(sim.controls.received(), 'not sent again').toHaveLength(1);
  });
});

describe('busy', () => {
  it('a busy answer slows the whole platform down: the next request waits, there is no busy loop', async () => {
    const x = await ready(r, 'busyslow');
    const y = await ready(r, 'busyslow-2', { like: x });
    const sim = simOf(r, x.w, 'meta');
    sim.controls.will({ kind: 'busy', taken: 'no', retryAt: null });
    await connect(r, x.w, 'meta');
    r.claims.length = 0;
    await settle(r);
    expect(sim.controls.requests(), 'one request, then the platform is left alone').toBe(1);
    await tick(r, 30_000);
    expect(sim.controls.requests(), 'nothing before the slow-down ends (one minute)').toBe(1);
    expect(sendClaims(x.w.tn.tenantId)).toBeLessThanOrEqual(4);
    await until(
      r,
      async () =>
        (await rowOf(r, x.rowId)).state === 'accepted' && (await rowOf(r, y.rowId)).state === 'accepted',
      {
        stepMs: 20_000,
        max: 12,
      },
    );
    expect(counted(sim, x)).toBe(1);
    expect(counted(sim, y)).toBe(1);
  });
});

describe('a stored id the platform cannot take', () => {
  it('ends that one row (no_click_id), tells operations (a code only), and the next result still goes: one bad row never stops the sender', async () => {
    const bad = await ready(r, 'badid');
    const good = await ready(r, 'badid-2', { like: bad });
    await root.query(`update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1`, [
      bad.leadId,
      'not-a-lead-id',
    ]);
    const sim = simOf(r, bad.w, 'meta');
    await connect(r, bad.w, 'meta');
    await settle(r);
    await until(r, async () => (await rowOf(r, good.rowId)).state === 'accepted', {
      stepMs: 20_000,
      max: 12,
    });
    expect(await rowOf(r, bad.rowId)).toMatchObject({
      state: 'not_sent',
      reason: 'no_click_id',
      attempts: 0,
    });
    expect(counted(sim, good)).toBe(1);
    expect(sim.controls.requests()).toBe(1);
    expect(r.ops.some((o) => o.tenantId === bad.w.tn.tenantId && o.code === 'invalid_message')).toBe(true);
    const failed = await root.query(
      `select count(*)::int as n from platform.work_item where tenant_id = $1 and kind = 'ad_results.send' and last_error_code is not null`,
      [bad.w.tn.tenantId],
    );
    expect(Number(failed.rows[0].n), 'the work item did not fail').toBe(0);
  });
});
