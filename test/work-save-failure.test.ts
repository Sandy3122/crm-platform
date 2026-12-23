// M12-22: a work item whose outcome cannot be saved never ends the worker, and an item that goes back to waiting while a
// newer one with the same dedupe key waits is merged with it. Real PostgreSQL; the first test runs a real process.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock, TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  dropWaiting,
  type EnqueueInput,
  enqueue,
  type Outcome,
  WorkerPool,
  type WorkKind,
  WorkRegistry,
  workMetrics,
} from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { HEALTHY_KIND, UNSAVABLE_KIND, workerProcessRuntime } from './support/worker-process.ts';

let t: TestDb;
let tenant: string;
beforeAll(async () => {
  t = await createTestDb();
  tenant = (await makeTenant(t.db, 'Clinic S')).tenantId;
});
afterAll(async () => t?.dispose());

const itemsOf = (kind: string) =>
  t.db.withTenant(tenant, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select([
        'id',
        'state',
        'attempt',
        'failures',
        'dedupe_key',
        'last_error_code',
        'not_before',
        'drop_after',
        'runs_when_suspended',
      ])
      .where('kind', '=', kind)
      .orderBy('id')
      .execute(),
  );

describe('a result the database does not take', () => {
  it('the process, its other items and its stop go on; the item stays with its lease and is told by code only', async () => {
    const owner = await t.raw('crm_owner');
    await owner.query(`
      create function platform.test_refuse_save() returns trigger language plpgsql as
        $$ begin raise exception 'planted-message-text' using errcode = 'XX001'; end $$;
      create trigger test_refuse_save before update on platform.work_item for each row
        when (old.kind = '${UNSAVABLE_KIND}' and old.state = 'claimed' and new.state <> 'claimed')
        execute function platform.test_refuse_save();`);
    const { registry } = workerProcessRuntime();
    const add = (kind: string) =>
      t.db.withTenant(tenant, (tx) => enqueue(tx, registry, systemClock, { kind, correlationId: tenant }));

    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('./support/worker-process.ts', import.meta.url))],
      { env: { ...process.env, WORKER_TEST_DB: JSON.stringify(t.config) } },
    );
    let output = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d: Buffer) => (output += d.toString()));
    const exited = once(child, 'exit') as Promise<[number | null, string | null]>;
    try {
      await add(UNSAVABLE_KIND);
      await expect
        .poll(() => output.includes('work.outcome_not_saved') || child.exitCode !== null, { timeout: 20_000 })
        .toBe(true);
      await add(HEALTHY_KIND); // asked for after the failure: only a worker that is still running takes it
      await expect
        .poll(async () => (await itemsOf(HEALTHY_KIND))[0]?.state, { timeout: 10_000 })
        .toBe('done');
      child.kill('SIGTERM');
      expect(await exited).toEqual([0, null]);
    } finally {
      child.kill('SIGKILL');
    }
    expect(await itemsOf(UNSAVABLE_KIND)).toMatchObject([{ state: 'claimed', attempt: 1, failures: 0 }]);
    const line = output.split('\n').find((l) => l.includes('work.outcome_not_saved')) ?? '{}';
    expect(JSON.parse(line)).toMatchObject({ work_kind: UNSAVABLE_KIND, pool: 'a', error_code: 'xx001' });
    expect(output).not.toContain('planted-message-text');
    expect(output).not.toContain('work.item_never_saved'); // once is not an alert
  }, 60_000);

  it('another worker that takes the item over and cannot save it either raises the alert with its id', async () => {
    const clock = new TestClock(new Date(Date.now() + 11 * 60_000).toISOString()); // past the lease of the first worker
    const { registry } = workerProcessRuntime();
    const lines: string[] = [];
    const destination = { write: (l: string) => lines.push(l) > 0 } as never;
    const log = createLogger({ clock, destination }).with({ tenantId: 'platform', correlationId: 'second' });
    const pool = new WorkerPool(t.db, registry, clock, {
      pool: 'a',
      workerId: 'second',
      concurrency: 1,
      onLeftToLease: workMetrics(new MetricsRegistry(), registry, clock, log).onLeftToLease,
    });
    await pool.dispatchOnce();
    await pool.stop();
    const alert = lines.find((l) => l.includes('work.item_never_saved')) ?? '{}';
    const [item] = await itemsOf(UNSAVABLE_KIND);
    expect(JSON.parse(alert)).toMatchObject({ work_item_id: item?.id, error_code: 'xx001', attempt: 2 });
  });
});

it('a metrics hook that throws is not an outcome that was not saved', async () => {
  const { registry } = workerProcessRuntime();
  const notSaved: string[] = [];
  const boom = () => {
    throw new Error('hook');
  };
  const pool = new WorkerPool(t.db, registry, systemClock, {
    pool: 'a',
    workerId: 'hooks',
    concurrency: 2, // the item of the test above still holds one place of this tenant
    inflightCapPerTenant: 2,
    onClaim: boom,
    onOutcome: boom,
    onLeftToLease: (_item, code) => notSaved.push(code),
  });
  const id = await t.db.withTenant(tenant, (tx) =>
    enqueue(tx, registry, systemClock, { kind: HEALTHY_KIND, correlationId: tenant }),
  );
  await pool.dispatchOnce();
  await pool.stop();
  expect((await itemsOf(HEALTHY_KIND)).find((i) => i.id === id)?.state).toBe('done');
  expect(notSaved).toEqual([]);
});

describe('an item goes back to waiting while a newer one with its key waits', () => {
  /** One kind in its own queue. The first run asks for the same work again (`newer`) and then ends with `first`. */
  const rig = async (
    name: string,
    first: (now: Date) => Outcome,
    newer: (now: Date) => Partial<EnqueueInput>,
    declared: Partial<WorkKind> = {},
  ) => {
    const clock = new TestClock('2026-03-01T08:00:00Z');
    const registry = new WorkRegistry();
    const ran: string[] = [];
    const add = (extra: Partial<EnqueueInput> = {}) =>
      t.db.withTenant(tenant, (tx) =>
        enqueue(tx, registry, clock, {
          kind: name,
          correlationId: tenant,
          orderingKey: name,
          dedupeKey: 'same',
          ...(declared.pause?.suspendedByItem ? { runsWhenSuspended: false } : {}),
          ...extra,
        }),
      );
    const kind: WorkKind = {
      name,
      pool: 'b',
      priority: 1,
      orderingKey: 'required',
      expiry: { kind: 'after', ms: 3_600_000 },
      pause: { maintenance: 'hold', suspended: 'hold' },
      retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 60_000 },
      leaseMs: 30_000,
      timeoutMs: 10_000,
      deadLetterOwner: 'platform_operations',
      ...declared,
      handler: async (ctx) => {
        ran.push(ctx.item.id);
        if (ran.length > 1) return { status: 'done' };
        await add({ dedupeKey: 'other' }); // later work of the same ordering key
        await add(newer(clock.now()));
        return first(clock.now());
      },
    };
    registry.register(kind);
    const id = await add();
    const pool = new WorkerPool(t.db, registry, clock, {
      pool: 'b',
      workerId: 'w1',
      concurrency: 1,
      random: (max) => max - 1,
    });
    await pool.runOnce();
    return { clock, pool, ran, id, items: await itemsOf(name) };
  };

  it('retry: the failure is counted, one item waits for both, and it keeps its place', async () => {
    const r = await rig(
      'test.clash_retry',
      () => ({ status: 'retry', errorCode: 'vendor_down' }),
      () => ({}),
    );
    expect(r.items).toMatchObject([
      {
        id: r.id,
        state: 'ready',
        failures: 1,
        last_error_code: 'vendor_down',
        dedupe_key: 'same',
        not_before: new Date(r.clock.now().getTime() + 60_000), // its own backoff, though the newer was due now
      },
      { state: 'ready', dedupe_key: 'other' },
      { state: 'dropped', failures: 0, last_error_code: 'merged' },
    ]);
    expect(await r.pool.runOnce()).toEqual([]); // the later work of the ordering key waits behind it
    r.clock.advance(60_000);
    await r.pool.runOnce();
    await r.pool.runOnce();
    expect(await r.pool.runOnce()).toEqual([]);
    expect(r.ran).toEqual([r.id, r.id, r.items[1]?.id]);
  });

  it('reschedule: the earlier of the two times and the later of the two expiries stay', async () => {
    const at = (now: Date, minutes: number) => new Date(now.getTime() + minutes * 60_000);
    const r = await rig(
      'test.clash_reschedule',
      (now) => ({ status: 'reschedule', notBefore: at(now, 600) }),
      (now) => ({ notBefore: at(now, 30), dropAfter: at(now, 900) }),
    );
    const now = r.clock.now();
    expect(r.items.filter((i) => i.dedupe_key === 'same')).toMatchObject([
      { id: r.id, state: 'ready', failures: 0, not_before: at(now, 30), drop_after: at(now, 900) },
      { state: 'dropped', last_error_code: 'merged' },
    ]);
  });

  it.each<[string, Partial<EnqueueInput>, Partial<WorkKind>]>([
    ['record', { refType: 'thing', refId: uuidv7() }, {}],
    ['person', { membershipId: uuidv7() }, {}],
    ['location', { deliverLocationId: uuidv7() }, {}],
    [
      'suspension',
      { runsWhenSuspended: true },
      { pause: { maintenance: 'hold', suspended: 'hold', suspendedByItem: true } },
    ],
    ['result', {}, { deleteWithheldResult: async () => undefined }],
  ])(
    'not the same work (%s): the item goes to its dead-letter owner, the waiting one stays',
    async (what, extra, declared) => {
      const dead: string[] = [];
      const r = await rig(
        `test.clash_other_${what}`,
        () => ({ status: 'retry', errorCode: 'vendor_down' }),
        () => extra,
        { ...declared, onDeadLetter: (_item, code) => dead.push(code) },
      );
      expect(r.items.filter((i) => i.dedupe_key === 'same')).toMatchObject([
        { id: r.id, state: 'dead', failures: 1, last_error_code: 'key_clash' },
        { state: 'ready', last_error_code: null },
      ]);
      expect(dead).toEqual(['key_clash']);
    },
  );

  it("a release that changes the kind's answer to suspension does not end a running chain", async () => {
    const pause: WorkKind['pause'] = { maintenance: 'hold', suspended: 'run' };
    const r = await rig(
      'test.clash_release',
      () => ({ status: 'retry', errorCode: 'vendor_down' }),
      () => {
        pause.suspended = 'hold'; // the newer item is asked for by the new release
        return {};
      },
      { pause },
    );
    expect(r.items.filter((i) => i.id === r.id || i.last_error_code === 'merged')).toMatchObject([
      { id: r.id, state: 'ready', last_error_code: 'vendor_down', runs_when_suspended: false },
      { state: 'dropped', runs_when_suspended: false },
    ]);
  });

  it("a merge never touches another tenant's waiting item with the same kind and key", async () => {
    const other = (await makeTenant(t.db, 'Clinic Other', 'IN')).tenantId;
    const name = 'test.clash_tenant';
    const raw = await t.raw('postgres');
    await raw.query(
      `insert into platform.work_item (tenant_id, kind, pool, priority, ordering_key, dedupe_key, not_before, correlation_id)
       values ($1, $2, 'b', 1, $2, 'same', '2027-01-01', $1)`,
      [other, name],
    );
    const r = await rig(
      name,
      () => ({ status: 'retry', errorCode: 'vendor_down' }),
      () => ({}),
    );
    expect(r.items.filter((i) => i.last_error_code === 'merged')).toHaveLength(1); // the merge did happen in its own tenant
    const theirs = await raw.query(
      'select state, last_error_code from platform.work_item where tenant_id = $1 and kind = $2',
      [other, name],
    );
    expect(theirs.rows).toEqual([{ state: 'ready', last_error_code: null }]);
  });

  it('work cancelled by its key after the clash does not come back', async () => {
    const r = await rig(
      'test.clash_cancel',
      () => ({ status: 'retry', errorCode: 'vendor_down' }),
      () => ({}),
    );
    const dropped = await t.db.withTenant(tenant, (tx) =>
      dropWaiting(tx, r.clock, { kind: 'test.clash_cancel', dedupeKey: 'same', reason: 'cancelled' }),
    );
    expect(dropped).toBe(1);
    r.clock.advance(3_000_000);
    await r.pool.runOnce();
    await r.pool.runOnce();
    expect(r.ran).toEqual([r.id, r.items[1]?.id]); // the first run, then only the other work
  });
});
