// M12-13, proof A3's last open row: all 8 places of the real webhook pool (c) held by receivers that hang until the 15 s cut, while
// a send in pool a is not slowed and a fourth clinic still gets its turn. Real sender, real HTTP, real time. A file of its own
// with its own database: the other slow-receiver tests leave due deliveries behind, and pool c would take them first.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { POOL_CONCURRENCY } from '../src/platform/runtime/index.ts';
import { enqueue } from '../src/platform/work/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { Receiver, webhookRig } from './support/webhook-rig.ts';

const clock = new TestClock('2026-12-23T08:00:00Z');
const [hang, fourth] = [new Receiver(), new Receiver()];
let t: TestDb;
let rig: ReturnType<typeof webhookRig>;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  await Promise.all([hang, fourth].map((r) => r.start()));
  rig = webhookRig(t, clock, [hang, fourth]);
}, 60_000);
afterAll(async () => {
  for (const r of [hang, fourth]) r.stop();
  await t?.dispose();
});

const until = async (what: () => boolean | Promise<boolean>, ms: number) => {
  const end = performance.now() + ms;
  while (!(await what())) {
    if (performance.now() > end) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 50));
  }
};

// The bulkhead at production size: all 8 places of pool c held by receivers that hang until the 15 s cut, three clinics at their
// cap of 3 (one more wanted, so the pool is really full). Sizes are the ones `startWorkers` uses (POOL_CONCURRENCY, TENANT_CAP).
// Pool a polls every 100 ms here (production: 1 s), as in proof A3's bulkhead case, so the time measured is the wait behind pool c
// (none) and not the poll gap. The send in pool a is a test kind with a send's declaration, not the messaging module's own kind.
it('pool c full of 15 s hangs: a send in pool a runs at once and a fourth clinic gets its webhook within 20 s', async () => {
  rig.registry.register({
    name: 'test.transactional_send',
    pool: 'a',
    priority: 0,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 30_000,
    timeoutMs: 10_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      sendStartedAt = performance.now();
      await ctx.inTenant((tx) => ctx.completeIn(tx));
      return { status: 'done' };
    },
  });
  let sendStartedAt = 0;
  const first = await rig.side();
  const filling = [first, await rig.side(), await rig.side()];
  const lateClinic = await rig.side();
  hang.hits.length = 0;
  hang.mostOpen = 0;
  hang.answer = () => ({ status: 200, afterMs: 25_000 });
  for (const s of filling) for (let i = 0; i < 3; i++) await rig.endpoint(s, hang);
  await rig.endpoint(lateClinic, fourth);
  for (const s of filling) await rig.change(s, 2);

  // how many places of pool c are held right now, by the queue's own state
  const held = async () => {
    let n = 0;
    for (const s of filling) {
      const [row] = await rig.q<{ n: number }>(
        s.tenant,
        sql`select count(*)::int as n from platform.work_item where kind = 'webhook.deliver' and state = 'claimed'`,
      );
      n += row?.n ?? 0;
    }
    return n;
  };
  const poolC = rig.pool('c');
  const poolA = rig.pool('a', { concurrency: POOL_CONCURRENCY.a, pollMs: 100 });
  poolC.start();
  poolA.start();
  try {
    // eight places claimed and eight requests open (none cut yet: the cut comes at 15 s)
    await until(async () => hang.hits.length === 8 && (await held()) === POOL_CONCURRENCY.c, 20_000);
    const firstHang = performance.now();

    const enqueued = performance.now();
    const sendId = await t.db.withTenant(first.tenant.tenantId, (tx) =>
      enqueue(tx, rig.registry, clock, { kind: 'test.transactional_send', correlationId: uuidv7() }),
    );
    const sendState = async () =>
      (
        await rig.q<{ state: string }>(
          first.tenant,
          sql`select state from platform.work_item where id = ${sendId}`,
        )
      )[0]?.state;
    await until(async () => (await sendState()) === 'done', 5_000);
    const finished = performance.now() - enqueued;
    expect(sendStartedAt - enqueued).toBeLessThan(1_000);
    expect(finished).toBeLessThan(2_000);
    // all 8 places were held while the send ran, and still are
    expect(await held()).toBe(POOL_CONCURRENCY.c);
    expect(hang.hits).toHaveLength(8);
    expect(fourth.hits).toHaveLength(0);

    await rig.change(lateClinic);
    const sent = performance.now();
    await until(() => fourth.hits.length === 1, 30_000);
    const waited = performance.now() - sent;
    expect(waited).toBeLessThan(20_000);
    // it waited for a place: not before the first hang was cut at 15 s
    expect(performance.now() - firstHang).toBeGreaterThanOrEqual(14_000);
    console.log(
      `A3 full pool c: send started ${Math.round(sendStartedAt - enqueued)} ms, done ${Math.round(finished)} ms; fourth clinic served after ${Math.round(waited)} ms`,
    );
  } finally {
    await Promise.all([poolA.stop(), poolC.stop()]);
  }
}, 120_000);
