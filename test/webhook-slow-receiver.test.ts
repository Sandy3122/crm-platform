// M12-13, proof A3's open row: a receiver that takes 25 s is cut at 15 s on the real sender and is `failing` after five, while
// the clinic's other endpoint, another clinic and the message pool are not slowed (PADR-050, 049). Real time for the requests.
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

  const pools = [rig.pool('c'), rig.pool('a')];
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
    await until(async () => (await rig.health(a.tenant, bad.id))?.state === 'failing', 75_000);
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
  await rig.drain('a');
  const tasks = await rig.q<{ title: string }>(a.tenant, sql`select title from task.task`);
  expect(tasks).toEqual([{ title: 'webhook_failing' }]);
}, 150_000);
