// M12-13: what a webhook receiver gets, and what it never gets (PADR-043, 050, 099). Real PostgreSQL, the real work pools, real
// HTTP to receivers on this machine. Failures, holds and crashes: test/webhook-delivery-failures.test.ts. The 15 s cut:
// test/webhook-slow-receiver.test.ts.
import { WebhookAsymmetric } from 'standardwebhooks';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import type { SecretRef } from '../src/platform/secrets/index.ts';
import { WEBHOOK_DELIVER_KIND } from '../src/platform/webhooks/index.ts';
import { enqueue } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { disableDirectly, registerClient } from './support/service-client.ts';
import { Receiver, webhookRig } from './support/webhook-rig.ts';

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
    r.mostOpen = 0;
    r.answer = () => ({ status: 204 });
  }
  rig.logs.length = 0;
});

const verifies = (endpointId: string, publicKey: string, hit = one.hits[0]) => {
  vi.useFakeTimers({ toFake: ['Date'], now: clock.now() }); // the library compares with the time of the receiver
  try {
    new WebhookAsymmetric(endpointId, [publicKey]).verify(hit?.body ?? '', hit?.headers ?? {});
    return true;
  } catch {
    return false;
  } finally {
    vi.useRealTimers();
  }
};

describe('what is sent', () => {
  it('the entry of the feed and nothing else, signed, once; the logs hold no address, body or key', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    await rig.change(s);
    await rig.drain('c');
    expect(one.hits).toHaveLength(1);
    const body = JSON.parse(one.hits[0]?.body ?? '');
    expect(body).toEqual({
      type: 'contact.updated',
      timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
      data: {
        resource_type: 'contact',
        id: s.contactId,
        change_type: 'updated',
        version: '2',
        occurred_at: body.timestamp,
        origin: 'user',
      },
    });
    expect(verifies(e.id, e.publicKey)).toBe(true);
    const [d] = await rig.deliveries(s.tenant, e.id);
    expect(d).toMatchObject({ state: 'delivered', attempts: 1, status: 204, error: null });
    expect(one.hits[0]?.headers['webhook-id']).toBe(`msg_${d?.id}`);
    expect(rig.logs.join()).not.toMatch(/pathtoken|querytoken|whsk_|sec_webhook|receiver words/);
  });

  it('only what the endpoint subscribed to; nothing for a restore, a migration or an import', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    for (const origin of ['restore', 'migration', 'import'] as const) await rig.change(s, 1, { origin });
    await rig.change(s, 1, { op: 'removed_from_scope' });
    await rig.change(s, 1, { entityType: 'task' });
    expect(await rig.deliveries(s.tenant, e.id)).toEqual([]);
    // unsubscribed between the change and the sending
    await rig.change(s);
    await rig.q(s.tenant, sql`delete from platform.webhook_subscription where endpoint_id = ${e.id}`);
    await rig.drain('c');
    expect(one.hits).toHaveLength(0);
    expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([
      { state: 'dropped', error: 'not_subscribed' },
    ]);
  });

  it('a burst: 10 at once, then 5 a second, and never more than 2 open requests', async () => {
    const s = await rig.side();
    await rig.endpoint(s, one);
    one.answer = () => ({ status: 200, afterMs: 100 });
    await rig.change(s, 25);
    await rig.drain('c');
    expect(one.hits).toHaveLength(10);
    clock.advance(1_000);
    await rig.drain('c');
    expect(one.hits).toHaveLength(15);
    clock.advance(60_000);
    await rig.drain('c');
    expect(one.hits).toHaveLength(25);
    expect(new Set(one.hits.map((h) => h.headers['webhook-id'])).size).toBe(25);
    expect(one.mostOpen).toBe(2);
  });
});

describe('signatures', () => {
  it('during a rotation with the old and the new key; after the overlap with the new one only', async () => {
    const s = await rig.side();
    const until = new Date(clock.now().getTime() + 24 * 3_600_000);
    const e = await rig.endpoint(s, one);
    const old = await rig.addKey(s.tenant, e.id, until);
    await rig.change(s);
    await rig.drain('c');
    expect(one.hits[0]?.headers['webhook-signature']?.split(' ')).toHaveLength(2);
    expect([verifies(e.id, e.publicKey), verifies(e.id, old.publicKey)]).toEqual([true, true]);
    // `retire_at` is the end, also when the sweep has not removed the key yet
    await rig.q(
      s.tenant,
      sql`update platform.webhook_key set retire_at = ${clock.now()} where secret_ref = ${old.ref}`,
    );
    await rig.change(s);
    await rig.drain('c');
    expect([verifies(e.id, e.publicKey, one.hits[1]), verifies(e.id, old.publicKey, one.hits[1])]).toEqual([
      true,
      false,
    ]);
  });

  it('a missing key does not stop the other one; with no usable key nothing goes out, nothing is counted and an admin is told', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    const old = await rig.addKey(s.tenant, e.id, new Date(clock.now().getTime() + 3_600_000));
    await rig.secrets.rotate(old.ref as SecretRef, 'whsk_damaged');
    await rig.change(s);
    await rig.drain('c');
    expect(one.hits).toHaveLength(1);
    expect(verifies(e.id, e.publicKey)).toBe(true);
    expect(rig.logs.join()).toContain('webhook.key_unusable');

    await rig.secrets.remove(e.ref as SecretRef);
    clock.advance(1_000); // the second delivery is the later one
    await rig.change(s);
    await rig.drain('c');
    expect(one.hits).toHaveLength(1);
    expect((await rig.deliveries(s.tenant, e.id))[1]).toMatchObject({ state: 'waiting', attempts: 0 });
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 0 });
    await rig.drain('a');
    const tasks = await rig.q<{ title: string }>(s.tenant, sql`select title from task.task`);
    expect(tasks).toEqual([{ title: 'webhook_key_lost' }]);
    // a new key: the delivery goes after the pause
    await rig.q(
      s.tenant,
      sql`update platform.webhook_key set retire_at = ${clock.now()} where secret_ref = ${e.ref}`,
    );
    const fresh = await rig.addKey(s.tenant, e.id);
    clock.advance(5 * 60_000);
    await rig.drain('c');
    expect(verifies(e.id, fresh.publicKey, one.hits[1])).toBe(true);
  });
});

describe('the rights of the client at the moment of sending', () => {
  const lastError = async (s: Awaited<ReturnType<typeof rig.side>>, id: string) =>
    (await rig.deliveries(s.tenant, id)).at(-1);

  it('a role taken away after the entry was written: not sent; without changes.view: nothing', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    const without = (permission: string) =>
      rig.q(s.tenant, sql`delete from iam.role_permission where permission = ${permission}`);
    await rig.change(s);
    await without('contacts.view');
    await rig.drain('c');
    expect(await lastError(s, e.id)).toMatchObject({ state: 'dropped', error: 'not_visible' });
    await grantPermissions(t.db, s.tenant.tenantId, { kind: 'service_client', id: s.client.id }, [
      'contacts.view',
    ]);
    clock.advance(1_000);
    await rig.change(s);
    await without('changes.view');
    await rig.drain('c');
    expect(await lastError(s, e.id)).toMatchObject({ state: 'dropped', error: 'not_permitted' });
    expect(one.hits).toHaveLength(0);
  });

  it('two clients of one clinic each get what they may see; a client without the survivor gets no id of it', async () => {
    const s = await rig.side();
    const [here] = s.tenant.locationIds as [string];
    const [there] = await rig.q<{ id: string }>(
      s.tenant,
      sql`insert into platform.location (name, country_code, time_zone, phone_country)
          values ('Second', 'AE', 'Asia/Dubai', 'AE') returning id`,
    );
    const limited = await registerClient(t.db, s.tenant, { permissions: ['changes.view'] });
    await grantPermissions(
      t.db,
      s.tenant.tenantId,
      { kind: 'service_client', id: limited.id },
      ['contacts.view'],
      here,
    );
    await rig.endpoint(s, one);
    await rig.endpoint({ tenant: s.tenant, client: limited }, two);
    const mine = await rig.contact(s.tenant, here);
    const other = await rig.contact(s.tenant, there?.id);
    await rig.change({ tenant: s.tenant, contactId: s.contactId }, 1, { op: 'merged', mergedInto: other });
    await rig.drain('c');
    const got = (r: Receiver) => r.hits.map((h) => [h.data.id, h.data.merged_into]).sort();
    expect(got(one)).toEqual(
      [
        [mine, undefined],
        [other, undefined],
        [s.contactId, other],
      ].sort(),
    );
    expect(got(two)).toEqual(
      [
        [mine, undefined],
        [s.contactId, null],
      ].sort(),
    );
  });

  it('a disabled client: nothing is sent, waiting deliveries are dropped and no new one is made', async () => {
    const s = await rig.side();
    const e = await rig.endpoint(s, one);
    await rig.change(s);
    await disableDirectly(t.db, s.tenant, s.client.id, clock.now());
    await rig.change(s);
    await rig.drain('c');
    expect(one.hits).toHaveLength(0);
    expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([
      { state: 'dropped', error: 'client_disabled' },
    ]);
  });
});

describe('two clinics', () => {
  it("a change goes only to its own clinic's endpoints; a work item that names another clinic's endpoint sends nothing", async () => {
    const [a, b] = [await rig.side(), await rig.side()];
    const mine = await rig.endpoint(a, one);
    const theirs = await rig.endpoint(b, two);
    await rig.change(a);
    expect(await rig.deliveries(b.tenant, theirs.id)).toEqual([]);
    await t.db.withTenant(b.tenant.tenantId, (tx) =>
      enqueue(tx, rig.registry, clock, {
        kind: WEBHOOK_DELIVER_KIND,
        correlationId: uuidv7(),
        refType: 'webhook_endpoint',
        refId: mine.id,
        orderingKey: `webhook:${mine.id}:0`,
        notBefore: new Date(clock.now().getTime() - 1_000),
      }),
    );
    await rig.pool('c', { concurrency: 1 }).runOnce(); // the other clinic's item is the oldest
    expect(one.hits).toHaveLength(0);
    expect(await rig.deliveries(a.tenant, mine.id)).toMatchObject([{ state: 'waiting', attempts: 0 }]);
    await rig.drain('c');
    expect([one.hits.length, two.hits.length]).toEqual([1, 0]);
  });
});
