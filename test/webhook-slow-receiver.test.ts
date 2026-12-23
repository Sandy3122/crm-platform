// M12-13, proof A3's open row: a receiver that takes 25 s is cut at 15 s on the real sender and is `failing` after five, while
// the clinic's other endpoint and another clinic are not slowed (PADR-050, 049); and receivers that are slow but answer 200 leave
// room for a third clinic. Real time for the requests. That a full pool c does not touch the pool of the patients' messages is
// proof A3's bulkhead case (test/proofs/a3-work-queue.test.ts), not measured here.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { Receiver, webhookRig } from './support/webhook-rig.ts';

const clock = new TestClock('2026-12-23T08:00:00Z');
const [slow, quick, other] = [new Receiver(), new Receiver(), new Receiver()];
let t: TestDb;
let rig: ReturnType<typeof webhookRig>;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  await Promise.all([slow, quick, other].map((r) => r.start()));
  rig = webhookRig(t, clock, [slow, quick, other]);
}, 60_000);
afterAll(async () => {
  for (const r of [slow, quick, other]) r.stop();
  await t?.dispose();
});

const until = async (what: () => boolean | Promise<boolean>, ms: number) => {
  const end = performance.now() + ms;
  while (!(await what())) {
    if (performance.now() > end) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 50));
  }
};

it('25 s receiver: cut at 15 s, failing after five with one notice; the others get theirs at once', async () => {
  const [a, b] = [await rig.side(), await rig.side()];
  const bad = await rig.endpoint(a, slow);
  const good = await rig.endpoint(a, quick);
  await rig.endpoint(b, other);
  const cutAfter: number[] = [];
  slow.answer = () => ({ status: 200, afterMs: 25_000 });
  await rig.change(a, 6);
  await rig.change(b, 6);

  const pools = [rig.pool('c')];
  const started = performance.now();
  for (const p of pools) p.start();
  try {
    await until(() => slow.hits.length === 2, 10_000);
    // both places of the slow endpoint hang now
    await until(() => quick.hits.length === 6 && other.hits.length === 6, 10_000);
    expect(performance.now() - started).toBeLessThan(10_000);
    // and what comes during the hang goes at once too
    clock.advance(5_000);
    await rig.change(a);
    await rig.change(b);
    await until(() => quick.hits.length === 7 && other.hits.length === 7, 5_000);
    expect(slow.hits).toHaveLength(2);
    await until(async () => (await rig.health(a.tenant, bad.id))?.state === 'failing', 100_000);
  } finally {
    for (const p of pools) await p.stop();
  }
  expect(await rig.health(a.tenant, good.id)).toMatchObject({ state: 'healthy', failures: 0 });
  const tried = await rig.q<{ ms: number; error: string }>(
    a.tenant,
    sql`select last_duration_ms as ms, last_error as error from platform.webhook_delivery
         where endpoint_id = ${bad.id} and last_error is not null`,
  );
  expect(tried.length).toBeGreaterThanOrEqual(5);
  for (const x of tried) cutAfter.push(x.ms);
  expect(Math.min(...cutAfter)).toBeGreaterThanOrEqual(14_900);
  expect(Math.max(...cutAfter)).toBeLessThan(17_000);
  expect(new Set(tried.map((x) => x.error))).toEqual(new Set(['timeout']));
  await rig.drain('d');
  const tasks = await rig.q<{ title: string }>(a.tenant, sql`select title from task.task`);
  expect(tasks).toEqual([{ title: 'webhook_failing' }]);
}, 180_000);

it('two clinics with three slow receivers each, all answering 200: a third clinic gets its webhook within seconds', async () => {
  const sides = [await rig.side(), await rig.side(), await rig.side()] as const;
  const [a, b, c] = sides;
  slow.hits.length = 0;
  other.hits.length = 0;
  slow.mostOpen = 0;
  slow.answer = () => ({ status: 200, afterMs: 12_000 });
  const slowOnes = [];
  for (const s of [a, b])
    for (let i = 0; i < 3; i++) slowOnes.push({ s, id: (await rig.endpoint(s, slow)).id });
  await rig.endpoint(c, other);
  await rig.change(a, 6);
  await rig.change(b, 6);
  const pool = rig.pool('c');
  pool.start();
  try {
    await until(() => slow.hits.length >= 6, 30_000); // each clinic has its three places; none is free again for 12 s
    let sent = performance.now();
    await rig.change(c);
    await until(() => other.hits.length === 1, 8_000);
    expect(performance.now() - sent).toBeLessThan(8_000);
    // in the third round every endpoint is known to be slow: one place each
    await until(() => slow.hits.length >= 18, 90_000);
    sent = performance.now();
    await rig.change(c);
    await until(() => other.hits.length === 2, 8_000);
    for (const { s, id } of slowOnes) {
      expect(await rig.health(s.tenant, id)).toMatchObject({ state: 'healthy', failures: 0 });
      const open = await rig.deliveries(s.tenant, id);
      expect(open.filter((d) => d.state === 'sending').length).toBeLessThanOrEqual(1);
    }
    expect(slow.mostOpen).toBeLessThanOrEqual(6);
  } finally {
    await pool.stop();
  }
  // slow, but never failing: the administrators are told, once for each endpoint (M12-14)
  await rig.drain('d');
  for (const s of [a, b])
    expect(await rig.q(s.tenant, sql`select title from task.task`)).toEqual(
      Array(3).fill({ title: 'webhook_slow' }),
    );
}, 240_000);
