// M12-14: the history of a webhook endpoint, replay, the test ping and enable again (PADR-050), over the routes, with the real work
// pools and real HTTP to receivers on this machine. The clock of `paused` and the purge: test/webhook-clock-purge.test.ts.
import { WebhookAsymmetric } from 'standardwebhooks';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { feedRules } from '../src/app/feed-rules.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { createWebhookEgress } from '../src/platform/egress/index.ts';
import { WEBHOOK_ASKED_PER_MINUTE } from '../src/platform/http/rate-limit.ts';
import { ensureWebhookSenders } from '../src/platform/webhooks/index.ts';
import { type ApiHarness, startApi, withSession } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import {
  adminCookie,
  type Client,
  disableDirectly,
  type Json,
  NEVER,
  registerClient,
  type Tenant,
  whole,
} from './support/service-client.ts';
import { Receiver, webhookRig } from './support/webhook-rig.ts';

const MANAGE = 'webhooks.manage';
const MINUTE = 60_000;
const DAY = 86_400_000;
const BIG = { partnerPerMinute: 1_000_000, uiPerMinute: 1_000_000, preAuthPerMinute: 1_000_000 };
const clock = new TestClock('2032-03-01T08:00:00Z');
const [one, two] = [new Receiver(), new Receiver()];
const logs: string[] = [];
const PUBLIC = {
  resolver: () => ({
    resolve4: async () => ['93.184.215.14'],
    resolve6: async () => [],
    cancel: () => {},
  }),
};
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let rig: ReturnType<typeof webhookRig>;
let api: ApiHarness;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  root = await t.raw('postgres');
  await Promise.all([one.start(), two.start()]);
  rig = webhookRig(t, clock, [one, two], { 'inside.example.com': ['10.0.0.5'] });
  api = await startApi(t.db, clock, {
    registry: rig.registry,
    feedRules,
    permissions: buildPermissionCatalogue(),
    rateLimit: BIG,
    webhookEndpoints: { egress: createWebhookEgress({ clock, testSeams: PUBLIC }), secrets: rig.secrets },
    logSink: (l) => logs.push(l),
  });
}, 60_000);
afterAll(async () => {
  one.stop();
  two.stop();
  await api?.stop();
  await t?.dispose();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await root.query('delete from platform.webhook_delivery'); // what an earlier test left would be sent in this one
  clock.advance(2 * MINUTE); // full rate buckets
  for (const r of [one, two]) {
    r.hits.length = 0;
    r.answer = () => ({ status: 204 });
  }
});

interface Side {
  tenant: Tenant;
  client: Client;
  contactId: string;
  cookie: string;
}
async function side(): Promise<Side> {
  const s = await rig.side(['changes.view', 'contacts.view', MANAGE]);
  return { ...s, cookie: await adminCookie(t.db, s.tenant, clock, [MANAGE]) };
}
type Send = { key?: string; etag?: string; body?: object };
const headersOf = (o: Send) => ({
  'idempotency-key': o.key ?? crypto.randomUUID(),
  ...(o.etag ? { 'if-match': `"${o.etag}"` } : {}),
  ...(o.body ? { 'content-type': 'application/json' } : {}),
});
const staff = (cookie: string, method: string, path: string, o: Send = {}) =>
  fetch(`${api.base}/v1/webhook-endpoints/${path}`, {
    method,
    ...withSession(cookie, headersOf(o)),
    ...(o.body ? { body: JSON.stringify(o.body) } : {}),
  });
async function partner(tenant: Tenant, client: Client, method: string, path: string, o: Send = {}) {
  const token = await api.token({ tenantId: tenant.tenantId, clientId: client.clientId });
  return fetch(`${api.base}/v1/webhook-endpoints/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headersOf(o) },
    ...(o.body ? { body: JSON.stringify(o.body) } : {}),
  });
}
async function json(res: Promise<Response>, status = 200): Promise<Json> {
  const r = await res;
  const body = (await r.json()) as Json;
  expect(r.status, JSON.stringify(body)).toBe(status);
  return body;
}
const refusal = async (res: Promise<Response>) => (await json(res, 400)).errors[0].code as string;
const etagOf = async (s: Side, id: string) => (await json(staff(s.cookie, 'GET', id))).etag as string;
const setEndpoint = (s: Side, id: string, set: string) =>
  root.query(`update platform.webhook_endpoint set ${set} where tenant_id = $1 and id = $2`, [
    s.tenant.tenantId,
    id,
  ]);
/** `n` deliveries that ended dead, without any request */
async function dead(s: Side, id: string, n = 1): Promise<string[]> {
  await rig.change(s, n);
  await root.query(
    `update platform.webhook_delivery set state = 'dead', attempts = 10, finished_at = $2, last_error = 'http_error'
      where endpoint_id = $1 and state = 'waiting'`,
    [id, clock.now()],
  );
  return (await rig.deliveries(s.tenant, id)).filter((d) => d.state === 'dead').map((d) => d.id);
}
const audits = async (s: Side) =>
  (
    await root.query(
      `select action, data from platform.audit_log where tenant_id = $1 and action like 'webhook_endpoint.%' order by id`,
      [s.tenant.tenantId],
    )
  ).rows as { action: string; data: Json }[];

/** Every route of this task, on one endpoint and one dead delivery of it. */
const ROUTES = (id: string, delivery: string): [string, string, number][] => [
  ['GET', `${id}/health`, 200],
  ['GET', `${id}/deliveries`, 200],
  ['GET', `${id}/deliveries/${delivery}`, 200],
  ['POST', `${id}/deliveries/${delivery}/replay`, 202],
  ['POST', `${id}/ping`, 202],
  ['POST', `${id}/enable`, 200],
];

describe('who may, on every route', () => {
  it('works with webhooks.manage for staff and for the own client; without it 403', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    const [d = ''] = await dead(s, e.id);
    const etag = await etagOf(s, e.id);
    const weak = await registerClient(t.db, s.tenant, { permissions: ['changes.view', 'contacts.view'] });
    for (const [method, path, status] of ROUTES(e.id, d)) {
      expect((await staff(s.cookie, method, path, { etag })).status, path).toBe(status);
      const own = await partner(s.tenant, s.client, method, path, { etag });
      expect(own.status, path).toBe(status);
      expect(own.headers.get('cache-control')).toBe('no-store');
      expect((await partner(s.tenant, weak, method, path, { etag })).status, path).toBe(403);
    }
  });

  it("another tenant's endpoint, another client's and another endpoint's delivery answer exactly like unknown ones", async () => {
    const [a, b] = [await side(), await side()];
    const e = await rig.endpoint(b, one);
    const [d = ''] = await dead(b, e.id);
    const etag = await etagOf(b, e.id);
    const other = await registerClient(t.db, b.tenant, { permissions: [MANAGE] });
    const unknown = ROUTES(NEVER, d);
    for (const [i, [method, path]] of ROUTES(e.id, d).entries()) {
      const never = unknown[i]?.[1] as string;
      const theirs = await whole(await staff(a.cookie, method, path, { etag }));
      expect(theirs.status, path).toBe(404);
      expect(theirs).toEqual(await whole(await staff(a.cookie, method, never, { etag })));
      expect((await partner(a.tenant, a.client, method, path, { etag })).status, path).toBe(404);
      expect((await partner(b.tenant, other, method, path, { etag })).status, path).toBe(404);
    }
    // a delivery reached through another endpoint, of the own tenant and of another one
    const second = await rig.endpoint(b, two);
    const mine = await rig.endpoint(a, two);
    for (const [s, id] of [
      [b, second.id],
      [a, mine.id],
    ] as const) {
      expect((await staff(s.cookie, 'GET', `${id}/deliveries/${d}`)).status).toBe(404);
      expect((await staff(s.cookie, 'POST', `${id}/deliveries/${d}/replay`)).status).toBe(404);
    }
    expect(await rig.deliveries(b.tenant, e.id)).toMatchObject([{ id: d, state: 'dead' }]);
    expect((await audits(b)).filter((x) => /replayed|pinged|enabled/.test(x.action))).toEqual([]);
  });
});

describe('history', () => {
  it('shows the last attempt of each delivery, newest first and in pages, and nothing of the record, the body or the address', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    one.answer = (_h, n) => ({ status: n === 1 ? 500 : 200 });
    await rig.change(s);
    await rig.drain('c');
    clock.advance(6_000);
    await rig.drain('c');
    await rig.change(s, 2);
    const all = await json(staff(s.cookie, 'GET', `${e.id}/deliveries`));
    expect(all.next_cursor).toBeNull();
    expect(all.data).toHaveLength(3);
    const first = all.data[2];
    expect(first).toMatchObject({
      webhook_id: one.hits[0]?.headers['webhook-id'],
      kind: 'change',
      type: 'contact.updated',
      state: 'delivered',
      attempts: 2,
      replays: 0,
      last_status: 200,
      last_error: null,
      next_attempt_at: null,
    });
    expect(first.last_duration_ms).toBeGreaterThanOrEqual(0);
    // nobody has asked yet whether the client may know of these
    expect(all.data[0]).toMatchObject({ state: 'waiting', type: null, attempts: 0 });

    const page = await json(staff(s.cookie, 'GET', `${e.id}/deliveries?limit=2`));
    const rest = await json(staff(s.cookie, 'GET', `${e.id}/deliveries?limit=2&cursor=${page.next_cursor}`));
    expect([...page.data, ...rest.data]).toEqual(all.data);
    expect(rest.next_cursor).toBeNull();
    const done = await json(staff(s.cookie, 'GET', `${e.id}/deliveries?state=delivered`));
    expect(done.data).toEqual([first]);
    expect((await staff(s.cookie, 'GET', `${e.id}/deliveries?cursor=x`)).status).toBe(400);

    const health = await json(staff(s.cookie, 'GET', `${e.id}/health`));
    expect(health).toMatchObject({
      state: 'healthy',
      waiting: 2,
      response_time_sample: 1,
      failing_since: null,
    });
    const shown = JSON.stringify([all, health]);
    for (const secret of [s.contactId, 'pathtoken', 'querytoken', '127.0.0.1', 'receiver words'])
      expect(shown).not.toContain(secret);
  });

  it('the response time is the 95th percentile of the newest 200 answers of the last 7 days: no ping, nothing without an answer', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    await dead(s, e.id, 210);
    await root.query(
      `update platform.webhook_delivery d
          set last_status = 200, last_attempt_at = $2, last_duration_ms = case when o.n <= 200 then o.n * 10 else 99999 end
         from (select id, row_number() over (order by id desc) as n from platform.webhook_delivery where endpoint_id = $1) o
        where d.id = o.id`,
      [e.id, clock.now()],
    );
    await root.query(
      `insert into platform.webhook_delivery
         (tenant_id, id, endpoint_id, kind, state, next_attempt_at, created_at, finished_at, last_attempt_at, last_status, last_duration_ms)
       select $1, gen_random_uuid(), $2, 'ping', 'delivered', $3, $3, $3, $3, 200, 50000 from generate_series(1, 20)`,
      [s.tenant.tenantId, e.id, clock.now()],
    );
    const health = async () => json(staff(s.cookie, 'GET', `${e.id}/health`));
    expect(await health()).toMatchObject({ response_time_p95_ms: 1_900, response_time_sample: 200 });
    const all = (set: string) =>
      root.query(`update platform.webhook_delivery set ${set} where endpoint_id = $1`, [e.id]);
    const none = { response_time_p95_ms: null, response_time_sample: 0 };
    await all(`last_attempt_at = last_attempt_at - interval '8 days'`);
    expect(await health()).toMatchObject(none);
    await all(`last_attempt_at = last_attempt_at + interval '8 days', last_status = null`);
    expect(await health()).toMatchObject(none);
  });
});

describe('replay', () => {
  it('sends the same webhook-id, once per request and once when it is asked twice', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    one.answer = () => ({ status: 410 });
    await rig.change(s);
    await rig.drain('c');
    const id = one.hits[0]?.headers['webhook-id'] as string;
    const [d] = await rig.deliveries(s.tenant, e.id);
    const path = `${e.id}/deliveries/${d?.id}/replay`;
    expect(await refusal(staff(s.cookie, 'POST', path))).toBe('endpoint_disabled');
    await json(staff(s.cookie, 'POST', `${e.id}/enable`, { etag: await etagOf(s, e.id) }));
    one.answer = () => ({ status: 200 });

    const first = await json(staff(s.cookie, 'POST', path, { key: 'once' }), 202);
    expect(first).toMatchObject({ state: 'waiting', attempts: 0, replays: 1, webhook_id: id });
    const again = await staff(s.cookie, 'POST', path, { key: 'once' });
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(await again.json()).toEqual(first);
    const both = await Promise.all([1, 2].map(() => json(staff(s.cookie, 'POST', path), 202)));
    expect(both.map((x) => x.replays)).toEqual([1, 1]);
    await rig.drain('c');
    expect(one.hits.map((h) => h.headers['webhook-id'])).toEqual([id, id]);
    expect(one.hits[1]?.body).toBe(one.hits[0]?.body);
    expect(await json(staff(s.cookie, 'GET', `${e.id}/deliveries/${d?.id}`))).toMatchObject({
      state: 'delivered',
      attempts: 1,
      replays: 1,
    });
    expect(await json(staff(s.cookie, 'POST', path, { key: 'once' }), 202)).toEqual(first); // the stored answer
    expect(await refusal(staff(s.cookie, 'POST', path))).toBe('not_replayable'); // it arrived
    await rig.drain('c');
    expect(one.hits).toHaveLength(2);
    expect((await audits(s)).map((a) => a.action)).toEqual([
      'webhook_endpoint.disabled',
      'webhook_endpoint.enabled',
      'webhook_endpoint.delivery_replayed',
    ]);
  });

  it('two at the same moment for a dead one: one replay, and unknown ids take nothing from the limit', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    const [d] = await dead(s, e.id);
    const limit = WEBHOOK_ASKED_PER_MINUTE.replay.endpoint;
    for (let i = 0; i <= limit; i++)
      expect((await staff(s.cookie, 'POST', `${e.id}/deliveries/${NEVER}/replay`)).status).toBe(404);
    const both = await Promise.all(
      [1, 2].map(() => json(staff(s.cookie, 'POST', `${e.id}/deliveries/${d}/replay`), 202)),
    );
    expect(both.map((x) => x.replays)).toEqual([1, 1]);
    expect((await audits(s)).map((a) => a.action)).toEqual(['webhook_endpoint.delivery_replayed']);
    await rig.drain('c');
    expect(one.hits).toHaveLength(1);
  });

  it('a delivery past 30 days is refused, purged or not; so is one of a disabled client', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    const [a, b] = await dead(s, e.id, 2);
    clock.advance(30 * DAY - MINUTE);
    const cookie = await adminCookie(t.db, s.tenant, clock, [MANAGE]);
    const replay = (d?: string) => staff(cookie, 'POST', `${e.id}/deliveries/${d}/replay`);
    await json(replay(a), 202);
    clock.advance(2 * MINUTE);
    expect(await refusal(replay(b))).toBe('delivery_too_old');
    await root.query('delete from platform.change_entry where tenant_id = $1', [s.tenant.tenantId]);
    expect(await refusal(replay(b))).toBe('delivery_too_old');
    await disableDirectly(t.db, s.tenant, s.client.id, clock.now());
    expect(await refusal(replay(b))).toBe('client_disabled');
    expect(await refusal(staff(cookie, 'POST', `${e.id}/ping`))).toBe('client_disabled');
  });

  it('the rights of the client are asked again: what it may not see now is not sent', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    const [d] = await dead(s, e.id);
    await root.query('delete from platform.webhook_subscription where endpoint_id = $1', [e.id]);
    await json(staff(s.cookie, 'POST', `${e.id}/deliveries/${d}/replay`), 202);
    await rig.drain('c');
    expect(one.hits).toHaveLength(0);
    expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([
      { state: 'dropped', error: 'not_subscribed' },
    ]);
  });

  it('a client is not shown a delivery dropped because it may not read the record; staff see it', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    await rig.change(s, 1, { entityId: crypto.randomUUID() }); // a type it may view, a record it cannot read
    clock.advance(1_000); // two fan-outs of one moment have no order between them
    await rig.change(s);
    await rig.drain('c');
    expect(one.hits).toHaveLength(1);
    const staffSees = (await json(staff(s.cookie, 'GET', `${e.id}/deliveries`))).data as Json[];
    expect(staffSees.map((d) => d.last_error)).toEqual([null, 'not_visible']);
    const path = `${e.id}/deliveries`;
    const own = (await json(partner(s.tenant, s.client, 'GET', path))).data as Json[];
    expect(own.map((d) => d.id)).toEqual([staffSees[0]?.id]);
    const dropped = await json(partner(s.tenant, s.client, 'GET', `${path}?state=dropped`));
    expect(dropped).toEqual({ data: [], next_cursor: null });
    await json(staff(s.cookie, 'GET', `${path}/${staffSees[1]?.id}`));
    await json(partner(s.tenant, s.client, 'GET', `${path}/${staffSees[1]?.id}`), 404);
  });

  it('many replays take no more of the queue than one delivery, stay within the rate, and others go on', async () => {
    const [s, other] = [await side(), await side()];
    const e = await rig.endpoint(s, one);
    await rig.endpoint(other, two);
    const ids = await dead(s, e.id, WEBHOOK_ASKED_PER_MINUTE.replay.endpoint + 1);
    const statuses: number[] = [];
    for (const d of ids)
      statuses.push((await staff(s.cookie, 'POST', `${e.id}/deliveries/${d}/replay`)).status);
    expect(statuses.filter((x) => x === 202)).toHaveLength(WEBHOOK_ASKED_PER_MINUTE.replay.endpoint);
    expect(statuses.at(-1)).toBe(429);
    const items = await rig.q(
      s.tenant,
      sql`select id from platform.work_item where kind = 'webhook.deliver' and state = 'ready' and ref_id = ${e.id}`,
    );
    expect(items).toHaveLength(2);
    await rig.change(other);
    await rig.pool('c').runOnce();
    expect(two.hits).toHaveLength(1);
    await rig.drain('c');
    expect(one.hits.length).toBeLessThanOrEqual(10); // the burst; the clock stands still
  });
});

describe('ping', () => {
  it('is signed and sent like a real one, holds no data, is tried once and leaves the health alone', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    const { id, webhook_id } = await json(staff(s.cookie, 'POST', `${e.id}/ping`), 202);
    expect((await json(staff(s.cookie, 'POST', `${e.id}/ping`), 202)).id).toBe(id); // one at a time
    await rig.drain('c');
    expect(one.hits).toHaveLength(1);
    const hit = one.hits[0] as (typeof one.hits)[number];
    expect(JSON.parse(hit.body)).toEqual({
      type: 'webhook.ping',
      timestamp: expect.any(String),
      data: {},
    });
    expect(hit.headers['webhook-id']).toBe(webhook_id);
    vi.useFakeTimers({ now: clock.now(), toFake: ['Date'] }); // the library compares with the receiver's time
    try {
      new WebhookAsymmetric(e.id, [e.publicKey]).verify(hit.body, hit.headers); // throws when it is not ours
    } finally {
      vi.useRealTimers();
    }
    expect(await json(staff(s.cookie, 'GET', `${e.id}/deliveries/${id}`))).toMatchObject({
      kind: 'ping',
      type: 'webhook.ping',
      state: 'delivered',
      last_status: 204,
    });

    one.answer = () => ({ status: 410 });
    const second = await json(staff(s.cookie, 'POST', `${e.id}/ping`), 202);
    await rig.drain('c');
    clock.advance(10 * MINUTE);
    await rig.drain('c');
    expect(one.hits).toHaveLength(2);
    expect(await json(staff(s.cookie, 'GET', `${e.id}/deliveries/${second.id}`))).toMatchObject({
      state: 'dead',
      last_status: 410,
      last_error: 'gone',
    });
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 0 });
    expect(await refusal(staff(s.cookie, 'POST', `${e.id}/deliveries/${second.id}/replay`))).toBe(
      'not_replayable',
    );
    await rig.drain('d');
    expect(await rig.q(s.tenant, sql`select title from task.task`)).toEqual([]);
  });

  it('cannot reach a private address, and is limited per endpoint and per tenant', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    // the name led to a public address when it was saved, and leads inside now
    await setEndpoint(s, e.id, `url = 'https://inside.example.com/in', host = 'inside.example.com'`);
    const { id } = await json(staff(s.cookie, 'POST', `${e.id}/ping`), 202);
    await rig.drain('c');
    const d = await json(staff(s.cookie, 'GET', `${e.id}/deliveries/${id}`));
    expect(d).toMatchObject({ state: 'dead', last_status: null });
    expect(d.last_error).toBe('address_refused');

    const { ping } = WEBHOOK_ASKED_PER_MINUTE;
    const asked = async (endpointId: string) => (await staff(s.cookie, 'POST', `${endpointId}/ping`)).status;
    for (let i = 1; i < ping.endpoint; i++) expect(await asked(e.id)).toBe(202);
    const limited = await staff(s.cookie, 'POST', `${e.id}/ping`);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    let taken = ping.endpoint;
    for (let n = 0; n < 4; n++) {
      const more = await rig.endpoint(s, two);
      for (let i = 0; i < ping.endpoint; i++) if ((await asked(more.id)) === 202) taken++;
    }
    expect(taken).toBe(ping.tenant);
    const other = await side();
    const theirs = await rig.endpoint(other, two);
    expect((await staff(other.cookie, 'POST', `${theirs.id}/ping`)).status).toBe(202);
  });

  it('a Retry-After in the answer to a ping is followed', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    one.answer = () => ({ status: 503, headers: { 'retry-after': '600' } });
    await json(staff(s.cookie, 'POST', `${e.id}/ping`), 202);
    await rig.drain('c');
    await rig.change(s);
    clock.advance(9 * MINUTE);
    await rig.drain('c');
    expect(one.hits).toHaveLength(1);
    clock.advance(2 * MINUTE);
    await rig.drain('c');
    expect(one.hits).toHaveLength(2);
  });
});

describe('enable again', () => {
  it.each(['paused', 'disabled'])('%s: healthy with a clean count, and new changes arrive', async (state) => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    await setEndpoint(
      s,
      e.id,
      `state = '${state}', consecutive_failures = 40, failing_since = '2032-01-01', slow_until = '2032-12-01'`,
    );
    await rig.change(s);
    expect(await rig.deliveries(s.tenant, e.id)).toEqual([]);
    expect(await refusal(staff(s.cookie, 'POST', `${e.id}/ping`))).toBe(`endpoint_${state}`);
    expect((await staff(s.cookie, 'POST', `${e.id}/enable`)).status).toBe(428);
    const etag = await etagOf(s, e.id);
    const on = await json(staff(s.cookie, 'POST', `${e.id}/enable`, { etag }));
    expect(on.state).toBe('healthy');
    expect((await staff(s.cookie, 'POST', `${e.id}/enable`, { etag })).status).toBe(412);
    expect(await json(staff(s.cookie, 'POST', `${e.id}/enable`, { etag: on.etag }))).toEqual(on); // no change
    expect(await json(staff(s.cookie, 'GET', `${e.id}/health`))).toMatchObject({
      consecutive_failures: 0,
      failing_since: null,
      waits_until: null,
    });
    one.answer = () => ({ status: 500 });
    await rig.change(s);
    await rig.drain('c');
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 1 });
    expect((await audits(s)).filter((a) => a.action === 'webhook_endpoint.enabled')).toEqual([
      { action: 'webhook_endpoint.enabled', data: { was: state } },
    ]);
  });
});

describe('what still waits', () => {
  /** one change that failed four times, its next attempt hours away, and no sender behind it */
  async function waiting(s: Side, id: string, set: string) {
    await rig.change(s);
    await rig.drain('c');
    one.hits.length = 0;
    await root.query(
      `update platform.webhook_delivery set state = 'waiting', finished_at = null, attempts = 9, next_attempt_at = $2 where endpoint_id = $1`,
      [id, new Date(clock.now().getTime() + DAY)],
    );
    await root.query(`delete from platform.work_item where kind = 'webhook.deliver' and ref_id = $1`, [id]);
    await setEndpoint(s, id, set);
  }

  it('goes when the endpoint is enabled, by the enable itself, and has all its attempts', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    await waiting(s, e.id, `state = 'paused', consecutive_failures = 40, failing_since = '2032-01-01'`);
    one.answer = () => ({ status: 500 });
    await json(staff(s.cookie, 'POST', `${e.id}/enable`, { etag: await etagOf(s, e.id) }));
    await rig.drain('c');
    expect(one.hits).toHaveLength(1);
    expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([{ state: 'waiting', attempts: 1 }]);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 1 });
  });

  it('a new address starts afresh: no count, state, wait or attempt of the old one is left', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    await waiting(
      s,
      e.id,
      `state = 'failing', consecutive_failures = 40, failing_since = '2032-01-01', slow_until = '2032-12-01'`,
    );
    const moved = await json(
      partner(s.tenant, s.client, 'PATCH', e.id, {
        etag: await etagOf(s, e.id),
        body: { url: 'https://new.example.com/in' },
      }),
    );
    expect(moved.state).toBe('healthy');
    expect(await json(staff(s.cookie, 'GET', `${e.id}/health`))).toMatchObject({
      state: 'healthy',
      consecutive_failures: 0,
      failing_since: null,
      waits_until: null,
    });
    await setEndpoint(s, e.id, `url = '${two.url}', host = '127.0.0.1'`); // where the tests can receive
    two.answer = () => ({ status: 500 });
    await rig.drain('c');
    expect(two.hits).toHaveLength(1);
    expect(one.hits).toHaveLength(0);
    expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([{ state: 'waiting', attempts: 1 }]);
    expect(await rig.health(s.tenant, e.id)).toMatchObject({ state: 'healthy', failures: 1 });
  });

  it('a request that was on its way to the old address counts for nothing, also when it was the tenth', async () => {
    const s = await side();
    const e = await rig.endpoint(s, one);
    await waiting(s, e.id, `state = 'healthy'`);
    await root.query('update platform.webhook_delivery set next_attempt_at = $2 where endpoint_id = $1', [
      e.id,
      clock.now(),
    ]);
    one.answer = async () => {
      await setEndpoint(s, e.id, `url = '${two.url}'`);
      return { status: 500 };
    };
    await t.db.withTenant(s.tenant.tenantId, (tx) =>
      ensureWebhookSenders(tx, rig.registry, clock, crypto.randomUUID()),
    );
    await rig.drain('c');
    expect([one.hits.length, two.hits.length]).toEqual([1, 1]);
    expect(await rig.deliveries(s.tenant, e.id)).toMatchObject([{ state: 'delivered', attempts: 1 }]);
  });
});

it('no log line and no audit entry holds an address, a record or what was sent', async () => {
  const said = [
    ...logs,
    ...rig.logs,
    JSON.stringify(
      (await root.query('select * from platform.audit_log where action like $1', ['webhook_endpoint.%']))
        .rows,
    ),
  ].join('\n');
  expect(said).toContain('webhook_endpoint.pinged');
  for (const secret of ['pathtoken', 'querytoken', 'receiver words', 'whsk_', 'webhook.ping'])
    expect(said).not.toContain(secret);
});
