// Proof A3 — work queue (claude/14 section 2a; PADR-049, 050, 005, 047, 022).
// Platform-level proof on the real dispatcher, worker pools and PostgreSQL 18. The product-level
// versions (Unite adapter operations, webhook endpoint health) re-run these cases at M3 and M11.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock, TestClock } from '../../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../../src/platform/db/index.ts';
import {
  enqueue,
  validateKind,
  WorkerPool,
  type WorkKind,
  WorkRegistry,
} from '../../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { FakeBookingSystem, FakeChannel, forever } from '../support/fake-vendor.ts';

let t: TestDb;
let A: string;
let B: string;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  A = (await makeTenant(t.db, 'Clinic A')).tenantId;
  B = (await makeTenant(t.db, 'Clinic B', 'IN')).tenantId;
  const owner = await t.raw('crm_owner');
  await owner.query(`
    create schema test_ops; grant usage on schema test_ops to crm_app;
    create table test_ops.operation (
      tenant_id uuid not null default platform.current_tenant_id() references platform.tenant (id),
      id uuid primary key default uuidv7(),
      appointment_key text not null,
      state text not null default 'pending' check (state in ('pending', 'submitting', 'applied')),
      external_id text);
    call platform.protect_tenant_table('test_ops.operation');
    create table test_ops.effect (
      tenant_id uuid not null default platform.current_tenant_id() references platform.tenant (id),
      id uuid primary key default uuidv7(), item_id uuid not null, attempt int not null, note text not null);
    call platform.protect_tenant_table('test_ops.effect');
    grant select, insert, update on test_ops.operation, test_ops.effect to crm_app;`);
});
afterAll(async () => t?.dispose());

const base = {
  priority: 1 as const,
  orderingKey: 'none' as const,
  expiry: { kind: 'after' as const, ms: 3_600_000 },
  pause: { maintenance: 'hold' as const, suspended: 'hold' as const },
  retry: { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 60_000 },
  leaseMs: 30_000,
  timeoutMs: 10_000,
  deadLetterOwner: 'platform_operations' as const,
};

const state = (id: string, tenant: string) =>
  t.db.withTenant(tenant, async (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['state', 'attempt', 'failures', 'last_error_code'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
const enq = (tenant: string, reg: WorkRegistry, clock: { now(): Date }, kind: string, extra: object = {}) =>
  t.db.withTenant(tenant, (tx) => enqueue(tx, reg, clock, { kind, correlationId: tenant, ...extra }));

describe('A3 crash after the external call', () => {
  it('reclaimed item reconciles first: no duplicate appointment, one confirmation', async () => {
    const clock = new TestClock('2026-03-01T08:00:00Z');
    const vendor = new FakeBookingSystem();
    const channel = new FakeChannel();
    let crashOnce = true;
    const reg = new WorkRegistry();

    // PADR-005/047 pattern: commit `submitting` before the call; on a later attempt reconcile first.
    reg.register({
      ...base,
      name: 'test.external_create',
      pool: 'a',
      priority: 0,
      orderingKey: 'required',
      expiry: { kind: 'caller' },
      leaseMs: 20_000,
      deadLetterOwner: 'clinic_needs_attention',
      handler: async (ctx) => {
        const { refId } = await ctx.details();
        const op = await ctx.inTenant(
          async (tx) =>
            (
              await sql<{ state: string }>`select state from test_ops.operation where id = ${refId}`.execute(
                tx.db,
              )
            ).rows[0],
        );
        let externalId: string | undefined;
        if (op?.state === 'submitting') externalId = await vendor.findByClientRef(String(refId)); // reconcile
        if (op?.state === 'pending' || (op?.state === 'submitting' && !externalId)) {
          await ctx.inTenant((tx) =>
            sql`update test_ops.operation set state = 'submitting' where id = ${refId}`.execute(tx.db),
          );
          externalId = await vendor.create(String(refId), '2026-03-02T09:00');
          if (crashOnce) {
            crashOnce = false;
            await forever();
          } // the process dies before recording
        }
        await ctx.inTenant(async (tx) => {
          await sql`update test_ops.operation set state = 'applied', external_id = ${externalId ?? null} where id = ${refId}`.execute(
            tx.db,
          );
          // the confirmation is a separate item, coalesced per operation
          await enqueue(tx, reg, clock, {
            kind: 'test.send_confirmation',
            correlationId: String(refId),
            refId: String(refId),
            dedupeKey: String(refId),
          });
          await ctx.completeIn(tx);
        });
        return { status: 'done' };
      },
    });
    reg.register({
      ...base,
      name: 'test.send_confirmation',
      pool: 'a',
      priority: 0,
      handler: async (ctx) => {
        const { refId } = await ctx.details();
        await ctx.inTenant(async (tx) => {
          // execution key = operation id: a retried step never sends twice (PADR-051)
          const r =
            await sql`insert into platform.processed_event (consumer, event_id) values ('confirmation', ${refId})
                               on conflict do nothing`.execute(tx.db);
          if (r.numAffectedRows === 1n) await channel.send('patient', String(refId));
          await ctx.completeIn(tx);
        });
        return { status: 'done' };
      },
    });

    const opId = await t.db.withTenant(A, async (tx) => {
      const id =
        (
          await sql<{
            id: string;
          }>`insert into test_ops.operation (appointment_key) values ('appt-1') returning id`.execute(tx.db)
        ).rows[0]?.id ?? '';
      await enqueue(tx, reg, clock, {
        kind: 'test.external_create',
        correlationId: id,
        refId: id,
        orderingKey: 'appt-1',
        dropAfter: new Date('2026-03-02T09:00:00Z'),
      });
      return id;
    });

    const first = new WorkerPool(t.db, reg, clock, { pool: 'a', workerId: 'w1', concurrency: 2 });
    const claimed = await first.dispatchOnce();
    expect(claimed).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 300)); // let it call the vendor and hang
    first.abandon();
    expect(vendor.creates).toBe(1);

    // nothing happens while the lease is valid
    const second = new WorkerPool(t.db, reg, clock, { pool: 'a', workerId: 'w2', concurrency: 2 });
    expect(await second.runOnce()).toHaveLength(0);
    clock.advance(21_000); // lease expired
    expect(await second.runOnce()).toHaveLength(1); // reclaimed: attempt 2, reconciles
    expect(await second.runOnce()).toHaveLength(1); // the confirmation
    await second.runOnce();

    expect(vendor.creates).toBe(1); // no duplicate appointment
    expect(channel.sent).toEqual([{ to: 'patient', key: opId }]); // one confirmation
    const op = await t.db.withTenant(
      A,
      async (tx) =>
        (
          await sql<{
            state: string;
            external_id: string;
          }>`select state, external_id from test_ops.operation where id = ${opId}`.execute(tx.db)
        ).rows[0],
    );
    expect(op?.state).toBe('applied');
    expect(op?.external_id).toMatch(/^ext-/);
  });
});

describe('A3 fencing', () => {
  it('a worker whose lease expired cannot record, and its effects roll back', async () => {
    const clock = new TestClock('2026-03-01T08:00:00Z');
    const reg = new WorkRegistry();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    reg.register({
      ...base,
      name: 'test.fenced',
      pool: 'b',
      leaseMs: 15_000,
      handler: async (ctx) => {
        const mine = ++calls;
        if (mine === 1) await gate; // slow first worker
        await ctx.inTenant(async (tx) => {
          await sql`insert into test_ops.effect (item_id, attempt, note) values (${ctx.item.id}, ${ctx.item.attempt}, ${`worker ${mine}`})`.execute(
            tx.db,
          );
          await ctx.completeIn(tx);
        });
        return { status: 'done' };
      },
    });
    const id = (await enq(A, reg, clock, 'test.fenced')) ?? '';
    const slow = new WorkerPool(t.db, reg, clock, { pool: 'b', workerId: 'slow', concurrency: 1 });
    const fast = new WorkerPool(t.db, reg, clock, { pool: 'b', workerId: 'fast', concurrency: 1 });
    const fenced: string[] = [];
    const slowWithHook = new WorkerPool(t.db, reg, clock, {
      pool: 'b',
      workerId: 'slow',
      concurrency: 1,
      onOutcome: (_i, o) => fenced.push(o.status),
    });
    void slow;
    const slowRun = slowWithHook.runOnce();
    await new Promise((r) => setTimeout(r, 200));
    clock.advance(16_000);
    expect(await fast.runOnce()).toHaveLength(1); // took over: attempt 2, done
    release();
    await slowRun;
    expect(fenced).toEqual(['fenced']);
    const effects = await t.db.withTenant(
      A,
      async (tx) =>
        (
          await sql<{
            attempt: number;
            note: string;
          }>`select attempt, note from test_ops.effect where item_id = ${id}`.execute(tx.db)
        ).rows,
    );
    expect(effects).toEqual([{ attempt: 2, note: 'worker 2' }]);
    expect(await state(id, A)).toMatchObject({ state: 'done', attempt: 2 });
  });
});

describe('A3 ordering keys', () => {
  it('cancel and reschedule of one appointment never run together and run in order (4 pools)', async () => {
    const reg = new WorkRegistry();
    const active = new Set<string>();
    const order = new Map<string, string[]>();
    let overlaps = 0;
    for (const action of ['cancel', 'reschedule', 'note']) {
      reg.register({
        ...base,
        name: `test.op_${action}`,
        pool: 'a',
        orderingKey: 'required',
        handler: async (ctx) => {
          const key = ctx.item.orderingKey ?? '';
          if (active.has(key)) overlaps++;
          active.add(key);
          (order.get(key) ?? order.set(key, []).get(key))?.push(action);
          await new Promise((r) => setTimeout(r, 3));
          active.delete(key);
          await ctx.inTenant((tx) => ctx.completeIn(tx));
          return { status: 'done' };
        },
      });
    }
    await t.db.withTenant(A, async (tx) => {
      for (let k = 0; k < 40; k++) {
        for (const action of ['cancel', 'reschedule', 'note']) {
          await enqueue(tx, reg, systemClock, {
            kind: `test.op_${action}`,
            correlationId: A,
            orderingKey: `appt:${k}`,
          });
        }
      }
    });
    const pools = Array.from(
      { length: 4 },
      (_, n) =>
        new WorkerPool(t.db, reg, systemClock, {
          pool: 'a',
          workerId: `p${n}`,
          concurrency: 4,
          inflightCapPerTenant: 50,
          perTenantPerRound: 8,
        }),
    );
    for (let round = 0; round < 200 && [...order.values()].flat().length < 120; round++) {
      await Promise.all(pools.map((p) => p.runOnce()));
    }
    expect(overlaps).toBe(0);
    expect([...order.values()].every((s) => s.join() === 'cancel,reschedule,note')).toBe(true);
    expect([...order.values()].flat()).toHaveLength(120);
  });
});

describe('A3 fairness and priority', () => {
  it("one tenant's 10,000 items delay neither another tenant's P0 nor a same-class item", async () => {
    const reg = new WorkRegistry();
    const seen: { tenant: string; kind: string; at: number }[] = [];
    const handler: WorkKind['handler'] = async (ctx) => {
      seen.push({ tenant: ctx.item.tenantId, kind: ctx.item.kind, at: Date.now() });
      await new Promise((r) => setTimeout(r, 15));
      await ctx.inTenant((tx) => ctx.completeIn(tx));
      return { status: 'done' };
    };
    reg.register({ ...base, name: 'test.bulk_import_row', pool: 'd', priority: 3, handler });
    reg.register({ ...base, name: 'test.campaign_send', pool: 'a', priority: 2, handler });
    reg.register({ ...base, name: 'test.confirmation', pool: 'a', priority: 0, handler });

    // Tenant A: 10,000 bulk items (pool d) and 10,000 same-pool campaign sends (pool a, P2)
    await t.db.withTenant(A, async (tx) => {
      await sql`insert into platform.work_item (kind, pool, priority, runs_in_maintenance, runs_when_suspended, not_before, correlation_id)
                select k, p, pr, false, false, now() - interval '1 minute', ${A}
                  from generate_series(1, 10000), (values ('test.bulk_import_row', 'd', 3), ('test.campaign_send', 'a', 2)) v(k, p, pr)`.execute(
        tx.db,
      );
    });
    // 40 other tenants with a small backlog in pool a
    const others: string[] = [];
    for (let i = 0; i < 40; i++) {
      const o = (await makeTenant(t.db, `Other ${i}`)).tenantId;
      others.push(o);
      await t.db.withTenant(o, (tx) =>
        sql`insert into platform.work_item (kind, pool, priority, runs_in_maintenance, runs_when_suspended, not_before, correlation_id)
            select 'test.campaign_send', 'a', 2, false, false, now() - interval '30 seconds', ${o} from generate_series(1, 5)`.execute(
          tx.db,
        ),
      );
    }
    const pools = [
      new WorkerPool(t.db, reg, systemClock, { pool: 'a', workerId: 'a1', concurrency: 4, pollMs: 20 }),
      new WorkerPool(t.db, reg, systemClock, { pool: 'd', workerId: 'd1', concurrency: 4, pollMs: 20 }),
    ];
    pools.forEach((p) => {
      p.start();
    });
    await new Promise((r) => setTimeout(r, 300)); // queues are busy
    const t0 = Date.now();
    await enq(B, reg, systemClock, 'test.confirmation');
    await enq(B, reg, systemClock, 'test.campaign_send');
    for (let i = 0; i < 300 && seen.filter((s) => s.tenant === B).length < 2; i++)
      await new Promise((r) => setTimeout(r, 20));
    await Promise.all(pools.map((p) => p.stop()));
    const bP0 = seen.find((s) => s.tenant === B && s.kind === 'test.confirmation');
    const bP2 = seen.find((s) => s.tenant === B && s.kind === 'test.campaign_send');
    expect(bP0).toBeDefined();
    expect(bP2).toBeDefined();
    const p0Wait = (bP0?.at ?? Infinity) - t0;
    const p2Wait = (bP2?.at ?? Infinity) - t0;
    console.log(
      `A3 fairness: P0 wait ${p0Wait} ms; same-class wait ${p2Wait} ms (target: pool (a) oldest < 30 s)`,
    );
    expect(p0Wait).toBeLessThan(1_000);
    expect(p2Wait).toBeLessThan(5_000);
    const su = await t.raw('postgres');
    await su.query(
      `delete from platform.work_item where kind in ('test.bulk_import_row', 'test.campaign_send')`,
    );
  }, 60_000);

  it('a pool never claims a kind it does not know (rolling deploys)', async () => {
    const reg = new WorkRegistry();
    reg.register({ ...base, name: 'test.known', pool: 'a', handler: async () => ({ status: 'done' }) });
    const future = new WorkRegistry();
    future.register({
      ...base,
      name: 'test.added_in_next_release',
      pool: 'a',
      handler: async () => ({ status: 'done' }),
    });
    const id = (await enq(B, future, systemClock, 'test.added_in_next_release')) ?? '';
    expect(
      await new WorkerPool(t.db, reg, systemClock, { pool: 'a', workerId: 'old', concurrency: 4 }).runOnce(),
    ).toHaveLength(0);
    expect(await state(id, B)).toMatchObject({ state: 'ready', attempt: 0 });
    expect(
      await new WorkerPool(t.db, future, systemClock, {
        pool: 'a',
        workerId: 'new',
        concurrency: 4,
      }).runOnce(),
    ).toHaveLength(1);
  });
});

describe('A3 bulkhead: a slow kind in one pool delays nothing in another', () => {
  it('every send is done while every place of the slow pool is still occupied', async () => {
    const reg = new WorkRegistry();
    const places = 2;
    const sendTimes: number[] = [];
    const slowBusyAtSend: number[] = [];
    let slowBusy = 0;
    let openGate = () => {};
    const gate = new Promise<void>((r) => (openGate = r));
    reg.register({
      ...base,
      name: 'test.webhook_delivery',
      pool: 'c',
      // longer than the whole test: only the gate frees a slow place
      timeoutMs: 120_000,
      leaseMs: 180_000,
      handler: async () => {
        slowBusy++;
        await gate;
        slowBusy--;
        return { status: 'done' };
      },
    });
    reg.register({
      ...base,
      name: 'test.transactional_send',
      pool: 'a',
      priority: 0,
      handler: async (ctx) => {
        const s = Date.now();
        await ctx.inTenant((tx) => ctx.completeIn(tx));
        sendTimes.push(Date.now() - s);
        slowBusyAtSend.push(slowBusy);
        return { status: 'done' };
      },
    });
    // more slow items than places, so the slow pool also has a queue behind it
    for (let i = 0; i < 6; i++) await enq(B, reg, systemClock, 'test.webhook_delivery');
    const pool = (name: 'a' | 'c') =>
      new WorkerPool(t.db, reg, systemClock, {
        pool: name,
        workerId: `${name}1`,
        concurrency: places,
        inflightCapPerTenant: places, // one clinic may fill the pool
        pollMs: 20,
      });
    const until = async (done: () => boolean) => {
      for (const end = Date.now() + 20_000; !done() && Date.now() < end; )
        await new Promise((r) => setTimeout(r, 20));
    };
    const c = pool('c');
    const a = pool('a');
    c.start();
    a.start();
    try {
      await until(() => slowBusy === places);
      expect(slowBusy, 'the slow pool is full before the first send').toBe(places);
      for (let i = 0; i < 20; i++) await enq(B, reg, systemClock, 'test.transactional_send');
      await until(() => sendTimes.length === 20);
      expect(sendTimes, 'sends done while the slow pool is full').toHaveLength(20);
      expect(slowBusyAtSend).toEqual(Array(20).fill(places));
      expect(Math.max(...sendTimes)).toBeLessThan(500);
    } finally {
      openGate();
      await Promise.all([a.stop(), c.stop()]);
    }
  }, 60_000);

  it('a slow receiver times out and is tried again', async () => {
    const reg = new WorkRegistry();
    reg.register({
      ...base,
      name: 'test.webhook_timeout',
      pool: 'c',
      timeoutMs: 100,
      handler: () => forever(),
    });
    const id = (await enq(B, reg, systemClock, 'test.webhook_timeout')) ?? '';
    await new WorkerPool(t.db, reg, systemClock, { pool: 'c', workerId: 'c2', concurrency: 1 }).runOnce();
    expect(await state(id, B)).toMatchObject({ state: 'ready', last_error_code: 'timeout', failures: 1 });
  });
});

describe('A3 expiry, retries, dead letters, pause', () => {
  it('drop_after drops instead of running late', async () => {
    const clock = new TestClock('2026-03-01T08:00:00Z');
    const reg = new WorkRegistry();
    let ran = 0;
    reg.register({
      ...base,
      name: 'test.reminder',
      pool: 'a',
      expiry: { kind: 'caller' },
      handler: async () => {
        ran++;
        return { status: 'done' };
      },
    });
    const id =
      (await enq(A, reg, clock, 'test.reminder', { dropAfter: new Date('2026-03-01T08:00:01Z') })) ?? '';
    clock.advance(2_000);
    await new WorkerPool(t.db, reg, clock, { pool: 'a', workerId: 'x', concurrency: 1 }).runOnce();
    expect(ran).toBe(0);
    expect(await state(id, A)).toMatchObject({ state: 'dropped', last_error_code: 'expired' });
  });

  it('retries with backoff, then dead with its owner; non-retryable is dead at once', async () => {
    const clock = new TestClock('2026-03-01T08:00:00Z');
    const reg = new WorkRegistry();
    reg.register({
      ...base,
      name: 'test.flaky',
      pool: 'b',
      retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 },
      handler: async () => ({ status: 'retry', errorCode: 'vendor_503' }),
    });
    reg.register({
      ...base,
      name: 'test.invalid',
      pool: 'b',
      handler: async () => ({ status: 'dead', errorCode: 'validation_failed' }),
    });
    const flaky = (await enq(A, reg, clock, 'test.flaky')) ?? '';
    const invalid = (await enq(A, reg, clock, 'test.invalid')) ?? '';
    const pool = new WorkerPool(t.db, reg, clock, {
      pool: 'b',
      workerId: 'x',
      concurrency: 4,
      random: (max) => max - 1,
    });
    await pool.runOnce();
    expect(await state(flaky, A)).toMatchObject({ state: 'ready', failures: 1 });
    expect(await state(invalid, A)).toMatchObject({ state: 'dead', last_error_code: 'validation_failed' });
    expect(await pool.runOnce()).toHaveLength(0); // backoff: not due yet
    clock.advance(1_000);
    await pool.runOnce();
    expect(await state(flaky, A)).toMatchObject({ state: 'ready', failures: 2 });
    clock.advance(2_000);
    await pool.runOnce();
    expect(await state(flaky, A)).toMatchObject({
      state: 'dead',
      failures: 3,
      last_error_code: 'vendor_503',
    });
    expect(reg.get('test.flaky').deadLetterOwner).toBe('platform_operations');
  });

  it('maintenance holds everything except kinds that run in maintenance; suspension likewise; resume releases', async () => {
    const clock = new TestClock('2026-03-01T08:00:00Z');
    const reg = new WorkRegistry();
    const ran: string[] = [];
    const h: WorkKind['handler'] = async (ctx) => {
      ran.push(ctx.item.kind);
      await ctx.inTenant((tx) => ctx.completeIn(tx));
      return { status: 'done' };
    };
    reg.register({ ...base, name: 'test.marketing', pool: 'b', handler: h });
    reg.register({
      ...base,
      name: 'test.sequencer',
      pool: 'b',
      pause: { maintenance: 'run', suspended: 'run', besideExport: 'harmless' },
      handler: h,
    });
    reg.register({
      ...base,
      name: 'test.reminder_send',
      pool: 'b',
      pause: { maintenance: 'hold', suspended: 'run' },
      handler: h,
    });
    const C = (await makeTenant(t.db, 'Paused clinic')).tenantId;
    for (const k of ['test.marketing', 'test.sequencer', 'test.reminder_send']) await enq(C, reg, clock, k);
    const su = await t.raw('postgres');
    const pool = new WorkerPool(t.db, reg, clock, {
      pool: 'b',
      workerId: 'x',
      concurrency: 5,
      inflightCapPerTenant: 5,
      perTenantPerRound: 5,
    });

    await su.query(`update platform.tenant set mode = 'maintenance' where id = $1`, [C]);
    await pool.runOnce();
    expect(ran).toEqual(['test.sequencer']);
    await su.query(`update platform.tenant set mode = 'normal', state = 'suspended' where id = $1`, [C]);
    await pool.runOnce();
    expect(ran).toEqual(['test.sequencer', 'test.reminder_send']);
    await su.query(`update platform.tenant set state = 'active' where id = $1`, [C]);
    await pool.runOnce();
    expect(ran).toEqual(['test.sequencer', 'test.reminder_send', 'test.marketing']);
  });
});

describe('A3 outcome_unknown: the platform records when the external effect is uncertain', () => {
  it('a handler returning outcome_unknown puts the item into outcome_unknown state with its error code', async () => {
    const clock = new TestClock('2026-03-01T08:00:00Z');
    const reg = new WorkRegistry();
    let attempt = 0;
    reg.register({
      ...base,
      name: 'test.uncertain_call',
      pool: 'b',
      retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 },
      handler: async (ctx) => {
        attempt = ctx.item.attempt;
        if (attempt === 1) {
          return { status: 'outcome_unknown', errorCode: 'vendor_timeout_after_submit' };
        }
        await ctx.inTenant((tx) => ctx.completeIn(tx));
        return { status: 'done' };
      },
    });
    const id = (await enq(A, reg, clock, 'test.uncertain_call')) ?? '';
    const pool = new WorkerPool(t.db, reg, clock, { pool: 'b', workerId: 'x', concurrency: 1 });
    await pool.runOnce();
    const s = await state(id, A);
    expect(s).toMatchObject({
      state: 'outcome_unknown',
      last_error_code: 'vendor_timeout_after_submit',
      failures: 1,
    });
    // outcome_unknown is a terminal state: the item is NOT retried (needs manual investigation)
    clock.advance(60_000);
    expect(await pool.runOnce()).toHaveLength(0);
    expect(await state(id, A)).toMatchObject({ state: 'outcome_unknown' });
  });

  it('outcome_unknown is distinct from dead: dead comes from a known failure, outcome_unknown from uncertainty', async () => {
    const clock = new TestClock('2026-03-01T08:00:00Z');
    const reg = new WorkRegistry();
    reg.register({
      ...base,
      name: 'test.dead_item',
      pool: 'b',
      handler: async () => ({ status: 'dead', errorCode: 'validation_failed' }),
    });
    reg.register({
      ...base,
      name: 'test.unknown_item',
      pool: 'b',
      handler: async () => ({ status: 'outcome_unknown', errorCode: 'reconcile_impossible' }),
    });
    const deadId = (await enq(A, reg, clock, 'test.dead_item')) ?? '';
    const unknownId = (await enq(A, reg, clock, 'test.unknown_item')) ?? '';
    const pool = new WorkerPool(t.db, reg, clock, { pool: 'b', workerId: 'x', concurrency: 4 });
    await pool.runOnce();
    expect(await state(deadId, A)).toMatchObject({ state: 'dead', last_error_code: 'validation_failed' });
    expect(await state(unknownId, A)).toMatchObject({
      state: 'outcome_unknown',
      last_error_code: 'reconcile_impossible',
    });
  });
});

describe('A3 webhook bulkhead: real 15 s timeout, enqueue-to-start latency, second endpoint unaffected', () => {
  it('webhook endpoint times out at 15 s; a different endpoint in another pool starts within 1 s of enqueue', async () => {
    const reg = new WorkRegistry();
    const webhookStarts: number[] = [];
    const otherStarts: { enqueuedAt: number; startedAt: number }[] = [];
    reg.register({
      ...base,
      name: 'test.webhook_slow',
      pool: 'c',
      timeoutMs: 15_000,
      leaseMs: 30_000,
      // A long retry delay keeps a timed-out item out of pool c until the test has read it. With the 1 s base
      // delay of `base`, full jitter let pool c claim it again before stop() (S17-29: state 'claimed' or 2 failures).
      retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 60_000 },
      handler: async () => {
        webhookStarts.push(Date.now());
        await new Promise((r) => setTimeout(r, 25_000)); // 25 s: exceeds the 15 s timeout
        return { status: 'done' };
      },
    });
    reg.register({
      ...base,
      name: 'test.other_endpoint',
      pool: 'a',
      priority: 0,
      handler: async (ctx) => {
        otherStarts.push({ enqueuedAt: ctx.item.notBefore.getTime(), startedAt: Date.now() });
        await ctx.inTenant((tx) => ctx.completeIn(tx));
        return { status: 'done' };
      },
    });

    // Enqueue 4 slow webhook items to saturate pool c
    await t.db.withTenant(B, async (tx) => {
      for (let i = 0; i < 4; i++)
        await enqueue(tx, reg, systemClock, { kind: 'test.webhook_slow', correlationId: B });
    });

    const poolC = new WorkerPool(t.db, reg, systemClock, {
      pool: 'c',
      workerId: 'c1',
      concurrency: 4,
      inflightCapPerTenant: 4, // all 4 slow items run at once: pool c is really saturated (default cap is 2)
      pollMs: 100,
    });
    const poolA = new WorkerPool(t.db, reg, systemClock, {
      pool: 'a',
      workerId: 'a1',
      concurrency: 4,
      pollMs: 100,
    });
    poolC.start();
    poolA.start();

    // Wait for webhook handlers to start
    await new Promise((r) => setTimeout(r, 500));
    expect(webhookStarts).toHaveLength(4);

    // Now enqueue items for the other endpoint while webhooks are stuck
    const enqueueTime = Date.now();
    for (let i = 0; i < 5; i++) {
      await enq(B, reg, systemClock, 'test.other_endpoint');
    }

    // Wait for the other endpoint to process (should be fast since it's in pool a)
    for (let i = 0; i < 100 && otherStarts.length < 5; i++) await new Promise((r) => setTimeout(r, 50));

    expect(otherStarts).toHaveLength(5);

    // Measure enqueue-to-start latency: every "other" item started within 1 s of enqueue
    for (const s of otherStarts) {
      const latency = s.startedAt - enqueueTime;
      expect(latency).toBeLessThan(1_000);
    }

    // Wait until every webhook item has recorded its timeout (no fixed sleep: under load the round trip varies).
    const timedOut = () =>
      t.db.withTenant(B, async (tx) =>
        Number(
          (
            await sql<{ n: string }>`select count(*) as n from platform.work_item
             where kind = 'test.webhook_slow' and last_error_code = 'timeout'`.execute(tx.db)
          ).rows[0]?.n,
        ),
      );
    for (let i = 0; i < 400 && (await timedOut()) < 4; i++) await new Promise((r) => setTimeout(r, 50));
    const firstStart = Math.min(...webhookStarts);
    expect(Date.now() - firstStart).toBeGreaterThanOrEqual(15_000); // nothing timed out before 15 s

    await Promise.all([poolA.stop(), poolC.stop()]);

    // The webhook items timed out and are back to ready with 'timeout' error
    const webhookItems = await t.db.withTenant(
      B,
      async (tx) =>
        (
          await sql<{
            state: string;
            last_error_code: string | null;
            failures: number;
          }>`select state, last_error_code, failures from platform.work_item
           where kind = 'test.webhook_slow' order by id`.execute(tx.db)
        ).rows,
    );
    for (const wi of webhookItems) {
      expect(wi).toMatchObject({ state: 'ready', last_error_code: 'timeout', failures: 1 });
    }

    console.log(
      `A3 webhook bulkhead: ${webhookStarts.length} webhooks started, all timed out at 15 s; ` +
        `other endpoint latency max ${Math.max(...otherStarts.map((s) => s.startedAt - enqueueTime))} ms`,
    );
  }, 60_000);
});

describe('A3 registry: every kind declares pool, ordering key, expiry, pause, retry, owner (CI)', () => {
  it('rejects incomplete or unsafe declarations', () => {
    const ok = {
      ...base,
      name: 'test.ok',
      pool: 'a' as const,
      handler: async () => ({ status: 'done' as const }),
    };
    expect(validateKind(ok)).toEqual([]);
    expect(validateKind({ ...ok, leaseMs: 1000, timeoutMs: 5000 })).toHaveLength(1);
    expect(validateKind({ ...ok, expiry: { kind: 'never', reason: '' } })).toHaveLength(1);
    expect(
      validateKind({
        ...ok,
        pool: 'e',
        pause: { maintenance: 'run', suspended: 'hold', besideExport: 'harmless' },
      }),
    ).toHaveLength(1);
    // M12-02d (PADR-100 point 3): whatever can run in maintenance says what it does beside the export of a move
    for (const pause of [
      { maintenance: 'run', suspended: 'hold' },
      { maintenance: 'hold', suspended: 'hold', maintenanceByItem: true },
      { maintenance: 'hold', suspended: 'hold', movedOutByItem: true },
    ] as const) {
      expect(validateKind({ ...ok, pause })).toHaveLength(1);
      expect(validateKind({ ...ok, pause: { ...pause, besideExport: 'counts' } })).toEqual([]);
    }
    expect(validateKind({ ...ok, retry: { maxAttempts: 0, baseDelayMs: 1, maxDelayMs: 1 } })).toHaveLength(1);
    const reg = new WorkRegistry();
    reg.register(ok);
    expect(() => reg.register(ok)).toThrow(/twice/);
  });

  it('enqueue enforces the declaration: ordering key and expiry', async () => {
    const reg = new WorkRegistry();
    reg.register({
      ...base,
      name: 'test.keyed',
      pool: 'a',
      orderingKey: 'required',
      handler: async () => ({ status: 'done' }),
    });
    reg.register({
      ...base,
      name: 'test.expiring',
      pool: 'a',
      expiry: { kind: 'caller' },
      handler: async () => ({ status: 'done' }),
    });
    await expect(enq(A, reg, systemClock, 'test.keyed')).rejects.toThrow(/ordering key/);
    await expect(enq(A, reg, systemClock, 'test.expiring')).rejects.toThrow(/drop_after/);
  });

  it('coalesces by dedupe key: one ready item per key', async () => {
    const reg = new WorkRegistry();
    reg.register({
      ...base,
      name: 'test.recompute',
      pool: 'd',
      priority: 2,
      handler: async () => ({ status: 'done' }),
    });
    const ids = await t.db.withTenant(A, async (tx: TenantTx) => {
      const out: (string | null)[] = [];
      for (let i = 0; i < 300; i++)
        out.push(
          await enqueue(tx, reg, systemClock, {
            kind: 'test.recompute',
            correlationId: A,
            dedupeKey: 'funnel:2026-03',
          }),
        );
      return out;
    });
    expect(ids.filter(Boolean)).toHaveLength(1);
  });
});
