// M12-13: receivers that fail, clinics on hold and workers that die (PADR-050, 049). Real PostgreSQL, the real work pools, real
// HTTP to receivers on this machine. What is sent, and to whom: test/webhook-delivery.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { ensureWebhookSenders } from '../src/platform/webhooks/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import type { Tenant } from './support/service-client.ts';
import { Receiver, webhookRig } from './support/webhook-rig.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const clock = new TestClock('2026-12-23T08:00:00Z');
const [one, two] = [new Receiver(), new Receiver()];
let t: TestDb;
let rig: ReturnType<typeof webhookRig>;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  await Promise.all([one.start(), two.start()]);
  rig = webhookRig(t, clock, [one, two]);
}, 60_000);
afterAll(async () => {
  one.stop();
  two.stop();
  await t?.dispose();
});
beforeEach(() => {
  for (const r of [one, two]) {
    r.hits.length = 0;
    r.answer = () => ({ status: 204 });
  }
  rig.mailer.adminNotices.length = 0;
});

/** the notices the admins got: the Tasks, and the mails by kind */
async function notices(tenant: Tenant): Promise<string[]> {
  await rig.drain('d');
  const r = await rig.q<{ title: string }>(tenant, sql`select title from task.task order by created_at, id`);
  return r.map((x) => x.title).sort(); // two that were mailed in one go have no order
}
/** moves the clock in steps, sending what is due at each */
async function pass(ms: number, step: number) {
  for (let at = 0; at < ms; at += step) {
    clock.advance(step);
    await rig.drain('c');
  }
}

describe('answers', () => {
  it('a 3xx is a failure and is not followed; a retry carries the same webhook-id and a new time', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    one.answer = (_h, n) =>
      n === 1 ? { status: 307, headers: { location: `${two.origin}/elsewhere` } } : { status: 200 };
    await rig.change(s);
    await rig.drain('c');
    expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([
      { state: 'waiting', attempts: 1, status: 307, error: 'redirect_refused' },
    ]);
    clock.advance(6_000);
    await rig.drain('c');
    expect(two.hits).toHaveLength(0);
    const [first, second] = one.hits.map((h) => h.headers);
    expect(second?.['webhook-id']).toBe(first?.['webhook-id']);
    expect(Number(second?.['webhook-timestamp'])).toBeGreaterThan(Number(first?.['webhook-timestamp']));
    expect((await rig.deliveries(s.tenant, e.id))[0]).toMatchObject({ state: 'delivered', attempts: 2 });
  });

  it.each([429, 503])('%i with Retry-After slows that endpoint only', async (status) => {
    const s = await rig.side();
    await rig.endpoint(s, one);
    await rig.endpoint(s, two);
    one.answer = (_h, n) => (n === 1 ? { status, headers: { 'retry-after': '1800' } } : { status: 200 });
    await rig.change(s);
    await rig.drain('c');
    await rig.change(s);
    await pass(28 * MINUTE, 7 * MINUTE);
    expect([one.hits.length, two.hits.length]).toEqual([1, 2]);
    await pass(3 * MINUTE, MINUTE);
    expect([one.hits.length, two.hits.length]).toEqual([3, 2]);
  });

  it('410 turns the endpoint off at once, with one notice; what waits can be replayed and nothing new is made', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    one.answer = () => ({ status: 410 });
    await rig.change(s, 4);
    await rig.drain('c');
    clock.advance(MINUTE);
    await rig.drain('c');
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'disabled' });
    const before = await rig.deliveries(s.tenant, e.id);
    expect(before.map((d) => d.state)).toEqual(['dead', 'dead', 'dead', 'dead']);
    await rig.change(s);
    expect(await rig.deliveries(s.tenant, e.id)).toHaveLength(4);
    expect(await notices(s.tenant)).toEqual(['webhook_disabled']);
  });

  it('an answer of the address before a change says nothing about the new one', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    one.answer = async () => {
      await rig.q(s.tenant, sql`update platform.webhook_endpoint set url = ${two.url} where id = ${e.id}`);
      return { status: 410 };
    };
    await rig.change(s);
    await rig.drain('c');
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 0 });
    clock.advance(6_000);
    await rig.drain('c');
    expect(two.hits).toHaveLength(1);
  });
});

describe('failing and paused', () => {
  it('five in a row: failing, one notice as a Task and by mail; then one probe at a time; a success ends it and the rest goes', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    await rig.endpoint(s, two);
    const staff = async (email: string, permissions: string[]) => {
      const m = await addStaffMember(t.db, rig.identityKeys, { tenantId: s.tenant.tenantId, email });
      await grantPermissions(
        t.db,
        s.tenant.tenantId,
        { kind: 'membership', id: m.membershipId },
        permissions,
      );
    };
    await staff('hooks-admin@example.invalid', ['webhooks.manage']);
    await staff('hooks-other@example.invalid', ['contacts.view']);
    one.answer = () => ({ status: 500 });
    await rig.change(s, 9);
    await rig.drain('c');
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'failing' });
    const tried = one.hits.length;
    expect(tried).toBeLessThanOrEqual(6); // the fifth failure stops the run; a request that was open then may still end
    expect(two.hits).toHaveLength(9); // the clinic's other endpoint got everything meanwhile
    expect(await notices(s.tenant)).toEqual(['webhook_failing']);
    expect(rig.mailer.adminNotices.map((m) => [m.to, m.kind])).toEqual([
      ['hooks-admin@example.invalid', 'webhook_failing'],
    ]);
    await pass(2 * MINUTE, 5_000);
    expect(one.hits.length - tried).toBeLessThanOrEqual(5); // pauses of 10, 20, 40, 80 s
    one.answer = () => ({ status: 200 });
    await pass(10 * MINUTE, 30_000);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 0 });
    expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state)).toEqual(Array(9).fill('delivered'));
    expect(rig.mailer.adminNotices).toHaveLength(1);
    expect(await notices(s.tenant)).toEqual(['webhook_failing']);
  });
});

describe('three days', () => {
  it('ten attempts over about 3 days, then dead and the endpoint is paused with one notice; new entries make no delivery', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    const times: number[] = [];
    one.answer = () => {
      times.push(clock.now().getTime());
      return { status: 500 };
    };
    await rig.change(s);
    await rig.drain('c');
    await pass(5 * MINUTE, 5_000);
    await pass(60 * HOUR, 30 * MINUTE);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'failing' });
    await pass(34 * HOUR, HOUR);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'paused' });
    const hours = ((times.at(-1) as number) - (times[0] as number)) / HOUR;
    expect(hours).toBeGreaterThan(60);
    expect(hours).toBeLessThan(93);
    expect(times.length).toBeGreaterThanOrEqual(9); // at the tenth, or before it after the longest time ten can take
    expect(new Set(one.hits.map((h) => h.headers['webhook-id'])).size).toBe(1);
    expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state)).toEqual(['dead']);
    await rig.change(s);
    expect(await rig.deliveries(s.tenant, e.id)).toHaveLength(1);
    expect(await notices(s.tenant)).toEqual(['webhook_failing', 'webhook_paused']);
  }, 120_000);

  it('one change the receiver never takes, while others arrive: it ends dead with its own notice, the endpoint goes on', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    const bad = await rig.contact(s.tenant);
    one.answer = (h) => ({ status: h.data.id === bad ? 422 : 200 });
    await rig.number(s.tenant);
    await rig.drain('c');
    await pass(HOUR, 5 * MINUTE);
    for (let i = 0; i < 34; i++) {
      if (i % 2 === 0) await rig.change(s);
      await pass(4 * HOUR, 4 * HOUR);
    }
    const d = await rig.deliveries(s.tenant, e.id);
    expect(d.filter((x) => x.state !== 'delivered')).toMatchObject([
      { state: 'dead', attempts: 10, status: 422 },
    ]);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy' });
    expect(await notices(s.tenant)).toEqual(['webhook_undelivered']);
  }, 120_000);
});

describe('holds', () => {
  const setTenant = async (tenant: Tenant, set: string) =>
    (await t.raw('postgres')).query(`update platform.tenant set ${set} where id = $1`, [tenant.tenantId]);

  it.each([
    [
      'maintenance',
      `mode = 'maintenance', maintenance_since = now()`,
      `mode = 'normal', maintenance_since = null`,
    ],
    [
      'suspension',
      `clinic_phone = '+97145550142', state = 'suspended', suspended_at = now(), decision_due_on = now()::date + 30`,
      `state = 'active', suspended_at = null, decision_due_on = null`,
    ],
  ])(
    '%s: nothing is tried or counted, new entries are kept, the 3 days stand still, and all goes afterwards',
    async (_n, hold, end) => {
      const s = await rig.side();
      const e = await rig.endpoint(s, one);
      one.answer = () => ({ status: 500 });
      await rig.change(s, 5);
      await rig.drain('c');
      await pass(MINUTE, 6_000);
      const failing = await rig.health(s.tenant, e.id);
      expect(failing).toMatchObject({ state: 'failing' });
      const tried = one.hits.length;
      await setTenant(s.tenant, hold);
      await rig.change(s);
      const held = await rig.deliveries(s.tenant, e.id);
      await pass(4 * 24 * HOUR, 12 * HOUR);
      expect(one.hits).toHaveLength(tried);
      expect(await rig.deliveries(s.tenant, e.id)).toEqual(held);
      expect(await rig.health(s.tenant, e.id)).toEqual(failing);
      await setTenant(s.tenant, end);
      await rig.drain('c'); // one more failure, four days later: not "failing for 3 days"
      expect(one.hits).toHaveLength(tried + 1);
      expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'failing' });
      one.answer = () => ({ status: 200 });
      await pass(3 * HOUR, 5 * MINUTE);
      expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state)).toEqual(Array(6).fill('delivered'));
    },
  );
});

describe('workers that die, lose their claim or stop', () => {
  // what a worker that died after its request leaves: the delivery is `sending` and has no result
  const undo = (tenant: Tenant, id: string) =>
    rig.q(
      tenant,
      sql`update platform.webhook_delivery set state = 'sending', finished_at = null, last_status = null,
                 last_duration_ms = null, lease_until = ${new Date(clock.now().getTime() + MINUTE)} where endpoint_id = ${id}`,
    );
  const wake = (tenant: Tenant) =>
    t.db.withTenant(tenant.tenantId, (tx) => ensureWebhookSenders(tx, rig.registry, clock, uuidv7()));

  it('a crash after the send: the delivery goes again with the same webhook-id, and is never lost', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    await rig.change(s);
    await rig.drain('c');
    await undo(s.tenant, e.id);
    await rig.q(
      s.tenant,
      sql`update platform.work_item set state = 'claimed', finished_at = null, claimed_by = ${uuidv7()},
                 lease_until = ${new Date(clock.now().getTime() + MINUTE)}
           where kind = 'webhook.deliver' and ordering_key like '%:0'`,
    );
    expect(await wake(s.tenant)).toBe(0); // its item is still there
    await rig.drain('c');
    expect(one.hits).toHaveLength(1); // the lease of the lost request still runs
    await pass(3 * MINUTE, 30_000);
    expect(one.hits).toHaveLength(2);
    expect(one.hits[1]?.headers['webhook-id']).toBe(one.hits[0]?.headers['webhook-id']);
    expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state)).toEqual(['delivered']);
  });

  it('a delivery whose sender is gone for good is found by the hourly pass of the worker', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    await rig.change(s);
    await rig.drain('c');
    await undo(s.tenant, e.id);
    await pass(HOUR, 30 * MINUTE);
    expect(one.hits).toHaveLength(1);
    expect(await wake(s.tenant)).toBe(1);
    expect(await wake(s.tenant)).toBe(0);
    await rig.drain('c');
    expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state)).toEqual(['delivered']);
    expect(one.hits).toHaveLength(2);
  });

  it('a worker that lost its claim stops its request and writes nothing', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    one.answer = async () => {
      await rig.q(
        s.tenant,
        sql`update platform.work_item set attempt = attempt + 1 where kind = 'webhook.deliver' and state = 'claimed'`,
      );
      return { status: 500, afterMs: 9_000 };
    };
    await rig.change(s);
    const started = performance.now();
    await rig.pool('c').runOnce();
    expect(performance.now() - started).toBeLessThan(8_500); // the heartbeat every 5 s found out
    expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([
      { state: 'sending', attempts: 1, status: null, error: null },
    ]);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ failures: 0 });
  }, 20_000);

  it('a worker that is stopping gives the delivery back, not counted, and another one sends it', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    let open = () => {};
    const opened = new Promise<void>((r) => {
      open = r;
    });
    one.answer = (_h, n) => {
      open();
      return n === 1 ? { status: 200, afterMs: 9_000 } : { status: 200 };
    };
    await rig.change(s);
    const pool = rig.pool('c');
    pool.start();
    await opened;
    const started = performance.now();
    await pool.stop();
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([{ state: 'waiting', attempts: 0 }]);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ failures: 0 });
    clock.advance(MINUTE);
    await rig.drain('c');
    expect(one.hits.map((h) => h.headers['webhook-id'])).toEqual(
      Array(2).fill(one.hits[0]?.headers['webhook-id']),
    );
    expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state)).toEqual(['delivered']);
  }, 20_000);
});
