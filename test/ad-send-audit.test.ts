// M16-12a part 2a, the audit's gaps. Real worker on real PostgreSQL 18, a simulated platform that a test can hold in the air.
//   1. a connection swapped while a request is in the air, then a LATE `blocked` or `access_expired` (also a switch from test to live
//      during the call): the answer belongs to the OLD connection; the waiting rows and the health of the NEW connection stay as they
//      were and the rows go over the new one
//   2. the connection swapped between the check and the request: no request, the attempt is given back; the sender hands the port the
//      connection id and the secret reference of ITS OWN turn (after a swap the new ones)
//   3. erasure of a lead with two expired `sending` rows against a turn, 20 rounds: no deadlock; a new event for the record while a
//      request hangs does not wait for the call
//   4. a question about a taken result after an erasure sends nothing (and an answer that arrives later writes nothing)
//   5. with the ad-result group capped, one business never gets more than `perTenantPerRound` items in one claim round
//   6. no sender in this process (the worker without a simulator): the hourly check wakes nothing; with one, it does
// Not covered: the order inside one transaction between the check and a QUESTION about a taken result (no hook exists there).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { composeWorkerRuntime, startHourlySweeps } from '../src/app/worker.ts';
import { activeAdConnection, getAdConnection, wakeAdResultSender } from '../src/modules/adresult/index.ts';
import { adSharingState } from '../src/modules/contact/index.ts';
import { TASK_OVERDUE_SWEEP_KIND } from '../src/modules/task/overdue.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { KIND_GROUP_CAP, POOL_CONCURRENCY } from '../src/platform/runtime/index.ts';
import { enqueue } from '../src/platform/work/index.ts';
import {
  admin,
  business,
  connect,
  counted,
  erase,
  HOUR,
  holdingSender,
  MINUTE,
  mode,
  move,
  newLead,
  poolOf,
  ready,
  rowOf,
  rule,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  throwingAfterArrival,
  tick,
  until,
  word,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2033-06-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 14 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock, { requestMs: 60_000 });
  r.reg.register({
    name: 'test.partner_hook',
    pool: 'c',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 30_000,
    timeoutMs: 10_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      await ctx.inTenant((tx) => ctx.completeIn(tx));
      return { status: 'done' };
    },
  });
}, 120_000);
afterAll(async () => {
  vi.useRealTimers();
  await t?.dispose();
});

const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));
const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, pause(ms).then(() => Promise.reject(new Error(`${what}: took longer than ${ms} ms`)))]);
const gateOf = () => {
  let open!: () => void;
  const promise = new Promise<void>((res) => {
    open = res;
  });
  return { promise, open };
};
const connectionOf = (w: { tn: { tenantId: string } }, id: string) =>
  t.db.withTenant(w.tn.tenantId, (tx) => getAdConnection(tx, id));
const strings = (v: unknown, out: string[] = []): string[] => {
  if (typeof v === 'string') out.push(v);
  else if (v && typeof v === 'object' && !(v instanceof AbortSignal) && !(v instanceof Date))
    for (const x of Object.values(v)) strings(x, out);
  return out;
};
const DIGITS = '1234567890123456';

describe('a late answer belongs to the connection it was sent over', () => {
  it.each([
    ['blocked', { kind: 'blocked' as const }, 'ad_results_blocked'],
    [
      'access_expired',
      { kind: 'access_expired' as const, code: 'expired' as const },
      'ad_results_access_expired',
    ],
  ])(
    'the connection is swapped during the call, then a late %s: the new connection stays healthy, the waiting rows are not ended, nobody is told',
    async (_n, answer, notice) => {
      const x = await ready(r, `late-${answer.kind}`);
      const y = await ready(r, `late-${answer.kind}-2`, { like: x });
      const boss = await admin(r, x.w, `late${answer.kind}`.replace('_', ''));
      const h = holdingSender(r, x.w, 'meta');
      await connect(r, x.w, 'meta');
      const held = h.hold();
      const pool = poolOf(r, 'c', `late-${answer.kind}`);
      await pool.dispatchOnce();
      await within(held.entered, 10_000, 'the request never left');
      const fresh = await connect(r, x.w, 'meta'); // a swap during the call
      held.answer(answer);
      await within(pool.stop(), 10_000, 'the pool did not stop');
      const c = await connectionOf(x.w, fresh.id);
      expect(c, 'the new connection').toMatchObject({ status: 'active', health: 'ok' });
      expect(await rowOf(r, y.rowId)).not.toMatchObject({ reason: 'platform_blocked' });
      expect(
        (await rowOf(r, y.rowId)).state,
        "a waiting row is not ended by the old connection's answer",
      ).not.toBe('not_sent');
      expect(r.mail.adminNotices.filter((m) => m.to === boss && m.kind === notice)).toHaveLength(0);
      // the rows go over the new connection
      await until(r, async () => (await rowOf(r, y.rowId)).state === 'accepted', { stepMs: 31_000, max: 10 });
      expect(counted(simOf(r, x.w, 'meta'), y)).toBe(1);
      expect((await connectionOf(x.w, fresh.id))?.health).toBe('ok');
    },
  );

  it.each([
    ['blocked', { kind: 'blocked' as const }],
    ['access_expired', { kind: 'access_expired' as const, code: 'expired' as const }],
  ])(
    'a late %s of the old connection after a swap: that very row goes again over the NEW connection and counts once',
    async (_n, answer) => {
      const x = await ready(r, `again-${answer.kind}`);
      const h = holdingSender(r, x.w, 'meta');
      const old = await connect(r, x.w, 'meta');
      const held = h.hold();
      const pool = poolOf(r, 'c', `again-${answer.kind}`);
      await pool.dispatchOnce();
      await within(held.entered, 10_000, 'the request never left');
      const fresh = await connect(r, x.w, 'meta');
      held.answer(answer);
      await within(pool.stop(), 10_000, 'the pool did not stop');
      await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 10 });
      expect(counted(simOf(r, x.w, 'meta'), x), 'counted once').toBe(1);
      expect(h.options).toHaveLength(2);
      expect(strings(h.options[0] ?? {})).toContain(old.id);
      expect(strings(h.options[1] ?? {})).toContain(fresh.id);
      expect(strings(h.options[1] ?? {})).not.toContain(old.id);
      expect((await connectionOf(x.w, fresh.id))?.health).toBe('ok');
    },
  );

  it('a switch from test to live during the call, then a late `blocked` of the test connection: the live connection stays healthy and the live rows are not ended', async () => {
    const w = await business(r, 'testlive');
    await mode(r, w, 'meta', 'test');
    clock.advance(MINUTE);
    const target = `Lead${word()}`;
    await rule(r, w, { platform: 'meta', event: 'lead_received', target, waitMinutes: 0 });
    clock.advance(MINUTE);
    const first = await newLead(r, w, { click: 'meta' });
    await root.query(`update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1`, [
      first.id,
      DIGITS,
    ]);
    await settle(r);
    const liveConn = await connect(r, w, 'meta', 'results');
    const testConn = await connect(r, w, 'meta', 'test');
    const h = holdingSender(r, w, 'meta');
    const held = h.hold();
    const pool = poolOf(r, 'c', 'testlive');
    await pool.dispatchOnce();
    await within(held.entered, 10_000, 'the test request never left');
    // the business goes live and a live lead comes in while the test request hangs
    clock.advance(MINUTE);
    await mode(r, w, 'meta', 'live');
    clock.advance(MINUTE);
    const second = await newLead(r, w, { click: 'meta' });
    await root.query(`update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1`, [
      second.id,
      '2234567890123456',
    ]);
    await settle(r);
    held.answer({ kind: 'blocked' });
    await within(pool.stop(), 10_000, 'the pool did not stop');
    expect((await connectionOf(w, liveConn.id))?.health, 'the live connection').toBe('ok');
    const row = (
      await root.query('select id, state, reason, event_id from adresult.ad_result where inquiry_id = $1', [
        second.id,
      ])
    ).rows[0] as {
      id: string;
      state: string;
      reason: string | null;
      event_id: string;
    };
    expect(row.reason, 'the live row is not ended by the test connection').not.toBe('platform_blocked');
    await until(r, async () => (await rowOf(r, row.id)).state === 'accepted', { stepMs: 31_000, max: 10 });
    expect(simOf(r, w, 'meta').controls.counted(target, row.event_id, 'live')).toBe(1);
    void testConn;
  });
});

describe('the connection of the turn', () => {
  it('swapped between the check and the request: no request, the attempt is given back, and the row goes over the new connection', async () => {
    const x = await ready(r, 'swap-gap');
    const h = holdingSender(r, x.w, 'meta');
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
    const old = await connect(r, x.w, 'meta');
    try {
      const pool = poolOf(r, 'c', 'swap-gap');
      await pool.dispatchOnce();
      await within(entered.promise, 10_000, 'the turn never got there');
      let swapped = false;
      const swap = connect(r, x.w, 'meta').then(() => {
        swapped = true;
      }); // swapped while the turn is between its check and its request
      await Promise.race([swap, pause(1_500)]);
      const waitedForTurn = !swapped; // a design that locks the connection lets the swap wait for the turn
      gate.open();
      await within(swap, 10_000, 'the swap never finished');
      for (let i = 0; i < 200 && (await rowOf(r, x.rowId)).state === 'sending'; i++) await pause(25);
      await within(pool.stop(), 10_000, 'the pool did not stop');
      if (!waitedForTurn) {
        expect(h.options, 'no request over a connection that was swapped before the request').toHaveLength(0);
        expect(await rowOf(r, x.rowId)).toMatchObject({
          state: 'waiting',
          attempts: 0,
          first_attempt_at: null,
        });
      } else expect(strings(h.options[0] ?? {})).toContain(old.id); // the swap came after the turn: its request is the old one's
    } finally {
      delete r.check.sharing;
    }
    await until(r, async () => ['accepted', 'unknown'].includes((await rowOf(r, x.rowId)).state), {
      stepMs: 31_000,
      max: 10,
    });
    expect(counted(simOf(r, x.w, 'meta'), x)).toBe(1);
  });

  it("the port gets the connection id and the secret reference of the turn's own connection; after a swap, the new ones", async () => {
    const x = await ready(r, 'own-connection');
    const y = await ready(r, 'own-connection-2', { like: x });
    const h = holdingSender(r, x.w, 'meta');
    const first = await connect(r, x.w, 'meta');
    const active = await t.db.withTenant(x.w.tn.tenantId, (tx) => activeAdConnection(tx, 'meta', 'results'));
    expect(active?.connection.id).toBe(first.id);
    // only the first row goes now: the second waits for its time
    await root.query(`update adresult.ad_result set next_attempt_at = $2 where id = $1`, [
      y.rowId,
      new Date(clock.now().getTime() + HOURS(2)),
    ]);
    await settle(r);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 6 });
    expect(h.options).toHaveLength(1);
    const one = strings(h.options[0]);
    expect(one, 'the connection id of the turn').toContain(first.id);
    expect(one, 'the reference of its secret').toContain(active?.secretRef as string);
    // a swap: the next request carries the new connection and its reference, never the old ones
    const second = await connect(r, x.w, 'meta');
    const now = await t.db.withTenant(x.w.tn.tenantId, (tx) => activeAdConnection(tx, 'meta', 'results'));
    expect(now?.connection.id).toBe(second.id);
    await root.query(`update adresult.ad_result set next_attempt_at = $2 where id = $1`, [
      y.rowId,
      clock.now(),
    ]);
    await tick(r, 5_000);
    await until(r, async () => (await rowOf(r, y.rowId)).state === 'accepted', { stepMs: 31_000, max: 6 });
    expect(h.options).toHaveLength(2);
    const two = strings(h.options[1]);
    expect(two).toContain(second.id);
    expect(two).toContain(now?.secretRef as string);
    expect(two).not.toContain(first.id);
    expect(two).not.toContain(active?.secretRef as string);
  });
});

const HOURS = (n: number) => n * 3_600_000;

describe('an erasure and a turn at the same moment', () => {
  it('a lead with two expired `sending` rows erased against a turn, 20 rounds: no deadlock, both rows end erased', async () => {
    const w = await business(r, 'erase-race');
    await mode(r, w, 'meta', 'live');
    clock.advance(MINUTE);
    for (let i = 0; i < 2; i++)
      await rule(r, w, {
        platform: 'meta',
        event: 'lead_received',
        target: `Lead${word()}${i}`,
        waitMinutes: 0,
      });
    clock.advance(MINUTE);
    for (let round = 0; round < 20; round++) {
      const l = await newLead(r, w, { click: 'meta' });
      await root.query(`update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1`, [
        l.id,
        `3${String(round).padStart(15, '0')}`,
      ]);
      await settle(r);
      const ids = (
        await root.query('select id from adresult.ad_result where inquiry_id = $1 order by id', [l.id])
      ).rows.map((q) => q.id as string);
      expect(ids, `round ${round}`).toHaveLength(2);
      // both taken by a turn that died: the lease of the first id ends LATER than the second's (the opposite order of the ids)
      const base = clock.now().getTime();
      await root.query(
        `update adresult.ad_result set state = 'sending', turn = 1, attempts = 1,
                lease_until = case when id = $1 then $3::timestamptz else $4::timestamptz end where id = any($2::uuid[])`,
        [ids[0], ids, new Date(base - 1 * MINUTE), new Date(base - 5 * MINUTE)],
      );
      await t.db.withTenant(w.tn.tenantId, (tx) => wakeAdResultSender(tx, r.reg, clock, 'meta', clock.now()));
      const turn = poolOf(r, 'c', `erase-race-${round}`);
      await within(
        Promise.all([
          (async () => {
            await pause((round % 4) * 2);
            await erase(r, w, l.contactId);
          })(),
          turn.runOnce(),
        ]),
        20_000,
        `round ${round} (a deadlock?)`,
      );
      await settle(r);
      for (const id of ids) {
        const row = await rowOf(r, id);
        expect(row.reason, `round ${round}`).toBe('erased');
        expect(['unknown', 'not_sent']).toContain(row.state);
        expect(row.event_id).toBeNull();
      }
      clock.advance(10_000);
    }
  }, 180_000);

  it('a new event for the record (a lead is made, a stage move) while a request hangs does not wait for the call', async () => {
    const x = await ready(r, 'put-while-hanging', { event: 'won' });
    const h = holdingSender(r, x.w, 'meta');
    await connect(r, x.w, 'meta');
    const held = h.hold();
    const pool = poolOf(r, 'c', 'put-while-hanging');
    await pool.dispatchOnce();
    await within(held.entered, 10_000, 'the request never left');
    const l2 = await newLead(r, x.w, { click: 'meta' });
    await within(move(r, x.w, l2.id, 'won'), 8_000, 'the stage move waited for the call');
    await within(settle(r), 8_000, 'the consumer waited for the call');
    const rows = (await root.query('select state from adresult.ad_result where inquiry_id = $1', [l2.id]))
      .rows;
    expect(rows, 'the new event made its row while the request hung').toHaveLength(1);
    held.answer({ kind: 'accepted' });
    await within(pool.stop(), 10_000, 'the pool did not stop');
    expect((await rowOf(r, x.rowId)).state).toBe('accepted');
  });
});

describe('a question about a taken result after an erasure', () => {
  it('sends nothing, and an answer that comes back later writes nothing', async () => {
    const x = await ready(r, 'check-erased', { kind: 'google' });
    const sim = simOf(r, x.w, 'google');
    sim.controls.will({ kind: 'take' });
    await connect(r, x.w, 'google');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state).toBe('checking');
    expect(sim.controls.requests()).toBe(1);
    await erase(r, x.w, x.contactId);
    await tick(r, 30 * HOURS(1));
    expect(sim.controls.requests(), 'no question about an erased person').toBe(1);
    expect(await rowOf(r, x.rowId)).toMatchObject({
      state: 'unknown',
      reason: 'erased',
      request_id: null,
      event_id: null,
    });
  });

  it('a question already in the air when the person is erased: the answer writes nothing', async () => {
    const x = await ready(r, 'check-air', { kind: 'google' });
    const sim = simOf(r, x.w, 'google');
    sim.controls.will({ kind: 'take' });
    const h = holdingSender(r, x.w, 'google');
    await connect(r, x.w, 'google');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state).toBe('checking');
    const held = h.hold('check');
    const pool = poolOf(r, 'c', 'check-air');
    clock.advance(2 * HOURS(1));
    await pool.dispatchOnce();
    await within(held.entered, 10_000, 'the question never left');
    await erase(r, x.w, x.contactId);
    const ended = await rowOf(r, x.rowId);
    held.answer({ kind: 'accepted' });
    await within(pool.stop(), 10_000, 'the pool did not stop');
    expect(await rowOf(r, x.rowId)).toEqual(ended);
  });
});

describe('the claim round', () => {
  it('a business with several items does not take the places of other businesses: per business the bound is the in-flight cap, and the others get their senders in the same round', async () => {
    const big = await business(r, 'per-tenant-big');
    const b = await business(r, 'per-tenant-b');
    const c = await business(r, 'per-tenant-c');
    await t.db.withTenant(big.tn.tenantId, async (tx) => {
      for (let i = 0; i < 8; i++)
        await enqueue(tx, r.reg, clock, { kind: 'test.partner_hook', correlationId: uuidv7() });
      await wakeAdResultSender(tx, r.reg, clock, 'meta', clock.now());
      await wakeAdResultSender(tx, r.reg, clock, 'google', clock.now());
    });
    for (const w of [b, c])
      await t.db.withTenant(w.tn.tenantId, async (tx) => {
        await enqueue(tx, r.reg, clock, { kind: 'test.partner_hook', correlationId: uuidv7() });
        await wakeAdResultSender(tx, r.reg, clock, 'meta', clock.now());
      });
    r.poolOptions = { kindGroup: KIND_GROUP_CAP.c, perTenantPerRound: 2 };
    const rounds: Record<string, string[]>[] = [];
    try {
      const pool = poolOf(r, 'c', 'per-tenant', POOL_CONCURRENCY.c);
      for (let i = 0; i < 4; i++) {
        const got = await pool.dispatchOnce();
        const by: Record<string, string[]> = {};
        for (const g of got) {
          by[g.tenantId] = [...(by[g.tenantId] ?? []), g.kind];
        }
        rounds.push(by);
        await pause(200);
      }
      await pool.stop();
    } finally {
      r.poolOptions = {};
    }
    const cap = Math.max(1, Math.ceil(POOL_CONCURRENCY.c / 2));
    for (const [i, by] of rounds.entries())
      expect(
        by[big.tn.tenantId]?.length ?? 0,
        `round ${i}: the big business holds at most the in-flight cap`,
      ).toBeLessThanOrEqual(cap);
    // the others are not crowded out: within the first two rounds (one with the senders first, one with the others first) each
    // gets its sender and its hook
    for (const w of [b, c]) {
      const got = rounds.slice(0, 2).flatMap((by) => by[w.tn.tenantId] ?? []);
      expect(got.sort(), `${w.tn.tenantId.slice(0, 6)}: sender and hook in the first two rounds`).toEqual(
        ['ad_results.send', 'test.partner_hook'].sort(),
      );
    }
  });
});

describe('the hourly check without a sender', () => {
  it('a worker with no sender wakes nothing; a worker with one wakes the sender of a business that has open results', async () => {
    const x = await ready(r, 'hourly-nosender');
    await root.query(
      `update platform.work_item set state = 'dropped' where tenant_id = $1 and kind = 'ad_results.send'`,
      [x.w.tn.tenantId],
    );
    const items = async () =>
      Number(
        (
          await root.query(
            `select count(*)::int as n from platform.work_item where tenant_id = $1 and kind = 'ad_results.send' and state in ('ready','claimed')`,
            [x.w.tn.tenantId],
          )
        ).rows[0].n,
      );
    expect(await items()).toBe(0);
    const baseLog = createLogger({ clock, destination: { write: () => true } as never });
    const sweep = async (simulator: boolean) => {
      const config = loadConfig({ ...process.env, CRM_HTTP_PORT: '0' });
      const { registry } = composeWorkerRuntime({
        config: simulator ? config : { ...config, adResultsSimulator: undefined },
        db: t.db,
        clock,
        logger: baseLog,
      });
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const timer = startHourlySweeps({
        db: t.db,
        registry,
        catalogue: platformPermissions(),
        clock,
        log: baseLog.with({ tenantId: 'platform', correlationId: 'test' }),
        baseLog,
      });
      try {
        // the round has gone past this business when its daily sweep is armed; then a moment for the rest of its checks
        for (let i = 0; i < 400; i++) {
          const armed = await root.query(
            `select 1 from platform.work_item where tenant_id = $1 and kind = $2`,
            [x.w.tn.tenantId, TASK_OVERDUE_SWEEP_KIND],
          );
          if (armed.rows.length > 0) break;
          await pause(50);
        }
        await pause(1_500);
      } finally {
        clearInterval(timer);
        vi.useRealTimers();
      }
    };
    await sweep(false);
    expect(await items(), 'no sender in this process: nothing is woken').toBe(0);
    await sweep(true);
    expect(await items(), 'with a sender: the open result gets its sender').toBe(1);
  }, 120_000);
});

describe('from the independent review', () => {
  it.each([
    ['meta', 'meta' as const],
    ['whatsapp', 'whatsapp' as const],
  ])(
    '%s: a 429, then a turn that dies between the check and the request: the result still goes out once and counts once',
    async (_n, kind) => {
      const x = await ready(r, `m1-${kind}`, { kind });
      const sim = simOf(r, x.w, x.platform);
      sim.controls.will({ kind: 'busy', retryAt: null, taken: 'no' });
      await connect(r, x.w, x.platform, kind === 'whatsapp' ? 'whatsapp' : 'results');
      await settle(r);
      expect(await rowOf(r, x.rowId), 'the 429 gave the attempt back').toMatchObject({
        state: 'waiting',
        attempts: 0,
        first_attempt_at: null,
      });
      // what the check commits (sending, turn + 1, attempts + 1, a lease) and then the worker dies before the request is written
      const leaseEnd = new Date(clock.now().getTime() + 60_000);
      await root.query(
        `update adresult.ad_result set state = 'sending', turn = turn + 1, attempts = attempts + 1, lease_until = $2,
                last_attempt_at = case when first_attempt_at is null then null else last_attempt_at end where id = $1`,
        [x.rowId, leaseEnd],
      );
      expect((await rowOf(r, x.rowId)).first_attempt_at, 'nothing was tried yet').toBeNull();
      clock.advance(2 * MINUTE);
      await t.db.withTenant(x.w.tn.tenantId, (tx) =>
        wakeAdResultSender(tx, r.reg, clock, x.platform, clock.now()),
      );
      await until(
        r,
        async () =>
          (await rowOf(r, x.rowId)).state !== 'sending' && (await rowOf(r, x.rowId)).state !== 'waiting',
        {
          stepMs: 31_000,
          max: 12,
        },
      );
      const after = await rowOf(r, x.rowId);
      expect(after.state, 'nothing ever reached the platform, so it must go out').toBe('accepted');
      expect(after.first_attempt_at).not.toBeNull();
      expect(counted(sim, x)).toBe(1);
      await tick(r, 2 * HOUR);
      expect(counted(sim, x), 'and never again').toBe(1);
    },
  );

  it('Google: the answer is lost, then taken, then refused at the question: unknown / platform_refused, and the lost try stays counted', async () => {
    const x = await ready(r, 'm2-check-refused', { kind: 'google' });
    const sim = simOf(r, x.w, 'google');
    sim.controls.will({ kind: 'lose' }, { kind: 'take' });
    sim.controls.checkWill({ kind: 'refuse', code: 'bad_click' });
    await connect(r, x.w, 'google');
    await until(r, async () => ['refused', 'unknown', 'accepted'].includes((await rowOf(r, x.rowId)).state), {
      stepMs: 15 * MINUTE,
      max: 40,
    });
    const row = await rowOf(r, x.rowId);
    expect(counted(sim, x), 'the platform counted the lost try').toBe(1);
    expect(row).toMatchObject({ state: 'unknown', reason: 'platform_refused' });
  });

  it.each([
    ['whatsapp', 'whatsapp' as const],
    ['meta', 'meta' as const],
  ])(
    '%s: an unexpected error of the sender after the platform took the event: never counted twice',
    async (_n, kind) => {
      const x = await ready(r, `l1-${kind}`, { kind });
      const sim = simOf(r, x.w, x.platform);
      sim.controls.will({ kind: 'lose' });
      throwingAfterArrival(r, x.w, x.platform);
      await connect(r, x.w, x.platform, kind === 'whatsapp' ? 'whatsapp' : 'results');
      const ops = r.ops.length;
      await settle(r);
      await tick(r, 5 * HOUR);
      expect(
        counted(sim, x),
        'the platform counted it once and is never asked again before the repeat window',
      ).toBe(1);
      if (kind === 'whatsapp') {
        expect(await rowOf(r, x.rowId), 'a repeat is never safe for this channel').toMatchObject({
          state: 'unknown',
        });
        expect(sim.controls.requests()).toBe(1);
      }
      expect(
        r.ops.slice(ops).map((o) => o.code),
        'operations hear a code only',
      ).toContain('our_error');
    },
  );

  it('`blocked` also ends the taken results of that channel that wait for their question: unknown / platform_blocked', async () => {
    const x = await ready(r, 'l4-blocked', { kind: 'google' });
    const y = await ready(r, 'l4-blocked-2', { kind: 'google', like: x });
    const sim = simOf(r, x.w, 'google');
    await root.query(`update adresult.ad_result set next_attempt_at = $2 where id = $1`, [
      y.rowId,
      new Date(clock.now().getTime() + 2 * HOUR),
    ]);
    sim.controls.will({ kind: 'take' });
    await connect(r, x.w, 'google');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state, 'the first row is taken').toBe('checking');
    sim.controls.block(true);
    await root.query(`update adresult.ad_result set next_attempt_at = $2 where id = $1`, [
      y.rowId,
      clock.now(),
    ]);
    await t.db.withTenant(x.w.tn.tenantId, (tx) =>
      wakeAdResultSender(tx, r.reg, clock, 'google', clock.now()),
    );
    await tick(r, 10 * MINUTE);
    expect(await rowOf(r, y.rowId)).toMatchObject({ state: 'not_sent', reason: 'platform_blocked' });
    expect(await rowOf(r, x.rowId), 'the taken row cannot be asked about any more').toMatchObject({
      state: 'unknown',
      reason: 'platform_blocked',
    });
  });
});
