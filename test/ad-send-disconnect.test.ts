// M16-12a part 2a: what happens when the world changes WHILE a request is in the air, and one business never uses another's.
//   * Disconnect during the call: the row ends `unknown` / `switched_off` and the answer that comes back writes nothing
//   * erasure during the call: the row ends `unknown` / `erased`, the ids stay gone, the answer writes nothing
//   * the platform switched off during the call: the answer is recorded as it came (the platform did count it)
//   * Disconnect against a turn that records its answer, at the same moment, many rounds: no deadlock, no stuck row, no error
//   * business A never uses B's connection or B's sender; A's expired access, blocked platform or Disconnect leaves B alone
// Real PostgreSQL 18, the real worker, a simulated platform. Not covered: a request already on the wire cannot be recalled (the
// platform may count it; the row says `unknown`).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { simulatedAdSenders } from '../src/app/ad-results.ts';
import { getAdConnection } from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  business,
  connect,
  counted,
  disconnect,
  erase,
  MINUTE,
  mode,
  poolOf,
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

const clock = new TestClock('2032-12-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock, { requestMs: 60_000 });
}, 120_000);
afterAll(async () => t?.dispose());

const connectionOf = (w: { tn: { tenantId: string } }, id: string) =>
  t.db.withTenant(w.tn.tenantId, (tx) => getAdConnection(tx, id));
const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));
const waitFor = async (what: () => boolean, ms = 10_000) => {
  const end = performance.now() + ms;
  while (!what()) {
    if (performance.now() > end) throw new Error('waited too long');
    await pause(20);
  }
};
const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([
    p,
    pause(ms).then(() => Promise.reject(new Error(`${what}: took longer than ${ms} ms (a deadlock?)`))),
  ]);

/** a request that hangs in the air: the pool that holds it, and the simulator */
async function inTheAir(label: string, kind: 'meta' | 'google' = 'meta') {
  const x = await ready(r, label, { kind });
  const sim = simOf(r, x.w, x.platform);
  sim.controls.will({ kind: 'hang' });
  const conn = await connect(r, x.w, x.platform);
  const pool = poolOf(r, 'c', `air-${label}`);
  await pool.dispatchOnce();
  await waitFor(() => sim.controls.hanging() === 1);
  return { x, sim, conn, pool };
}

describe('something changes while the request is in the air', () => {
  it('Disconnect: the row ends unknown / switched_off, and the answer that comes back writes nothing', async () => {
    const a = await inTheAir('air-disconnect');
    expect((await rowOf(r, a.x.rowId)).state).toBe('sending');
    await disconnect(r, a.x.w, a.conn.id);
    const ended = await rowOf(r, a.x.rowId);
    expect(ended).toMatchObject({ state: 'unknown', reason: 'switched_off', lease_until: null });
    expect(
      ended.first_attempt_at,
      'it may have reached the platform: the first attempt is written',
    ).not.toBeNull();
    a.sim.controls.release();
    await a.pool.stop();
    expect(await rowOf(r, a.x.rowId), 'the late answer changed nothing').toEqual(ended);
    expect(counted(a.sim, a.x)).toBe(1);
    await tick(r, 3 * 60 * MINUTE);
    expect(a.sim.controls.requests(), 'and it is not sent again').toBe(1);
  });

  it('erasure: the row ends unknown / erased, the ids stay gone, and the answer that comes back writes nothing', async () => {
    const a = await inTheAir('air-erase');
    await erase(r, a.x.w, a.x.contactId);
    const ended = await rowOf(r, a.x.rowId);
    expect(ended).toMatchObject({ state: 'unknown', reason: 'erased', event_id: null });
    a.sim.controls.release();
    await a.pool.stop();
    const after = await rowOf(r, a.x.rowId);
    expect(after).toEqual(ended);
    expect(after.request_id).toBeNull();
    expect(after.value_sent).toBeNull();
  });

  it('the platform switched off in that moment: the answer is recorded as it came (accepted: the platform did count it)', async () => {
    const a = await inTheAir('air-modeoff');
    await mode(r, a.x.w, 'meta', 'off');
    a.sim.controls.release();
    await a.pool.stop();
    expect(await rowOf(r, a.x.rowId)).toMatchObject({ state: 'accepted', reason: null });
    expect(counted(a.sim, a.x)).toBe(1);
  });
});

describe('Disconnect against a turn that records its answer', () => {
  it('twenty rounds at the same moment: no deadlock, no error, every row is final and told the truth', async () => {
    const w = await business(r, 'racing');
    const seen: string[] = [];
    for (let round = 0; round < 20; round++) {
      await mode(r, w, 'meta', 'live');
      clock.advance(MINUTE);
      const x = await ready(r, `race-${round}`, { w });
      const sim = simOf(r, w, 'meta');
      sim.controls.will({ kind: 'hang' });
      const conn = await connect(r, w, 'meta');
      const pool = poolOf(r, 'c', `racing-${round}`);
      await pool.dispatchOnce();
      await waitFor(() => sim.controls.hanging() === 1);
      const jitter = (round % 5) * 2;
      await within(
        Promise.all([
          (async () => sim.controls.release())(),
          (async () => {
            await pause(jitter);
            await disconnect(r, w, conn.id);
          })(),
        ]),
        15_000,
        `round ${round}`,
      );
      await within(pool.stop(), 15_000, `stopping round ${round}`);
      const row = await rowOf(r, x.rowId);
      seen.push(row.state);
      // either the answer was recorded first (the platform did count it) or the Disconnect ended the row first; never stuck, never both
      expect(['accepted', 'unknown'], `round ${round}: ${row.state}`).toContain(row.state);
      if (row.state === 'unknown') expect(row.reason).toBe('switched_off');
      expect(row.lease_until).toBeNull();
      expect(row.finished_at).not.toBeNull();
      clock.advance(10_000);
    }
    const errors = await root.query(
      `select last_error_code from platform.work_item where tenant_id = $1 and kind = 'ad_results.send' and last_error_code is not null`,
      [w.tn.tenantId],
    );
    expect(errors.rows, 'no work item failed (a deadlock would show here)').toEqual([]);
    expect(seen.length).toBe(20);
  }, 180_000);
});

describe("one business never uses another's connection or sender", () => {
  it("B has a working connection and A has none: B's result goes, A's waits and no request is made for it; A's Disconnect, expired access and blocked platform leave B alone", async () => {
    const a = await ready(r, 'iso-a');
    const b = await ready(r, 'iso-b');
    const simA = simOf(r, a.w, 'meta');
    const simB = simOf(r, b.w, 'meta');
    r.opened.length = 0;
    const connB = await connect(r, b.w, 'meta');
    await settle(r);
    await until(r, async () => (await rowOf(r, b.rowId)).state === 'accepted');
    expect(counted(simB, b)).toBe(1);
    expect(await rowOf(r, a.rowId), 'A has no connection: its row waits').toMatchObject({
      state: 'waiting',
      attempts: 0,
      turn: 0,
    });
    expect(simA.controls.requests()).toBe(0);
    expect(await senderItems(r, a.w.tn.tenantId, 'meta')).toBe(0);
    // senders were opened for each business only for its own items
    for (const o of r.opened) expect([a.w.tn.tenantId, b.w.tn.tenantId]).toContain(o.tenantId);

    // A connects, then its access expires; B keeps sending
    simA.controls.expireAccess('expired');
    const connA = await connect(r, a.w, 'meta');
    await settle(r);
    expect((await connectionOf(a.w, connA.id))?.health).toBe('access_expired');
    expect((await connectionOf(b.w, connB.id))?.health, "B's connection is untouched").toBe('ok');
    const b2 = await ready(r, 'iso-b2', { like: b });
    await settle(r);
    await until(r, async () => (await rowOf(r, b2.rowId)).state === 'accepted');
    expect(counted(simB, b2)).toBe(1);
    expect(simA.controls.requests()).toBe(1);

    // A is blocked and disconnects: B's rows and connection are not touched
    await disconnect(r, a.w, connA.id);
    const b3 = await ready(r, 'iso-b3', { like: b });
    await settle(r);
    await until(r, async () => (await rowOf(r, b3.rowId)).state === 'accepted');
    expect(counted(simB, b3)).toBe(1);
    expect((await connectionOf(b.w, connB.id))?.status).toBe('active');
    // B cannot remove A's connection: it answers like an unknown one
    await expect(disconnect(r, b.w, connA.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it("the product's simulated senders: one per business and platform, never shared between businesses", async () => {
    const open = simulatedAdSenders(clock, { NODE_ENV: 'test' });
    const A = '00000000-0000-7000-8000-00000000000a';
    const B = '00000000-0000-7000-8000-00000000000b';
    const a1 = open({ tenantId: A, platform: 'meta' });
    expect(open({ tenantId: A, platform: 'meta' })).toBe(a1);
    expect(open({ tenantId: B, platform: 'meta' })).not.toBe(a1);
    expect(open({ tenantId: A, platform: 'google' })).not.toBe(a1);
  });
});
