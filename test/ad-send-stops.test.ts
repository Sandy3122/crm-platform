// M16-12a part 2a: nothing leaves when it must not. The real worker on real PostgreSQL 18 against a simulated platform; every case
// ends with "the platform received no request" and the row's own reason.
//   * opt-out, erasure, mode off, a restore (also with an older export that held the setting), a business in maintenance: no request
//   * the answer to sharing cannot be read (a database error in that read): no request, the turn is rolled back, the attempt is not
//     counted, the row comes back later and then goes; the sender does not loop
//   * the change happens between the check and the request (a gate in the second read of sharing): erasure, Disconnect, opt-out ->
//     no request, the first attempt stays empty where nothing left
//   * test mode: only `test` requests reach the simulator, Meta uses its `test` connection, a test result is never sent live
//   * mutations that must fail on purpose: a restore BEFORE the live switch changes nothing, an opt-out is only for that person
// Not covered: a mode change between the check and the request (the order of reads inside one transaction cannot be hooked from
// outside; `stillGoes` refusing a changed mode is in test/ad-result-checks.test.ts), a request already in the air (it can still arrive).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adSharingState } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import {
  business,
  connect,
  counted,
  disconnect,
  erase,
  HOUR,
  MINUTE,
  maintenance,
  mode,
  newLead,
  poolOf,
  ready,
  rowOf,
  rule,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
  until,
  word,
} from './support/ad-sender.ts';
import { say } from './support/ad-sharing.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-10-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));
const gateOf = () => {
  let open!: () => void;
  const promise = new Promise<void>((res) => {
    open = res;
  });
  return { promise, open };
};
const sharing = () => ({ t: r.t, clock: r.clock, registry: r.runtime.registry });

describe('nothing leaves after these', () => {
  it("an opt-out: not sent, reason opted_out; another person's opt-out does not stop this one (mutation)", async () => {
    const a = await ready(r, 'optout');
    const b = await ready(r, 'optout-other', { like: a });
    const sim = simOf(r, a.w, 'meta');
    await say(sharing(), a.w.tn, a.contactId, 'no');
    await connect(r, a.w, 'meta');
    await settle(r);
    await until(r, async () => (await rowOf(r, b.rowId)).state === 'accepted');
    expect(await rowOf(r, a.rowId)).toMatchObject({
      state: 'not_sent',
      reason: 'opted_out',
      attempts: 0,
      first_attempt_at: null,
    });
    expect(counted(sim, a)).toBe(0);
    expect(counted(sim, b), "the other person's result goes").toBe(1);
    expect(sim.controls.requests()).toBe(1);
  });

  it('an erased person: the row ends erased and no request leaves', async () => {
    const x = await ready(r, 'erased');
    const sim = simOf(r, x.w, 'meta');
    await erase(r, x.w, x.contactId);
    await connect(r, x.w, 'meta');
    await tick(r, 5 * MINUTE);
    expect(sim.controls.requests()).toBe(0);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'not_sent', reason: 'erased', event_id: null });
  });

  it('the platform switched off before the turn: the row ends switched_off, no request', async () => {
    const x = await ready(r, 'modeoff');
    const sim = simOf(r, x.w, 'meta');
    await mode(r, x.w, 'meta', 'off');
    await connect(r, x.w, 'meta');
    await tick(r, 5 * MINUTE);
    expect(sim.controls.requests()).toBe(0);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'not_sent', reason: 'switched_off', attempts: 0 });
  });

  it('a restore: a result that happened before it is not sent (restored); a switch made before the restore counts as off, also for an older export; one made after goes (mutation)', async () => {
    const before = await ready(r, 'restore-before');
    const simB = simOf(r, before.w, 'meta');
    await root.query(`update platform.tenant set last_restore_at = $2 where id = $1`, [
      before.w.tn.tenantId,
      new Date(clock.now().getTime() - 30_000),
    ]);
    await connect(r, before.w, 'meta');
    await tick(r, 5 * MINUTE);
    expect(simB.controls.requests()).toBe(0);
    expect(await rowOf(r, before.rowId)).toMatchObject({ state: 'not_sent', reason: 'restored' });

    // an older export held a live setting whose switch is older than the restore; the result happened after the restore
    const old = await ready(r, 'restore-old-switch');
    const simO = simOf(r, old.w, 'meta');
    const setting = (
      await root.query(`select live_since from adresult.setting where tenant_id = $1 and platform = 'meta'`, [
        old.w.tn.tenantId,
      ])
    ).rows[0] as { live_since: Date };
    const occurred = (await rowOf(r, old.rowId)) as unknown as { next_attempt_at: Date };
    await root.query(`update platform.tenant set last_restore_at = $2 where id = $1`, [
      old.w.tn.tenantId,
      new Date(setting.live_since.getTime() + 30_000),
    ]);
    void occurred;
    await connect(r, old.w, 'meta');
    await tick(r, 5 * MINUTE);
    expect(simO.controls.requests(), 'live since before the restore counts as off').toBe(0);
    expect(await rowOf(r, old.rowId)).toMatchObject({ state: 'not_sent', reason: 'switched_off' });

    // mutation: a restore that happened BEFORE the switch changes nothing
    const fine = await ready(r, 'restore-earlier');
    const simF = simOf(r, fine.w, 'meta');
    await root.query(`update platform.tenant set last_restore_at = $2 where id = $1`, [
      fine.w.tn.tenantId,
      new Date(clock.now().getTime() - 3 * HOUR),
    ]);
    await connect(r, fine.w, 'meta');
    await settle(r);
    expect(await rowOf(r, fine.rowId)).toMatchObject({ state: 'accepted' });
    expect(simF.controls.requests()).toBe(1);
  });

  it('a business in maintenance: the sender is not even claimed, nothing is touched; after it, the row goes', async () => {
    const x = await ready(r, 'maintenance');
    const sim = simOf(r, x.w, 'meta');
    await connect(r, x.w, 'meta');
    await maintenance(r, x.w, true);
    r.claims.length = 0;
    await tick(r, 10 * MINUTE);
    expect(sim.controls.requests()).toBe(0);
    expect(
      r.claims.filter((c) => c.kind === 'ad_results.send' && c.tenantId === x.w.tn.tenantId),
    ).toHaveLength(0);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'waiting', attempts: 0, turn: 0 });
    await maintenance(r, x.w, false);
    await tick(r, 2 * MINUTE);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted');
    expect(sim.controls.requests()).toBe(1);
  });
});

describe('the answer to sharing cannot be read', () => {
  it('a database error in the read: the turn is rolled back, no request, the attempt is not counted, the sender does not loop, and the row goes once the read works', async () => {
    const x = await ready(r, 'unreadable');
    const sim = simOf(r, x.w, 'meta');
    let reads = 0;
    r.check.sharing = async (tx) => {
      reads++;
      await sql`select 1 / 0`.execute(tx.db); // a real error: the transaction is dead after it
      return 'none';
    };
    try {
      await connect(r, x.w, 'meta');
      r.claims.length = 0;
      await settle(r);
      const row = await rowOf(r, x.rowId);
      expect(sim.controls.requests()).toBe(0);
      expect(row).toMatchObject({
        state: 'waiting',
        attempts: 0,
        turn: 0,
        first_attempt_at: null,
        last_attempt_at: null,
      });
      expect((row.next_attempt_at as Date).getTime(), 'it comes back later').toBeGreaterThan(
        clock.now().getTime(),
      );
      // not a busy loop: nothing is claimed again before its time
      const first = r.claims.filter((c) => c.kind === 'ad_results.send').length;
      expect(first).toBeLessThanOrEqual(2);
      clock.advance(20_000);
      await settle(r);
      expect(r.claims.filter((c) => c.kind === 'ad_results.send').length).toBe(first);
      expect(reads).toBeLessThanOrEqual(2);
      // the read works again: the row goes, the same event id
      delete r.check.sharing;
      await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 10 });
      expect(counted(sim, x)).toBe(1);
    } finally {
      delete r.check.sharing;
    }
  });

  it('an error in the second read (right before the request): no request, nothing is lost: the row is given back and goes later', async () => {
    const x = await ready(r, 'unreadable-late');
    const sim = simOf(r, x.w, 'meta');
    let calls = 0;
    r.check.sharing = async (tx, contactId) => {
      calls++;
      if (calls === 2) await sql`select 1 / 0`.execute(tx.db);
      return adSharingState(tx, contactId);
    };
    try {
      await connect(r, x.w, 'meta');
      await settle(r);
      expect(sim.controls.requests()).toBe(0);
      const row = await rowOf(r, x.rowId);
      // given back at once, not left `sending` until the lease ends: waiting, the attempt given back, no lease, a time ahead
      expect(row).toMatchObject({
        state: 'waiting',
        attempts: 0,
        lease_until: null,
        first_attempt_at: null,
        last_attempt_at: null,
      });
      expect((row.next_attempt_at as Date).getTime()).toBeGreaterThan(clock.now().getTime());
      delete r.check.sharing;
      // nothing before its time
      await settle(r);
      expect(sim.controls.requests()).toBe(0);
      // whatever the first fault left behind (a lease, a wait), the row goes within two minutes of the platform clock
      await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 12 });
      expect(counted(sim, x)).toBe(1);
      expect(sim.controls.requests()).toBe(1);
    } finally {
      delete r.check.sharing;
    }
  });
});

describe('the change comes between the check and the request', () => {
  /** a turn whose second read of sharing (the one right before the request) waits for the gate; answers what to do while it waits */
  async function paused(label: string) {
    const x = await ready(r, label);
    const sim = simOf(r, x.w, 'meta');
    const entered = gateOf();
    const gate = gateOf();
    let calls = 0;
    r.check.sharing = async (tx, contactId) => {
      calls++;
      const a = await adSharingState(tx, contactId);
      if (calls === 2) {
        entered.open();
        await gate.promise;
      }
      return a;
    };
    const conn = await connect(r, x.w, 'meta');
    const pool = poolOf(r, 'c', `paused-${label}`);
    await pool.dispatchOnce();
    await Promise.race([
      entered.promise,
      pause(10_000).then(() => Promise.reject(new Error('the turn never got there'))),
    ]);
    const finish = async () => {
      gate.open();
      await pool.stop();
      delete r.check.sharing;
    };
    return { x, sim, conn, finish };
  }

  it('erased in that moment: no request leaves, the row stays erased, the first attempt stays empty', async () => {
    const p = await paused('gate-erase');
    try {
      expect((await rowOf(r, p.x.rowId)).state, 'the turn had made it sending').toBe('sending');
      await erase(r, p.x.w, p.x.contactId);
    } finally {
      await p.finish();
    }
    expect(p.sim.controls.requests()).toBe(0);
    const row = await rowOf(r, p.x.rowId);
    expect(row).toMatchObject({ state: 'unknown', reason: 'erased', event_id: null });
    expect(row.last_attempt_at, 'nothing was written as sent').toBeNull();
    await tick(r, 3 * HOUR);
    expect(p.sim.controls.requests()).toBe(0);
  });

  it('Disconnect in that moment: no request leaves, the row ends switched_off', async () => {
    const p = await paused('gate-disconnect');
    try {
      await disconnect(r, p.x.w, p.conn.id);
    } finally {
      await p.finish();
    }
    expect(p.sim.controls.requests()).toBe(0);
    expect(await rowOf(r, p.x.rowId)).toMatchObject({ state: 'unknown', reason: 'switched_off' });
    await tick(r, 3 * HOUR);
    expect(p.sim.controls.requests()).toBe(0);
  });

  it('an opt-out in that moment (the person said no): no request leaves', async () => {
    const x = await ready(r, 'gate-optout');
    const sim = simOf(r, x.w, 'meta');
    const entered = gateOf();
    const gate = gateOf();
    let calls = 0;
    r.check.sharing = async (tx, contactId) => {
      calls++;
      if (calls === 2) {
        entered.open();
        await gate.promise;
        return adSharingState(tx, contactId); // read after the person said no
      }
      return adSharingState(tx, contactId);
    };
    await connect(r, x.w, 'meta');
    const pool = poolOf(r, 'c', 'paused-optout');
    await pool.dispatchOnce();
    await entered.promise;
    await say(sharing(), x.w.tn, x.contactId, 'no');
    gate.open();
    await pool.stop();
    delete r.check.sharing;
    expect(sim.controls.requests()).toBe(0);
    await tick(r, 5 * MINUTE);
    expect(sim.controls.requests()).toBe(0);
    expect(await rowOf(r, x.rowId)).toMatchObject({ reason: 'opted_out' });
    expect((await rowOf(r, x.rowId)).first_attempt_at).toBeNull();
  });
});

describe('test mode never reaches a place that counts', () => {
  it('Meta test mode: the request is a test request over the `test` connection, counted apart; the row is `tested`; a live count stays 0', async () => {
    const w = await business(r, 'testmode');
    await mode(r, w, 'meta', 'test');
    clock.advance(MINUTE);
    const target = `Lead${word()}`;
    await rule(r, w, { platform: 'meta', event: 'lead_received', target, waitMinutes: 0 });
    clock.advance(MINUTE);
    const l = await newLead(r, w, { click: 'meta' });
    await root.query(
      `update inquiry.first_touch_identifier set meta_lead_id = '1234567890123456' where inquiry_id = $1`,
      [l.id],
    );
    await settle(r);
    const id = (await root.query('select id, event_id from adresult.ad_result where inquiry_id = $1', [l.id]))
      .rows[0] as {
      id: string;
      event_id: string;
    };
    const sim = simOf(r, w, 'meta');
    // only the live (results) connection: test mode has no connection of its own, so nothing goes
    await connect(r, w, 'meta', 'results');
    await tick(r, 5 * MINUTE);
    expect(sim.controls.requests(), 'a test never uses the live connection').toBe(0);
    await connect(r, w, 'meta', 'test');
    await settle(r);
    await until(r, async () => (await rowOf(r, id.id)).state === 'tested');
    expect(sim.controls.counted(target, id.event_id, 'live')).toBe(0);
    expect(sim.controls.counted(target, id.event_id, 'test')).toBe(1);
    expect(sim.controls.received().every((m) => m.mode === 'test')).toBe(true);
    // the row is final: switching to live later sends nothing for it
    await mode(r, w, 'meta', 'live');
    await tick(r, 10 * MINUTE);
    expect(sim.controls.counted(target, id.event_id, 'live')).toBe(0);
    expect((await rowOf(r, id.id)).state).toBe('tested');
  });

  it('a result that waited while the business was in test mode is not sent live when it switches to live', async () => {
    const w = await business(r, 'testthenlive');
    await mode(r, w, 'meta', 'test');
    clock.advance(MINUTE);
    const target = `Lead${word()}`;
    await rule(r, w, { platform: 'meta', event: 'lead_received', target, waitMinutes: 0 });
    clock.advance(MINUTE);
    const l = await newLead(r, w, { click: 'meta' });
    await settle(r);
    const row = (
      await root.query('select id, event_id from adresult.ad_result where inquiry_id = $1', [l.id])
    ).rows[0] as {
      id: string;
      event_id: string;
    };
    const sim = simOf(r, w, 'meta');
    clock.advance(MINUTE);
    await mode(r, w, 'meta', 'live');
    await connect(r, w, 'meta', 'results');
    await connect(r, w, 'meta', 'test');
    await tick(r, 10 * MINUTE);
    expect(sim.controls.counted(target, row.event_id, 'live'), 'never counted live').toBe(0);
    expect(sim.controls.requests()).toBe(0);
    expect(await rowOf(r, row.id)).toMatchObject({ state: 'not_sent', reason: 'before_live' });
  });
});
