// M16-12a part 2a: the sender in pool c next to partner webhooks (PADR-049). Real worker pool at production size (8 places, a tenant
// cap of 3, the ad-result group at most half), real time, real PostgreSQL 18, a simulated platform that hangs.
//   * five businesses whose platform hangs: at most 4 places are held by ad results, the partner work in the same pool goes on,
//     and no database transaction is open during the calls
//   * the other way round: a flood of slow partner work does not starve the ad results; when the hanging requests are released,
//     every result of the five is accepted, once
//   * the registration: the kind is in the product's registry with the declarations the plan names
// Not covered: the platform's own hang cut at 15 seconds (the rig sets a longer one here; the cut is in test/adresults-port.test.ts).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { KIND_GROUP_CAP, POOL_CONCURRENCY, TENANT_CAP } from '../src/platform/runtime/index.ts';
import { enqueue } from '../src/platform/work/index.ts';
import {
  business,
  connect,
  counted,
  idleInTransaction,
  poolOf,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
  simOf,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2033-01-10T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
let done: string[] = [];
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 14 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock, { requestMs: 120_000 });
  // stands for a partner webhook delivery: the same pool, the same priority class as the sender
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
      await new Promise((res) => setTimeout(res, slow));
      await ctx.inTenant((tx) => ctx.completeIn(tx));
      done.push(ctx.item.id);
      return { status: 'done' };
    },
  });
}, 120_000);
afterAll(async () => t?.dispose());

let slow = 0;
const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));
const waitFor = async (what: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = performance.now() + ms;
  while (!(await what())) {
    if (performance.now() > end) throw new Error('waited too long');
    await pause(25);
  }
};

describe('the pool', () => {
  it('five businesses whose platform hangs: ad results hold at most 4 of 8 places, partner work goes on, no transaction is open during the calls, and every result is accepted once after the release', async () => {
    const firms = [] as Awaited<ReturnType<typeof ready>>[];
    for (let i = 0; i < 5; i++) {
      const x = await ready(r, `pool-${i}`);
      simOf(r, x.w, 'meta').controls.willAlways({ kind: 'hang' });
      firms.push(x);
    }
    const hookers = [] as { tenantId: string }[];
    for (let i = 0; i < 3; i++) hookers.push((await business(r, `hook-${i}`)).tn);
    for (const x of firms) await connect(r, x.w, 'meta');
    r.poolOptions = { kindGroup: KIND_GROUP_CAP.c, inflightCapPerTenant: TENANT_CAP.c, pollMs: 40 };
    const pool = poolOf(r, 'c', 'full-pool', POOL_CONCURRENCY.c);
    slow = 0;
    done = [];
    const hanging = () => firms.reduce((n, x) => n + simOf(r, x.w, 'meta').controls.hanging(), 0);
    pool.start();
    try {
      await waitFor(() => hanging() >= 4);
      // the group is capped: never a fifth, however long we look
      let most = 0;
      for (let i = 0; i < 25; i++) {
        most = Math.max(most, hanging());
        await pause(40);
      }
      expect(most, 'at most half of pool c').toBe(4);
      // no database transaction is open while the requests are in the air
      expect(await idleInTransaction(r), 'no transaction open during a call').toBe(0);
      // partner work in the same pool goes on while four places hang
      const ids: string[] = [];
      for (const h of hookers)
        for (let i = 0; i < 3; i++)
          ids.push(
            (await t.db.withTenant(h.tenantId, (tx) =>
              enqueue(tx, r.reg, clock, { kind: 'test.partner_hook', correlationId: uuidv7() }),
            )) as string,
          );
      await waitFor(() => ids.every((id) => done.includes(id)), 15_000);
      expect(hanging(), 'the four still hang').toBe(4);
      // release: the fifth business gets its place too; every row ends accepted, once
      const release = async () => {
        for (const x of firms) simOf(r, x.w, 'meta').controls.willAlways(null);
        for (const x of firms) simOf(r, x.w, 'meta').controls.release();
      };
      await release();
      await waitFor(async () => {
        await release();
        for (const x of firms) if ((await rowOf(r, x.rowId)).state !== 'accepted') return false;
        return true;
      }, 30_000);
      for (const x of firms) {
        expect(counted(simOf(r, x.w, 'meta'), x)).toBe(1);
        expect(simOf(r, x.w, 'meta').controls.requests()).toBe(1);
      }
    } finally {
      // also after a failure: no business may go on hanging, it would take the places of the next test
      for (const x of firms) {
        simOf(r, x.w, 'meta').controls.willAlways(null);
        simOf(r, x.w, 'meta').controls.release();
      }
      await pool.stop();
      r.poolOptions = {};
    }
  }, 120_000);

  it('a flood of slow partner work does not starve the ad results: they are all accepted before the flood is over', async () => {
    const firms = [] as Awaited<ReturnType<typeof ready>>[];
    for (let i = 0; i < 4; i++) firms.push(await ready(r, `flood-${i}`));
    for (const x of firms) await connect(r, x.w, 'meta');
    const hookers = [] as { tenantId: string }[];
    for (let i = 0; i < 6; i++) hookers.push((await business(r, `flood-hook-${i}`)).tn);
    slow = 300;
    done = [];
    const ids: string[] = [];
    for (const h of hookers)
      for (let i = 0; i < 10; i++)
        ids.push(
          (await t.db.withTenant(h.tenantId, (tx) =>
            enqueue(tx, r.reg, clock, { kind: 'test.partner_hook', correlationId: uuidv7() }),
          )) as string,
        );
    r.poolOptions = { kindGroup: KIND_GROUP_CAP.c, inflightCapPerTenant: TENANT_CAP.c, pollMs: 40 };
    const pool = poolOf(r, 'c', 'flood-pool', POOL_CONCURRENCY.c);
    pool.start();
    try {
      // the senders pace themselves (a few seconds between requests of one business): move the platform clock along
      let accepted = false;
      const end = performance.now() + 40_000;
      while (!accepted && performance.now() < end) {
        clock.advance(4_000);
        await pause(150);
        accepted = (await Promise.all(firms.map((x) => rowOf(r, x.rowId)))).every(
          (row) => row.state === 'accepted',
        );
      }
      expect(accepted, 'every ad result was sent').toBe(true);
      expect(done.length, 'while partner work was still waiting').toBeLessThan(ids.length);
      await waitFor(() => ids.every((id) => done.includes(id)), 40_000);
    } finally {
      await pool.stop();
      r.poolOptions = {};
      slow = 0;
    }
    for (const x of firms) expect(counted(simOf(r, x.w, 'meta'), x)).toBe(1);
  }, 120_000);
});

describe('registration', () => {
  it("the product's registry has the kind with the declarations the plan names, and the worker's group cap is half of pool c", () => {
    const k = composeRuntime(t.db, clock).registry.get('ad_results.send');
    expect(k).toMatchObject({
      pool: 'c',
      priority: 3,
      orderingKey: 'required',
      expiry: { kind: 'never' },
      pause: { maintenance: 'hold', suspended: 'hold' },
      retry: { maxAttempts: 8, baseDelayMs: 1000, maxDelayMs: 60_000 },
      leaseMs: 60_000,
      timeoutMs: 45_000,
      deadLetterOwner: 'platform_operations',
    });
    expect(typeof k.onDeadLetter).toBe('function');
    const cap = KIND_GROUP_CAP.c;
    expect(cap?.cap).toBe(POOL_CONCURRENCY.c / 2);
    expect(cap?.has('ad_results.send')).toBe(true);
    expect(cap?.has('ad_results.event')).toBe(true);
    expect(cap?.has('webhook.deliver')).toBe(false);
  });
});
