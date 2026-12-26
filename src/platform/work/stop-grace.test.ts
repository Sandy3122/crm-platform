// M15-B1: a stopping worker gives its items a fixed time, then gives the rest back to the queue, so another worker takes
// them at once instead of after the lease, and an outside send that was in flight is never made twice. Real PostgreSQL.
// (Kept beside the code because the builder may not write under test/; a test-writer may move it there unchanged.)
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, makeTenant, type TestDb } from '../../../test/support/db.ts';
import { systemClock } from '../clock/index.ts';
import { loadConfig } from '../config/index.ts';
import { enqueue, FencedOut, type Outcome, WorkerPool, type WorkKind, WorkRegistry } from './index.ts';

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

const poolFor = (registry: WorkRegistry, workerId: string, hooks: { onLeftToLease?: () => void } = {}) =>
  new WorkerPool(t.db, registry, systemClock, { pool: 'b', workerId, concurrency: 2, pollMs: 20, ...hooks });

/** a promise and the function that ends it, for a handler that waits as long as the test wants */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

async function addAndStart(
  registry: WorkRegistry,
  kind: WorkKind,
  started: Promise<void>,
  hooks: { onLeftToLease?: () => void } = {},
) {
  registry.register(kind);
  const id = await t.db.withTenant(tenant, (tx) =>
    enqueue(tx, registry, systemClock, { kind: kind.name, correlationId: tenant }),
  );
  if (!id) throw new Error('the item was not added');
  const first = poolFor(registry, `${kind.name}-first`, hooks);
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
    // A stand-in for the rule of the kinds that speak to an outside system. The real ones keep their own record before the
    // call (messaging send: its `pending` attempt row; Unite write: its `submitting` state) and a later attempt that finds
    // that record reconciles or answers "unknown outcome", never resends. Here the queue's `reclaimed` stands for it.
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
  it('the given-back attempt records nothing, even before another worker took the item', async () => {
    const registry = new WorkRegistry();
    const began = gate();
    const wake = gate();
    const late: string[] = [];
    const { id, first } = await addAndStart(
      registry,
      kindOf('test.stop_fenced_late', async (ctx) => {
        began.open();
        await wake.wait;
        // every way back into the database is closed for this attempt, in the process, before any SQL (the three fences
        // are called in a transaction of the test's own, so each one's own check is what refuses)
        const calls: [string, () => Promise<unknown>][] = [
          ['inTenant', () => ctx.inTenant(async () => 'written')],
          ['completeIn', () => t.db.withTenant(tenant, (tx) => ctx.completeIn(tx))],
          ['stillClaimedIn', () => t.db.withTenant(tenant, (tx) => ctx.stillClaimedIn(tx))],
          ['deliverIn', () => t.db.withTenant(tenant, (tx) => ctx.deliverIn(tx, async () => {}))],
        ];
        for (const [what, call] of calls)
          await call().then(
            () => late.push(`${what}: allowed`),
            (e) => late.push(`${what}: ${e instanceof FencedOut ? 'fenced' : 'other'}`),
          );
        late.push(`heartbeat: ${await ctx.heartbeat()}`);
        late.push(`claimSeenIn: ${await t.db.withTenant(tenant, (tx) => ctx.claimSeenIn(tx))}`);
        return { status: 'done' };
      }),
      began.wait,
    );
    expect(await first.stop({ graceMs: 200 })).toBe(1);
    const given = await rowOf(id);
    wake.open(); // nobody has taken the item yet: its claim and attempt are still the old ones
    await expect.poll(() => late.length).toBe(6);
    expect(late).toEqual([
      'inTenant: fenced',
      'completeIn: fenced',
      'stillClaimedIn: fenced',
      'deliverIn: fenced',
      'heartbeat: false',
      'claimSeenIn: false',
    ]);
    // the row is exactly as the give-back left it: no lease taken back, nothing recorded
    expect(await rowOf(id)).toEqual(given);
    expect(given).toMatchObject({ state: 'claimed', attempt: 1 });
  });

  it('a database that refuses the give-back leaves the item to its lease, and the old attempt still records nothing', async () => {
    const registry = new WorkRegistry();
    const began = gate();
    const wake = gate();
    let left = 0;
    let wrote = false;
    const name = 'test.stop_give_back_refused';
    const owner = await t.raw('crm_owner');
    await owner.query(`
      create function platform.test_refuse_give_back() returns trigger language plpgsql as
        $$ begin raise exception 'planted-message-text' using errcode = 'XX002'; end $$;
      create trigger test_refuse_give_back before update on platform.work_item for each row
        when (old.kind = '${name}' and old.state = 'claimed' and new.state = 'claimed')
        execute function platform.test_refuse_give_back();`);
    try {
      const { id, first } = await addAndStart(
        registry,
        kindOf(name, async (ctx) => {
          began.open();
          await wake.wait;
          await ctx
            .inTenant((tx) => ctx.completeIn(tx))
            .then(
              () => {
                wrote = true;
              },
              () => {},
            );
          return { status: 'done' };
        }),
        began.wait,
        { onLeftToLease: () => left++ },
      );
      expect(await first.stop({ graceMs: 200 })).toBe(0); // nothing could be given back
      expect(left).toBe(1); // told by code, as an outcome that could not be saved
      const row = await rowOf(id);
      expect(row).toMatchObject({ state: 'claimed', attempt: 1 });
      expect((row.lease_until as Date).getTime()).toBeGreaterThan(Date.now() + LEASE_MS / 2); // its own lease, unchanged
      wake.open();
      await new Promise((r) => setTimeout(r, 200));
      expect(wrote).toBe(false);
      expect(await rowOf(id)).toMatchObject({ state: 'claimed', attempt: 1 });
      // another worker does not take it before the lease ends
      expect(await poolFor(registry, `${name}-second`).runOnce()).toEqual([]);
    } finally {
      await owner.query(`drop trigger test_refuse_give_back on platform.work_item;
        drop function platform.test_refuse_give_back();`);
      // its lease would hold the business's place in pool b (one item in hand per business) for the next tests
      await t.db.withTenant(tenant, (tx) =>
        tx.db
          .updateTable('platform.work_item')
          .set({ lease_until: new Date(Date.now() - 1000) })
          .where('kind', '=', name)
          .execute(),
      );
    }
  });

  it('a second stop shares the first, and the grace counts from the first call', async () => {
    const registry = new WorkRegistry();
    const began = gate();
    const never = gate();
    const { first } = await addAndStart(
      registry,
      kindOf('test.stop_twice', async () => {
        began.open();
        await never.wait;
        return { status: 'done' };
      }),
      began.wait,
    );
    const t0 = Date.now();
    const a = first.stop({ graceMs: 300 });
    await new Promise((r) => setTimeout(r, 100));
    const b = first.stop({ graceMs: 60_000 }); // a later, longer stop does not start a new wait
    expect(b).toBe(a);
    expect(await b).toBe(1);
    expect(Date.now() - t0).toBeLessThan(5_000);
    never.open();
  });
});

describe('CRM_WORKER_STOP_GRACE_MS', () => {
  it('takes 5 to 115 seconds, 100 s when unset, and stops the start for anything else', () => {
    expect(loadConfig({}).worker.stopGraceMs).toBe(100_000);
    expect(loadConfig({ CRM_WORKER_STOP_GRACE_MS: '5000' }).worker.stopGraceMs).toBe(5_000);
    expect(loadConfig({ CRM_WORKER_STOP_GRACE_MS: '115000' }).worker.stopGraceMs).toBe(115_000);
    for (const bad of ['4999', '115001', '0', '-1', '100s', '1e5'])
      expect(() => loadConfig({ CRM_WORKER_STOP_GRACE_MS: bad })).toThrow(/CRM_WORKER_STOP_GRACE_MS/);
  });
});
