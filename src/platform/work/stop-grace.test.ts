// M15-B1: a stopping worker gives its items a fixed time, then gives the rest back to the queue, so another worker takes
// them at once instead of after the lease, and an outside send that was in flight is never made twice. Real PostgreSQL.
// (Kept beside the code because the builder may not write under test/; a test-writer may move it there unchanged.)
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, makeTenant, type TestDb } from '../../../test/support/db.ts';
import { systemClock } from '../clock/index.ts';
import { enqueue, type Outcome, WorkerPool, type WorkKind, WorkRegistry } from './index.ts';

let t: TestDb;
let tenant: string;
beforeAll(async () => {
  t = await createTestDb();
  tenant = (await makeTenant(t.db, 'Stop Grace Business')).tenantId;
});
afterAll(async () => t?.dispose());

const LEASE_MS = 600_000; // far longer than the test: an item taken again before it ended was given back, not expired

const kindOf = (name: string, handler: WorkKind['handler']): WorkKind => ({
  name,
  pool: 'b',
  priority: 1,
  orderingKey: 'none',
  expiry: { kind: 'after', ms: 3_600_000 },
  pause: { maintenance: 'hold', suspended: 'hold' },
  retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 60_000 },
  leaseMs: LEASE_MS,
  timeoutMs: 300_000,
  deadLetterOwner: 'platform_operations',
  handler,
});

const rowOf = (id: string) =>
  t.db.withTenant(tenant, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['state', 'attempt', 'failures', 'lease_until', 'last_error_code'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );

const poolFor = (registry: WorkRegistry, workerId: string) =>
  new WorkerPool(t.db, registry, systemClock, { pool: 'b', workerId, concurrency: 2, pollMs: 20 });

/** a promise and the function that ends it, for a handler that waits as long as the test wants */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

async function addAndStart(registry: WorkRegistry, kind: WorkKind, started: Promise<void>) {
  registry.register(kind);
  const id = await t.db.withTenant(tenant, (tx) =>
    enqueue(tx, registry, systemClock, { kind: kind.name, correlationId: tenant }),
  );
  if (!id) throw new Error('the item was not added');
  const first = poolFor(registry, `${kind.name}-first`);
  first.start();
  await started;
  return { id, first };
}

describe('a stop with a grace time', () => {
  it('an item that ends inside the time is recorded as usual, and nothing is given back', async () => {
    const registry = new WorkRegistry();
    const began = gate();
    const { id, first } = await addAndStart(
      registry,
      kindOf('test.stop_in_time', async (ctx) => {
        began.open();
        await new Promise((r) => setTimeout(r, 300));
        await ctx.inTenant((tx) => ctx.completeIn(tx));
        return { status: 'done' };
      }),
      began.wait,
    );
    expect(await first.stop({ graceMs: 10_000 })).toBe(0);
    expect(await rowOf(id)).toMatchObject({ state: 'done', attempt: 1, failures: 0 });
  });

  it('an item over the time is given back, taken at once by another worker, and runs to its end exactly once', async () => {
    const registry = new WorkRegistry();
    const began = gate();
    const never = gate(); // the first attempt never ends by itself
    const ends: number[] = [];
    let aborted = false;
    const { id, first } = await addAndStart(
      registry,
      kindOf('test.stop_over_time', async (ctx) => {
        if (ctx.item.attempt === 1) {
          ctx.signal.addEventListener('abort', () => {
            aborted = true;
          });
          began.open();
          await never.wait;
        }
        await ctx.inTenant((tx) => ctx.completeIn(tx));
        ends.push(ctx.item.attempt);
        return { status: 'done' };
      }),
      began.wait,
    );
    const t0 = Date.now();
    expect(await first.stop({ graceMs: 300 })).toBe(1);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(aborted).toBe(true); // the handler was told to stop
    const given = await rowOf(id);
    expect(given).toMatchObject({ state: 'claimed', attempt: 1, failures: 0 });
    expect((given.lease_until as Date).getTime()).toBeLessThanOrEqual(Date.now()); // not the 10 minutes of its lease

    const second = poolFor(registry, 'test.stop_over_time-second');
    const taken = await second.runOnce();
    expect(taken).toMatchObject([{ id, attempt: 2, reclaimed: true }]);
    expect(await rowOf(id)).toMatchObject({ state: 'done', attempt: 2, failures: 0 });

    never.open(); // the old attempt wakes up late: fenced out, it records nothing
    await new Promise((r) => setTimeout(r, 200));
    expect(ends).toEqual([2]);
    expect(await second.runOnce()).toEqual([]); // and nothing is left to run again
    expect(await rowOf(id)).toMatchObject({ state: 'done', attempt: 2 });
  });

  it('an outside send in flight is not made again: the next attempt keeps the unknown-outcome rule', async () => {
    const registry = new WorkRegistry();
    const began = gate();
    const answer = gate(); // the outside system answers only after the item was given back
    let sends = 0;
    // The rule every kind that speaks to an outside system follows (messaging send, Unite write): it writes down that it
    // is about to send, and an attempt that finds the item taken over from another worker reconciles, never resends.
    const { id, first } = await addAndStart(
      registry,
      kindOf('test.stop_outside_send', async (ctx): Promise<Outcome> => {
        if (ctx.item.reclaimed) return { status: 'outcome_unknown', errorCode: 'reclaimed_while_sending' };
        sends++;
        began.open();
        await answer.wait;
        await ctx.inTenant((tx) => ctx.completeIn(tx));
        return { status: 'done' };
      }),
      began.wait,
    );
    expect(await first.stop({ graceMs: 300 })).toBe(1);
    const second = poolFor(registry, 'test.stop_outside_send-second');
    expect(await second.runOnce()).toMatchObject([{ id, attempt: 2, reclaimed: true }]);
    answer.open(); // the first send's answer comes late: its attempt is fenced out
    await new Promise((r) => setTimeout(r, 200));
    expect(sends).toBe(1);
    expect(await rowOf(id)).toMatchObject({
      state: 'outcome_unknown',
      attempt: 2,
      last_error_code: 'reclaimed_while_sending',
    });
    expect(await second.runOnce()).toEqual([]);
  });

  it('without a grace time a stop still waits for the item to end (tests, and the default before M15-B1)', async () => {
    const registry = new WorkRegistry();
    const began = gate();
    const { id, first } = await addAndStart(
      registry,
      kindOf('test.stop_no_grace', async (ctx) => {
        began.open();
        await new Promise((r) => setTimeout(r, 400));
        await ctx.inTenant((tx) => ctx.completeIn(tx));
        return { status: 'done' };
      }),
      began.wait,
    );
    expect(await first.stop()).toBe(0);
    expect(await rowOf(id)).toMatchObject({ state: 'done', attempt: 1 });
  });
});
