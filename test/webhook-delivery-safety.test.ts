// M12-13, the findings of its reviews: what must not count as a failure, what must not stop the feed, and what is asked again
// just before a request. Real PostgreSQL, the real work pools, real HTTP to a receiver on this machine.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { ensureWebhookSenders } from '../src/platform/webhooks/index.ts';
import { createTestDb, makeSandbox, type TestDb } from './support/db.ts';
import type { Tenant } from './support/service-client.ts';
import { Receiver, webhookRig } from './support/webhook-rig.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const clock = new TestClock('2026-12-23T08:00:00Z');
const [one, two] = [new Receiver(), new Receiver()];
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let rig: ReturnType<typeof webhookRig>;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  root = await t.raw('postgres');
  await Promise.all([one.start(), two.start()]);
  rig = webhookRig(t, clock, [one, two]);
}, 60_000);
afterAll(async () => {
  one.stop();
  two.stop();
  await t?.dispose();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await root.query('delete from platform.webhook_delivery'); // what an earlier test left would be sent in this one
  for (const r of [one, two]) {
    r.hits.length = 0;
    r.answer = () => ({ status: 204 });
  }
  rig.logs.length = 0;
});

const setTenant = (tenant: Tenant, set: string) =>
  root.query(`update platform.tenant set ${set} where id = $1`, [tenant.tenantId]);
const MAINTENANCE = `mode = 'maintenance', maintenance_since = now()`;
const NORMAL = `mode = 'normal', maintenance_since = null`;
async function notices(tenant: Tenant): Promise<string[]> {
  await rig.drain('d');
  return (await rig.q<{ title: string }>(tenant, sql`select title from task.task`))
    .map((x) => x.title)
    .sort();
}
async function pass(ms: number, step: number) {
  for (let at = 0; at < ms; at += step) {
    clock.advance(step);
    await rig.drain('c');
  }
}

describe('answers that ask to slow down', () => {
  it.each([429, 502, 503, 504])(
    '%i never makes an endpoint failing; for the whole period, it is paused',
    async (status) => {
      const s = await rig.side();
      const e = await rig.endpoint(s, one);
      one.answer = () => ({ status });
      await rig.change(s, 2);
      await rig.drain('c');
      await pass(HOUR, 5 * MINUTE);
      expect(one.hits.length).toBeGreaterThanOrEqual(6);
      await pass(48 * HOUR, 4 * HOUR);
      expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 0 });
      await pass(88 * HOUR, 4 * HOUR);
      expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'paused' });
      expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state)).toEqual(['dead', 'dead']);
      expect(await notices(s.tenant)).toEqual(['webhook_paused']);
      const tried = one.hits.length;
      await rig.change(s);
      await pass(HOUR, 10 * MINUTE);
      expect(one.hits).toHaveLength(tried);
    },
    60_000,
  );

  it('one success in between: the delivery ends with its own notice, the endpoint goes on', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    const good = await rig.contact(s.tenant);
    await rig.number(s.tenant);
    await root.query('delete from platform.webhook_delivery');
    one.answer = (h) => ({ status: h.data.id === good ? 200 : 503 });
    await rig.change(s);
    await rig.drain('c');
    await pass(HOUR, 5 * MINUTE);
    await pass(36 * HOUR, 4 * HOUR);
    await rig.change({ tenant: s.tenant, contactId: good });
    await pass(100 * HOUR, 4 * HOUR);
    expect((await rig.deliveries(s.tenant, e.id)).map((d) => `${d.state} ${d.attempts}`)).toEqual([
      'dead 10',
      'delivered 1',
    ]);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 0 });
    expect(await notices(s.tenant)).toEqual(['webhook_undelivered']);
  }, 60_000);

  it('a failing endpoint that turns to 503 is paused too', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    one.answer = () => ({ status: 500 });
    await rig.change(s, 5);
    await rig.drain('c');
    await pass(MINUTE, 6_000);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'failing' });
    one.answer = () => ({ status: 503 });
    await pass(40 * HOUR, 2 * HOUR);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'failing' });
    await pass(96 * HOUR, 4 * HOUR);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'paused' });
    expect(await notices(s.tenant)).toEqual(['webhook_failing', 'webhook_paused']);
  }, 60_000);

  it('a hold of the clinic is not part of that period', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    one.answer = () => ({ status: 503 });
    await rig.change(s, 2);
    await rig.drain('c');
    await pass(HOUR, 5 * MINUTE);
    await setTenant(s.tenant, MAINTENANCE);
    await pass(100 * HOUR, 25 * HOUR);
    const tried = one.hits.length;
    await setTenant(s.tenant, NORMAL);
    await pass(10 * MINUTE, MINUTE);
    expect(one.hits.length).toBeGreaterThan(tried);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 0 });
  });

  it('a very short Retry-After does not lead to a request every second', async () => {
    const s = await rig.side();
    await rig.endpoint(s, one);
    one.answer = () => ({ status: 429, headers: { 'retry-after': '1' } });
    await rig.change(s, 60);
    await rig.drain('c');
    await pass(MINUTE, 1_000);
    expect(one.hits.length).toBeLessThanOrEqual(14); // 5 s apart
  });
});

it('two holds in a row of 40 hours each do not add up to 3 days of failures', async () => {
  const s = await rig.side();
  const e = await rig.endpoint(s, one);
  one.answer = () => ({ status: 500 });
  await rig.change(s, 5);
  await rig.drain('c');
  await pass(MINUTE, 6_000);
  for (let hold = 0; hold < 2; hold++) {
    await setTenant(s.tenant, MAINTENANCE);
    await pass(40 * HOUR, 10 * HOUR);
    const tried = one.hits.length;
    await setTenant(s.tenant, NORMAL);
    await pass(10 * MINUTE, 30_000);
    expect(one.hits.length).toBeGreaterThan(tried);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'failing' });
  }
});

it('a sandbox gets its webhooks like a clinic', async () => {
  const s = await rig.side(undefined, await makeSandbox(t.db, 'Hooks sandbox'));
  const e = await rig.endpoint(s, one);
  await rig.change(s);
  await rig.drain('c');
  expect(one.hits).toHaveLength(1);
  expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state)).toEqual(['delivered']);
});

describe('a hold of more than 3 days never pauses an endpoint', () => {
  it.each([
    ['0', 'waiting'],
    ['1', 'waiting'],
    ['0', 'sending'],
    ['1', 'sending'],
  ])('sender %s wakes first, the delivery was %s when the hold began', async (first, was) => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    one.answer = () => ({ status: 500 });
    await rig.change(s, 5);
    await rig.drain('c');
    await pass(MINUTE, 6_000);
    const failing = await rig.health(s.tenant, e.id);
    expect(failing).toMatchObject({ state: 'failing' });
    if (was === 'sending')
      // a worker died in a request
      await rig.q(
        s.tenant,
        sql`update platform.webhook_delivery set state = 'sending', attempts = attempts + 1,
                   lease_until = ${new Date(clock.now().getTime() + MINUTE)} where endpoint_id = ${e.id}`,
      );
    await setTenant(s.tenant, MAINTENANCE);
    clock.advance(100 * HOUR);
    await rig.drain('c');
    // only this sender runs until both have had their turn
    await rig.q(
      s.tenant,
      sql`update platform.work_item set not_before = ${new Date(clock.now().getTime() + 2 * MINUTE)}
           where kind = 'webhook.deliver' and state = 'ready' and ordering_key not like ${`%:${first}`}`,
    );
    await setTenant(s.tenant, NORMAL);
    const tried = one.hits.length;
    await pass(10 * MINUTE, 30_000);
    expect(one.hits.length).toBeGreaterThan(tried + 1);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'failing' });
  });
});

describe('a fault while the deliveries are made', () => {
  it('a range whose tries are used up is queued again by the hourly pass', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    await root.query('alter table platform.webhook_delivery add constraint broken check (false) not valid');
    try {
      await rig.change(s);
      await rig.q(s.tenant, sql`update platform.work_item set state = 'dead' where kind = 'webhook.fan_out'`);
    } finally {
      await root.query('alter table platform.webhook_delivery drop constraint broken');
    }
    const hourly = () =>
      t.db.withTenant(s.tenant.tenantId, (tx) => ensureWebhookSenders(tx, rig.registry, clock, uuidv7()));
    await hourly();
    await hourly();
    await rig.drain('b');
    expect(await rig.deliveries(s.tenant, e.id)).toHaveLength(1);
    const items = await rig.q(
      s.tenant,
      sql`select state from platform.work_item where kind = 'webhook.fan_out'`,
    );
    expect(items).toHaveLength(2);
  });

  it('does not stop the numbering of the feed; it is told, and the deliveries are made when the fault is gone', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    await root.query('alter table platform.webhook_delivery add constraint broken check (false) not valid');
    try {
      await rig.change(s, 3); // answers only when every entry has its number
      expect(await rig.deliveries(s.tenant, e.id)).toEqual([]);
      const told = rig.logs.filter((l) => l.includes('webhook.fan_out_failed'));
      expect(told).toHaveLength(1);
      expect(told[0]).toContain('23514');
    } finally {
      await root.query('alter table platform.webhook_delivery drop constraint broken');
    }
    await rig.change(s); // a later range does not wait for the broken one
    clock.advance(HOUR);
    const later = await rig.endpoint(s, two); // made after those entries
    await rig.drain('b');
    const made = await rig.deliveries(s.tenant, e.id);
    expect(made).toHaveLength(4);
    expect(await rig.deliveries(s.tenant, later.id)).toEqual([]);
    await rig.drain('c');
    expect(one.hits).toHaveLength(4);
  });
});

describe('asked again just before the request', () => {
  /** `change` happens while the keys are read: after the turn was given and the entry was checked */
  async function during(change: (s: Awaited<ReturnType<typeof rig.side>>, id: string) => Promise<unknown>) {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    const reveal = rig.secrets.reveal.bind(rig.secrets);
    vi.spyOn(rig.secrets, 'reveal').mockImplementationOnce(async (ref) => {
      await change(s, e.id);
      return reveal(ref);
    });
    await rig.change(s);
    await rig.drain('c');
    expect(one.hits).toHaveLength(0);
    return { s, e, rows: await rig.deliveries(s.tenant, e.id) };
  }
  const set = (what: string) => (s: { tenant: Tenant }, id: string) =>
    root.query(`update platform.webhook_endpoint set ${what} where tenant_id = $1 and id = $2`, [
      s.tenant.tenantId,
      id,
    ]);

  it('the clinic went into maintenance: nothing is sent or counted, and it goes afterwards', async () => {
    const { s, e, rows } = await during((x) => setTenant(x.tenant, MAINTENANCE));
    expect(rows).toMatchObject([{ state: 'waiting', attempts: 0 }]);
    await setTenant(s.tenant, NORMAL);
    await rig.drain('c');
    expect((await rig.deliveries(s.tenant, e.id)).map((d) => d.state)).toEqual(['delivered']);
  });
  it('another address: the new one gets it', async () => {
    const { rows } = await during(set(`url = '${two.url}'`));
    expect(two.hits).toHaveLength(1);
    expect(rows).toMatchObject([{ state: 'delivered', attempts: 1 }]);
  });
  it('deleted: nothing is sent any more', async () => {
    const { rows } = await during(set('url = null, host = null, deleted_at = now()'));
    expect(rows).toMatchObject([{ state: 'dropped', error: 'endpoint_deleted' }]);
  });
  it('turned off: nothing is sent any more', async () => {
    const { rows } = await during(set(`state = 'disabled'`));
    expect(rows).toMatchObject([{ state: 'dead', error: 'endpoint_disabled' }]);
  });
});

it('an offboarding clinic: what waits stays, and nothing is tried', async () => {
  const s = await rig.side();
  const e = await rig.endpoint(s, one);
  await rig.change(s, 2);
  await setTenant(s.tenant, `state = 'offboarding'`);
  await pass(4 * HOUR, HOUR);
  expect(one.hits).toHaveLength(0);
  expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([
    { state: 'waiting', attempts: 0 },
    { state: 'waiting', attempts: 0 },
  ]);
});

it('entries purged during a long hold: their deliveries end together, and the administrators are told once', async () => {
  const s = await rig.side();
  const e = await rig.endpoint(s, one);
  await rig.change(s, 12);
  await setTenant(s.tenant, MAINTENANCE);
  clock.advance(31 * 24 * HOUR);
  await root.query('delete from platform.change_entry where tenant_id = $1', [s.tenant.tenantId]);
  await setTenant(s.tenant, NORMAL);
  await rig.drain('c');
  const rows = await rig.deliveries(s.tenant, e.id);
  expect(rows.map((d) => `${d.state} ${d.error}`)).toEqual(Array(12).fill('dropped entry_gone'));
  expect(one.hits).toHaveLength(0);
  expect(await notices(s.tenant)).toEqual(['webhook_undelivered']);
});

it('one burst is taken in the order of the feed', async () => {
  const s = await rig.side();
  const e = await rig.endpoint(s, one);
  await rig.change(s, 30);
  const ids = (await rig.deliveries(s.tenant, e.id)).map((d) => d.id); // read in the order of the feed
  expect(ids).toHaveLength(30);
  expect(ids).toEqual([...ids].sort());
});
