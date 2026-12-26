// M15 C4 (PADR-055 A, PADR-049): CRM_WORKER_POOLS says which pools one worker process runs, so each pool can have its own
// deployment. A wrong value stops the start; without it every pool runs as before; a process takes only its pools' work; two
// processes with different pools finish everything exactly once; the scheduler (the loops tied to no pool) goes with pool b.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { buildRuntime, type RunningWorkers, startWorkers } from '../src/platform/runtime/index.ts';
import { enqueue, type Pool } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

describe('CRM_WORKER_POOLS', () => {
  const pools = (v: string | undefined) => loadConfig({ CRM_WORKER_POOLS: v }).workerPools;

  it('absent: every pool; a list: those pools', () => {
    expect(loadConfig({}).workerPools).toBeUndefined();
    expect(pools('a,c')).toEqual(['a', 'c']);
    expect(pools(' b , d ')).toEqual(['b', 'd']);
  });

  it('an empty value, an unknown name or a name given twice stops the start', () => {
    expect(() => pools('')).toThrow(/CRM_WORKER_POOLS must be/);
    expect(() => pools('a,,b')).toThrow(/CRM_WORKER_POOLS must be/);
    expect(() => pools('a,x')).toThrow(/CRM_WORKER_POOLS must be/);
    expect(() => pools('A')).toThrow(/CRM_WORKER_POOLS must be/);
    expect(() => pools('a,b,a')).toThrow(/names pool a twice/);
  });
});

const KIND_A = 'test.pool_a_work';
const KIND_D = 'test.pool_d_work';
const clock = new TestClock('2026-12-26T08:00:00Z');
/** how often each item's handler ran, whichever process ran it */
const runs = new Map<string, number>();
const lines: string[] = [];

function runtimeWithTestKinds() {
  const runtime = buildRuntime(clock);
  for (const [name, pool] of [
    [KIND_A, 'a'],
    [KIND_D, 'd'],
  ] as const)
    runtime.registry.register({
      name,
      pool,
      priority: 0,
      orderingKey: 'none',
      expiry: { kind: 'after', ms: 3_600_000 },
      pause: { maintenance: 'hold', suspended: 'hold' },
      retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 60_000 },
      leaseMs: 120_000,
      timeoutMs: 10_000,
      deadLetterOwner: 'platform_operations',
      handler: async (ctx) => {
        runs.set(ctx.item.id, (runs.get(ctx.item.id) ?? 0) + 1);
        return { status: 'done' };
      },
    });
  return runtime;
}

const log = createLogger({
  clock,
  destination: {
    write: (l: string) => {
      lines.push(l);
      return true;
    },
  } as never,
}).with({ tenantId: 'platform', correlationId: 'worker-pools-test' });

let t: TestDb;
let tenantId: string;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  tenantId = (await makeTenant(t.db, 'Pool split business')).tenantId;
}, 90_000);
afterAll(async () => t?.dispose());

async function enqueueItems(kind: string, n: number): Promise<string[]> {
  const registry = runtimeWithTestKinds().registry;
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = await t.db.withTenant(tenantId, (tx) =>
      enqueue(tx, registry, clock, { kind, correlationId: uuidv7() }),
    );
    ids.push(id as string);
  }
  return ids;
}

async function states(ids: string[]): Promise<string[]> {
  const su = await t.raw('postgres');
  const r = await su.query('select state from platform.work_item where id = any($1)', [ids]);
  return r.rows.map((x: { state: string }) => x.state);
}

async function untilDone(ids: string[]): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const s = await states(ids);
    if (s.length === ids.length && s.every((x) => x === 'done')) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('items not done in time');
}

function start(workerId: string, pools?: readonly Pool[]): RunningWorkers {
  return startWorkers(t.db, runtimeWithTestKinds(), clock, {
    workerId,
    pollMs: 20,
    sampleMs: 3_600_000,
    log,
    ...(pools ? { pools } : {}),
  });
}

describe('a worker runs only its pools', () => {
  it('pool a only: takes the work of a, leaves the work of d, and says the scheduler is elsewhere', async () => {
    const a = await enqueueItems(KIND_A, 3);
    const d = await enqueueItems(KIND_D, 3);
    lines.length = 0;
    const w = start('only-a', ['a']);
    try {
      expect(w.pools).toEqual(['a']);
      expect(w.scheduler).toBe(false);
      await untilDone(a);
      // a few more claim rounds of pool a: d's items are still untouched
      await new Promise((r) => setTimeout(r, 200));
      expect(await states(d)).toEqual(['ready', 'ready', 'ready']);
      expect(d.map((id) => runs.get(id) ?? 0)).toEqual([0, 0, 0]);
      expect(lines.some((l) => l.includes('worker.scheduler_elsewhere'))).toBe(true);
    } finally {
      await w.stop();
    }
    // the left work of d is finished by a worker of d (the next test leaves none behind either)
    const wd = start('only-d', ['d']);
    try {
      await untilDone(d);
    } finally {
      await wd.stop();
    }
  });

  it('without the setting: every pool with kinds runs, and the scheduler runs here', async () => {
    const a = await enqueueItems(KIND_A, 2);
    const d = await enqueueItems(KIND_D, 2);
    lines.length = 0;
    const w = start('all');
    try {
      expect(w.pools).toEqual(['a', 'b', 'd']);
      expect(w.scheduler).toBe(true);
      await untilDone([...a, ...d]);
      expect(lines.some((l) => l.includes('worker.scheduler_elsewhere'))).toBe(false);
    } finally {
      await w.stop();
    }
  });

  it('two workers with different pools, at the same time, finish everything exactly once', async () => {
    const items = [...(await enqueueItems(KIND_A, 8)), ...(await enqueueItems(KIND_D, 8))];
    const one = start('split-1', ['a', 'b']);
    const two = start('split-2', ['d']);
    try {
      expect(one.scheduler).toBe(true);
      expect(two.scheduler).toBe(false);
      await untilDone(items);
      expect(items.map((id) => runs.get(id))).toEqual(items.map(() => 1));
    } finally {
      await Promise.all([one.stop(), two.stop()]);
    }
  });

  it('a named pool with no kind runs nothing and says so', async () => {
    lines.length = 0;
    const w = start('only-e', ['e']);
    try {
      expect(w.pools).toEqual([]);
      expect(lines.some((l) => l.includes('worker.pool_without_kinds'))).toBe(true);
    } finally {
      await w.stop();
    }
  });
});
