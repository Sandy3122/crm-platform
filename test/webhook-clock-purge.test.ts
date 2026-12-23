// M12-14, handed over from the reviews of M12-13: the clock that leads to `paused` (what a receiver that asks to wait can and cannot
// do with it), and the purge of old deliveries and deleted endpoints. Real PostgreSQL, the real work pools, real HTTP.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  ensureWebhookKeySweep,
  ensureWebhookPurge,
  ensureWebhookSenders,
  purgeWebhooks,
  registerWebhookKeySweep,
} from '../src/platform/webhooks/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import type { Tenant } from './support/service-client.ts';
import { Receiver, webhookRig } from './support/webhook-rig.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-12-23T08:00:00Z');
const one = new Receiver();
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let rig: ReturnType<typeof webhookRig>;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  root = await t.raw('postgres');
  await one.start();
  rig = webhookRig(t, clock, [one]);
  registerWebhookKeySweep(rig.registry, { clock, secrets: rig.secrets });
}, 60_000);
afterAll(async () => {
  one.stop();
  await t?.dispose();
});
beforeEach(async () => {
  await root.query('delete from platform.webhook_delivery');
  one.hits.length = 0;
  one.answer = () => ({ status: 204 });
});

async function pass(ms: number, step: number) {
  for (let at = 0; at < ms; at += step) {
    clock.advance(step);
    await rig.drain('c');
  }
}
async function notices(tenant: Tenant): Promise<string[]> {
  await rig.drain('d');
  return (await rig.q<{ title: string }>(tenant, sql`select title from task.task`))
    .map((x) => x.title)
    .sort();
}
const failingSince = async (tenant: Tenant, id: string) =>
  (
    await rig.q<{ at: Date | null }>(
      tenant,
      sql`select failing_since as at from platform.webhook_endpoint where id = ${id}`,
    )
  )[0]?.at?.getTime() ?? null;

describe('a receiver that asks to wait', () => {
  it.each([1, 12, 72])(
    '%i hours each time, at a clinic where something always changes: paused after the whole period, one notice',
    async (hours) => {
      const s = await rig.side();
      const e = await rig.endpoint(s, one);
      one.answer = () => ({ status: 503, headers: { 'retry-after': String(hours * 3_600) } });
      await rig.change(s, 20);
      await rig.drain('c');
      for (let h = 0; h < 90; h += 2) {
        await rig.change(s);
        await pass(2 * HOUR, HOUR);
      }
      expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy' });
      // the first answer after 91 hours ends it
      await pass((hours + 2) * HOUR + (hours === 72 ? 54 * HOUR : 0), HOUR);
      expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'paused' });
      expect(await notices(s.tenant)).toEqual(['webhook_paused']);
      await rig.drain('c');
      expect((await rig.deliveries(s.tenant, e.id)).every((d) => d.state === 'dead')).toBe(true);
    },
    120_000,
  );

  it('3 days once, then a day of failures: not paused by the wait alone, and one success makes it healthy', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    one.answer = () => ({ status: 503, headers: { 'retry-after': String(72 * 3_600) } });
    await rig.change(s, 8);
    await rig.drain('c');
    const asked = one.hits.length;
    expect(asked).toBeLessThanOrEqual(2);
    await pass(71 * HOUR, HOUR);
    expect(one.hits).toHaveLength(asked);
    one.answer = () => ({ status: 500 });
    await pass(12 * HOUR, 10 * MINUTE);
    expect(one.hits.length).toBeGreaterThan(asked + 10);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'failing' });
    one.answer = () => ({ status: 200 });
    await pass(20 * HOUR, HOUR);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 0 });
    expect(await notices(s.tenant)).toEqual(['webhook_failing']);
  }, 120_000);
});

describe('the start of the failing time', () => {
  it('ends with the delivery that was dropped: a failure weeks later is a first one', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    one.answer = () => ({ status: 503 });
    await rig.change(s);
    await rig.drain('c');
    expect(await failingSince(s.tenant, e.id)).toBe(clock.now().getTime());
    const subscribed = `endpoint_id = '${e.id}' and change_type = 'updated'`;
    await root.query(`delete from platform.webhook_subscription where ${subscribed}`);
    await pass(10 * MINUTE, 5 * MINUTE);
    expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([{ state: 'dropped' }]);
    expect(await failingSince(s.tenant, e.id)).toBeNull();
    await root.query(
      `insert into platform.webhook_subscription (tenant_id, endpoint_id, resource_type, change_type) values ($1, $2, 'contact', 'updated')`,
      [s.tenant.tenantId, e.id],
    );
    clock.advance(10 * DAY);
    await rig.change(s);
    await rig.drain('c');
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy' });
    expect(await failingSince(s.tenant, e.id)).toBe(clock.now().getTime());
  });

  it('goes on from the oldest one that failed and is still owed', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    const gone = await rig.contact(s.tenant);
    await rig.number(s.tenant);
    await root.query('delete from platform.webhook_delivery');
    one.answer = () => ({ status: 503 });
    await rig.change({ tenant: s.tenant, contactId: gone });
    await rig.drain('c');
    await pass(5 * HOUR, 5 * MINUTE); // longer steps would look like a hold
    const first = await failingSince(s.tenant, e.id);
    await rig.change(s);
    const second = clock.now().getTime();
    await pass(HOUR, 5 * MINUTE);
    await root.query('delete from platform.change_entry where tenant_id = $1 and entity_id = $2', [
      s.tenant.tenantId,
      gone,
    ]);
    expect(await failingSince(s.tenant, e.id)).toBe(first);
    await pass(12 * HOUR, 5 * MINUTE);
    expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state).sort()).toEqual(['dropped', 'waiting']);
    expect(await failingSince(s.tenant, e.id)).toBe(second);
  });
});

describe('the purge', () => {
  const rows = async (tenant: Tenant) =>
    (
      await root.query(
        `select (select count(*)::int from platform.webhook_delivery where tenant_id = $1) as deliveries,
                (select count(*)::int from platform.webhook_endpoint where tenant_id = $1) as endpoints,
                (select count(*)::int from platform.webhook_key where tenant_id = $1) as keys`,
        [tenant.tenantId],
      )
    ).rows[0];
  const inTenant = (tenant: Tenant) => ({
    purge: () =>
      t.db.withTenant(tenant.tenantId, (tx) => ensureWebhookPurge(tx, rig.registry, clock, uuidv7())),
    sweep: () =>
      t.db.withTenant(tenant.tenantId, (tx) => ensureWebhookKeySweep(tx, rig.registry, clock, uuidv7())),
    senders: () =>
      t.db.withTenant(tenant.tenantId, (tx) => ensureWebhookSenders(tx, rig.registry, clock, uuidv7())),
  });

  it('removes finished deliveries older than 30 days, of this tenant only, and keeps the endpoint and what waits', async () => {
    const [s, other] = [await rig.side(), await rig.side()];
    const e = await rig.endpoint(s, one);
    const theirs = await rig.endpoint(other, one);
    await rig.change(s, 2);
    await rig.change(other);
    await rig.drain('c');
    clock.advance(29 * DAY);
    await rig.change(s);
    await rig.drain('c');
    expect(await inTenant(s.tenant).purge()).toBe(false);
    clock.advance(DAY + MINUTE);
    // one that is still owed is not taken, however old it is
    await root.query(
      `insert into platform.webhook_delivery (tenant_id, id, endpoint_id, kind, next_attempt_at, created_at)
       values ($1, $2, $3, 'ping', $4, $5)`,
      [s.tenant.tenantId, uuidv7(), e.id, new Date(clock.now().getTime() + DAY), new Date('2026-01-01')],
    );
    expect(await inTenant(s.tenant).purge()).toBe(true);
    expect(await inTenant(s.tenant).purge()).toBe(false); // one a day
    await rig.drain('b');
    expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state).sort()).toEqual([
      'delivered',
      'waiting',
    ]);
    expect(await rig.deliveries(other.tenant, theirs.id)).toHaveLength(1);
    expect(rig.logs.filter((l) => l.includes('"webhook.purged"'))).toHaveLength(1);
  });

  it('a deleted endpoint: its deliveries go, its row waits for the key sweep, and in the end nothing is left', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    await rig.change(s, 3);
    await rig.drain('c');
    one.answer = () => ({ status: 500 });
    await rig.change(s, 2); // still waiting when it is deleted
    await rig.drain('c');
    await root.query(
      `update platform.webhook_endpoint set url = null, host = null, deleted_at = $2 where id = $1`,
      [e.id, clock.now()],
    );
    await root.query('delete from platform.webhook_subscription where endpoint_id = $1', [e.id]);
    await root.query('update platform.webhook_key set retire_at = $2 where endpoint_id = $1', [
      e.id,
      clock.now(),
    ]);
    const { purge, sweep, senders } = inTenant(s.tenant);
    await senders();
    await pass(10 * MINUTE, 5 * MINUTE); // a sender ends what waits
    clock.advance(31 * DAY);
    expect(await purge()).toBe(true);
    await rig.drain('b');
    expect(await rows(s.tenant)).toEqual({ deliveries: 0, endpoints: 1, keys: 1 }); // the key names a secret
    clock.advance(DAY + MINUTE);
    expect(await purge()).toBe(false); // nothing it could do yet
    expect(await sweep()).toBe(true);
    await rig.drain('b');
    expect(await purge()).toBe(true);
    await rig.drain('b');
    expect(await rows(s.tenant)).toEqual({ deliveries: 0, endpoints: 0, keys: 0 });
    await expect(rig.secrets.reveal(e.ref)).rejects.toThrow();
  });

  it('goes on after a full batch', async () => {
    const s = await rig.side();
    await rig.endpoint(s, one);
    await rig.change(s, 5);
    await rig.drain('c');
    const before = new Date(clock.now().getTime() + 1);
    const batch = () => t.db.withTenant(s.tenant.tenantId, (tx) => purgeWebhooks(tx, before, 3));
    expect([await batch(), await batch()]).toEqual([
      { deliveries: 3, endpoints: 0, more: true },
      { deliveries: 2, endpoints: 0, more: false },
    ]);
  });
});
