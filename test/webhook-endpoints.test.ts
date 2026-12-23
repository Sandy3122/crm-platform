// M12-12b: the webhook endpoint routes on PostgreSQL, the keys behind them and the sweep that removes them. The secret store
// is a spy over the in-memory one, so a test can stop a write at each of its steps. DNS is a fake; nothing is sent.
// The rules that need no table: test/webhook-endpoint-rules.test.ts. Row level security: test/proofs/a1-m12-webhooks.test.ts.
import type { Client as PgClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { createWebhookEgress } from '../src/platform/egress/index.ts';
import { platformExportSources } from '../src/platform/export/sources.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { InMemorySecretStore, type SecretRef, type SecretStore } from '../src/platform/secrets/index.ts';
import {
  ensureWebhookKeySweep,
  registerWebhookKeySweep,
  WEBHOOK_KEY_SWEEP_KIND,
} from '../src/platform/webhooks/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import {
  adminCookie,
  type Client,
  disableDirectly,
  type Json,
  makeCookieSecondFactorFresh,
  NEVER,
  registerClient,
  type Tenant,
  whole,
} from './support/service-client.ts';

const PATH = '/v1/webhook-endpoints';
const MANAGE = 'webhooks.manage';
const HOUR = 3_600_000;
const BIG = { partnerPerMinute: 1_000_000, uiPerMinute: 1_000_000, preAuthPerMinute: 1_000_000 };
const SECRET = /whs(?:k|ec)_[A-Za-z0-9+/]{43}=/;

/** The real in-memory store, with a hook before and after each call, and the references and values it was given. */
class SpyStore implements SecretStore {
  inner = new InMemorySecretStore();
  readonly given = new Map<string, string>();
  before: Partial<Record<'putAt' | 'remove', (ref: string) => unknown>> = {};
  after: Partial<Record<'putAt' | 'remove', (ref: string) => unknown>> = {};
  put(tenantId: string, purpose: string, value: string) {
    return this.inner.put(tenantId, purpose, value);
  }
  async putAt(tenantId: string, ref: SecretRef, value: string) {
    await this.before.putAt?.(ref);
    await this.inner.putAt(tenantId, ref, value);
    this.given.set(ref, value);
    await this.after.putAt?.(ref);
  }
  reveal(ref: SecretRef) {
    return this.inner.reveal(ref);
  }
  rotate(ref: SecretRef, value: string) {
    return this.inner.rotate(ref, value);
  }
  async remove(ref: SecretRef) {
    await this.before.remove?.(ref);
    await this.inner.remove(ref);
    await this.after.remove?.(ref);
  }
  removeAllOf(tenantId: string) {
    return this.inner.removeAllOf(tenantId);
  }
}

const clock = new TestClock('2032-03-01T08:00:00Z');
const store = new SpyStore();
const registry = new WorkRegistry();
const deadLetters: string[] = [];
registry.register(idempotencyExpireKind(clock, () => registry));
registerWebhookKeySweep(registry, {
  clock,
  secrets: store,
  alert: { deadLettered: (i) => deadLetters.push(i.errorCode) },
});
const lookups: string[] = [];
const egress = createWebhookEgress({
  clock,
  testSeams: {
    resolver: () => ({
      resolve4: async (host) => {
        lookups.push(host);
        return host === 'inside.example.com' ? ['10.0.0.5'] : ['93.184.215.14'];
      },
      resolve6: async () => [],
      cancel: () => {},
    }),
  },
});

const logs: string[] = [];
let t: TestDb;
let pg: PgClient;
let api: ApiHarness;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  api = await startApi(t.db, clock, {
    registry,
    rateLimit: BIG,
    webhookEndpoints: { egress, secrets: store },
    logSink: (l) => logs.push(l),
  });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});
beforeEach(() => {
  store.before = {};
  store.after = {};
  lookups.length = 0;
});

interface Side {
  tenant: Tenant;
  client: Client;
  /** staff with `webhooks.manage`, second factor fresh */
  cookie: string;
}
async function side(): Promise<Side> {
  const tenant = await makeTenant(t.db, `Webhooks ${++seq}`, 'AE');
  const client = await registerClient(t.db, tenant, { permissions: [MANAGE] });
  const cookie = await adminCookie(t.db, tenant, clock, [MANAGE]);
  await makeCookieSecondFactorFresh(t, cookie, clock.now());
  return { tenant, client, cookie };
}

interface Send {
  key?: string;
  etag?: string;
  body?: unknown;
}
const headersOf = (o: Send) => ({
  'idempotency-key': o.key ?? crypto.randomUUID(),
  ...(o.etag === undefined ? {} : { 'if-match': `"${o.etag}"` }),
  ...(o.body === undefined ? {} : { 'content-type': 'application/json' }),
});
const staff = (cookie: string, method: string, path = '', o: Send = {}) =>
  fetch(`${api.base}${PATH}${path}`, {
    method,
    ...withSession(cookie, headersOf(o)),
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  });
async function partner(s: Side, client: Client, method: string, path = '', o: Send = {}) {
  const token = await api.token({ tenantId: s.tenant.tenantId, clientId: client.clientId });
  return fetch(`${api.base}${PATH}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headersOf(o) },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  });
}
const wanted = (client: Client, more: Record<string, unknown> = {}) => ({
  name: 'Bookings to the lab system',
  service_client_id: client.id,
  url: 'https://hooks.example.com/in/pathtoken?k=querytoken',
  subscriptions: [{ resource_type: 'contact', change_types: ['created', 'updated'] }],
  ...more,
});
async function create(s: Side, more: Record<string, unknown> = {}, client = s.client): Promise<Json> {
  const res = await staff(s.cookie, 'POST', '', { body: wanted(client, more) });
  const body = (await res.json()) as Json;
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body;
}
const keyRows = async (s: Side) =>
  (
    await pg.query(
      `select id, endpoint_id, secret_ref, retire_at from platform.webhook_key where tenant_id = $1
        order by created_at, id`,
      [s.tenant.tenantId],
    )
  ).rows as { id: string; endpoint_id: string | null; secret_ref: string; retire_at: Date | null }[];
const endpointCount = async (s: Side) =>
  (
    await pg.query(
      `select count(*)::int as n from platform.webhook_endpoint where tenant_id = $1 and deleted_at is null`,
      [s.tenant.tenantId],
    )
  ).rows[0].n as number;
const held = async (ref: string) =>
  store.inner.reveal(ref as SecretRef).then(
    () => true,
    () => false,
  );
async function sweep() {
  const pool = new WorkerPool(t.db, registry, clock, {
    pool: 'b',
    workerId: 'webhook-sweep',
    concurrency: 1,
    random: () => 0.99, // a retry waits, so one call of this is one try
  });
  for (let i = 0; i < 20; i++) if ((await pool.runOnce()).length === 0) return;
}
const audits = async (s: Side) =>
  (
    await pg.query(
      `select action, actor_type, data from platform.audit_log
        where tenant_id = $1 and action like 'webhook_endpoint.%' order by id`,
      [s.tenant.tenantId],
    )
  ).rows as { action: string; actor_type: string; data: Json }[];
/** Every row of every table of the database, as text. */
async function wholeDatabase(): Promise<string> {
  const tables = await pg.query(
    `select format('%I.%I', schemaname, tablename) as name from pg_tables
      where schemaname not in ('pg_catalog', 'information_schema')`,
  );
  let all = '';
  for (const { name } of tables.rows)
    all += (await pg.query(`select coalesce(string_agg(x::text, E'\\n'), '') as v from ${name} x`)).rows[0].v;
  return all;
}

describe('adding and reading an endpoint', () => {
  it('is saved and read back by staff and by its own client, with its key id and public key', async () => {
    const s = await side();
    const { endpoint, signing_secret } = await create(s);
    expect(signing_secret).toBeNull(); // v2a: the private key is never shown
    expect(endpoint).toMatchObject({
      name: 'Bookings to the lab system',
      service_client_id: s.client.id,
      service_client_status: 'active',
      url: 'https://hooks.example.com/in/pathtoken?k=querytoken',
      signature_scheme: 'v2a',
      subscriptions: [{ resource_type: 'contact', change_types: ['created', 'updated'] }],
      state: 'healthy',
    });
    expect(endpoint.keys).toHaveLength(1);
    expect(endpoint.keys[0]).toMatchObject({ expires_at: null });
    expect(endpoint.keys[0].public_key).toMatch(/^whpk_/);
    for (const res of [
      await staff(s.cookie, 'GET', `/${endpoint.id}`),
      await partner(s, s.client, 'GET', `/${endpoint.id}`),
    ]) {
      expect(res.headers.get('etag')).toBe(`"${endpoint.etag}"`);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual(endpoint);
    }
    expect(await (await staff(s.cookie, 'GET')).json()).toEqual({ data: [endpoint] });
  });

  it('refuses a private address, a bad address, unknown types and unknown fields; no row, no key, no secret', async () => {
    const s = await side();
    const before = store.inner.size;
    const errors = async (more: Record<string, unknown>) => {
      const res = await staff(s.cookie, 'POST', '', { body: wanted(s.client, more) });
      const body = (await res.json()) as Json;
      expect(res.status).toBe(400);
      expect(JSON.stringify(body)).not.toMatch(/example|10\.0\.0|127\.0/); // never what was sent or found
      return body.errors;
    };
    expect(await errors({ url: 'https://inside.example.com/' })).toEqual([
      { field: 'url', code: 'address_unusable' },
    ]);
    for (const url of ['http://hooks.example.com/', 'https://127.0.0.1/', 'https://hooks.example.com:8443/'])
      expect((await errors({ url }))[0].field).toBe('url');
    await errors({ subscriptions: [{ resource_type: 'invoice', change_types: ['created'] }] });
    await errors({ subscriptions: [] });
    await errors({ secret: 'mine' });
    const { service_client_id: _, ...without } = wanted(s.client);
    expect((await staff(s.cookie, 'POST', '', { body: without })).status).toBe(400);
    expect(await endpointCount(s)).toBe(0);
    expect(await keyRows(s)).toEqual([]);
    expect(store.inner.size).toBe(before);
  });

  it('two creates at the same moment for the last free place: one is saved, one is refused', async () => {
    const s = await side();
    await create(s);
    await create(s);
    const both = await Promise.all([1, 2].map(() => staff(s.cookie, 'POST', '', { body: wanted(s.client) })));
    expect(both.map((r) => r.status).sort()).toEqual([201, 403]);
    const refused = both.find((r) => r.status === 403) as Response;
    expect(await refused.json()).toMatchObject({ code: 'plan_limit_reached' });
    expect(await endpointCount(s)).toBe(3);
    // a refused one that had already made its key leaves only a reservation, which goes within the hour
    clock.advance(HOUR);
    await sweep();
    expect(await keyRows(s)).toHaveLength(3);
  });

  it('a repeated request gives the stored answer: one endpoint, one key, no second DNS question', async () => {
    const s = await side();
    const o = { key: 'the-same-key', body: wanted(s.client) };
    const first = (await (await staff(s.cookie, 'POST', '', o)).json()) as Json;
    const again = await staff(s.cookie, 'POST', '', o);
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(await again.json()).toEqual(first);
    expect(lookups).toEqual(['hooks.example.com']);
    expect(await keyRows(s)).toHaveLength(1);
  });
});

describe('who may', () => {
  it("another tenant's endpoint answers exactly like an unknown one, on every route", async () => {
    const a = await side();
    const b = await side();
    const { endpoint } = await create(b);
    const before = await (await staff(b.cookie, 'GET', `/${endpoint.id}`)).json();
    const both = async (method: string, tail = '', body?: unknown) => {
      const o = { etag: endpoint.etag, ...(body ? { body } : {}) };
      const theirs = await whole(await staff(a.cookie, method, `/${endpoint.id}${tail}`, o));
      expect(theirs.status).toBe(404);
      expect(theirs).toEqual(await whole(await staff(a.cookie, method, `/${NEVER}${tail}`, o)));
      expect((await partner(a, a.client, method, `/${endpoint.id}${tail}`, o)).status).toBe(404);
    };
    await both('GET');
    await both('PATCH', '', { name: 'mine now' });
    await both('DELETE');
    await both('POST', '/rotate-key');
    await both('POST', '/previous-key/revoke');
    expect((await staff(a.cookie, 'POST', '', { body: wanted(b.client) })).status).toBe(404); // their client
    expect(await (await staff(a.cookie, 'GET')).json()).toEqual({ data: [] });
    expect(await (await staff(b.cookie, 'GET', `/${endpoint.id}`)).json()).toEqual(before);
  });

  it("a service client manages its own endpoints; another client's answers like an unknown one", async () => {
    const s = await side();
    const other = await registerClient(t.db, s.tenant, { permissions: [MANAGE] });
    const { endpoint: theirs } = await create(s, {}, other);
    const { service_client_id: _, ...body } = wanted(s.client);
    const made = await partner(s, s.client, 'POST', '', { body });
    expect(made.status).toBe(201);
    const own = ((await made.json()) as Json).endpoint;
    expect(own.service_client_id).toBe(s.client.id);

    const o = { etag: theirs.etag };
    for (const [method, tail] of [
      ['GET', ''],
      ['DELETE', ''],
      ['POST', '/rotate-key'],
      ['POST', '/previous-key/revoke'],
    ] as const) {
      const answer = await whole(await partner(s, s.client, method, `/${theirs.id}${tail}`, o));
      expect(answer.status).toBe(404);
      expect(answer).toEqual(await whole(await partner(s, s.client, method, `/${NEVER}${tail}`, o)));
    }
    const change = { ...o, body: { name: 'mine' } };
    expect((await partner(s, s.client, 'PATCH', `/${theirs.id}`, change)).status).toBe(404);
    expect((await partner(s, s.client, 'POST', '', { body: wanted(other) })).status).toBe(404);
    expect(((await (await partner(s, s.client, 'GET')).json()) as Json).data).toEqual([own]);
    expect(((await (await staff(s.cookie, 'GET')).json()) as Json).data).toHaveLength(2);
    expect((await partner(s, s.client, 'DELETE', `/${own.id}`, { etag: own.etag })).status).toBe(200);
  });

  it('needs the permission, and staff need a fresh second factor to make a key or move the address', async () => {
    const s = await side();
    const { endpoint } = await create(s);
    const weak = await registerClient(t.db, s.tenant, { permissions: ['locations.view'] });
    expect((await partner(s, weak, 'GET')).status).toBe(403);
    expect((await partner(s, weak, 'POST', '', { body: wanted(weak) })).status).toBe(403);

    clock.advance(11 * 60_000);
    const id = `/${endpoint.id}`;
    const o = { etag: endpoint.etag };
    const refused = [
      await staff(s.cookie, 'POST', '', { body: wanted(s.client) }),
      await staff(s.cookie, 'POST', `${id}/rotate-key`, o),
      await staff(s.cookie, 'PATCH', id, { ...o, body: { url: 'https://other.example.com/' } }),
    ];
    for (const r of refused) {
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ code: 'second_factor_required' });
    }
    expect(await keyRows(s)).toHaveLength(1);
    expect((await staff(s.cookie, 'PATCH', id, { ...o, body: { name: 'New name' } })).status).toBe(200);
  });

  it('writes stop in maintenance and while suspended', async () => {
    const s = await side();
    const set = (what: string) =>
      pg.query(`update platform.tenant set ${what} where id = $1`, [s.tenant.tenantId]);
    await set("mode = 'maintenance'");
    expect((await staff(s.cookie, 'POST', '', { body: wanted(s.client) })).status).toBe(503);
    await set("mode = 'normal', state = 'suspended'");
    expect((await partner(s, s.client, 'POST', '', { body: wanted(s.client) })).status).toBe(403);
    expect(await keyRows(s)).toEqual([]);
  });

  it('maintenance that starts while a request waits for the lifecycle lock stops it', async () => {
    const s = await side();
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query(`select pg_advisory_xact_lock(hashtextextended('tenant-lifecycle:' || $1, 0))`, [
      s.tenant.tenantId,
    ]);
    const adding = staff(s.cookie, 'POST', '', { body: wanted(s.client) });
    for (let i = 0; ; i++) {
      const w = await pg.query(
        `select 1 from pg_stat_activity where datname = current_database() and wait_event = 'advisory'`,
      );
      if (w.rows.length > 0) break;
      if (i > 400) throw new Error('the request never waited');
      await new Promise((ok) => setTimeout(ok, 25));
    }
    await holder.query(`update platform.tenant set mode = 'maintenance' where id = $1`, [s.tenant.tenantId]);
    await holder.query('commit');
    const answer = await adding;
    expect(answer.status).toBe(503);
    expect(await answer.json()).toMatchObject({ code: 'tenant_maintenance' });
    expect(await keyRows(s)).toEqual([]);
  });

  it("disabling a client ends its endpoints' keys at once, also a replaced one; another client's stay", async () => {
    const s = await side();
    const other = await registerClient(t.db, s.tenant, { permissions: [MANAGE] });
    const { endpoint } = await create(s);
    await create(s, {}, other);
    expect(
      (await staff(s.cookie, 'POST', `/${endpoint.id}/rotate-key`, { etag: endpoint.etag })).status,
    ).toBe(200);
    const admin = withSession(await adminCookie(t.db, s.tenant, clock));
    const client = `${api.base}/v1/service-clients/${s.client.id}`;
    const etag = (await fetch(client, admin)).headers.get('etag') as string;
    const done = await fetch(`${client}/disable`, {
      method: 'POST',
      headers: { ...admin.headers, 'idempotency-key': crypto.randomUUID(), 'if-match': etag },
    });
    expect(done.status).toBe(200);
    const now = (await (await staff(s.cookie, 'GET', `/${endpoint.id}`)).json()) as Json;
    expect(now).toMatchObject({ service_client_status: 'disabled', keys: [] });
    const refs = (await keyRows(s)).map((k) => k.secret_ref);
    await sweep();
    expect(await Promise.all(refs.map(held))).toEqual([false, true, false]); // made: ours, the other's, ours
    expect(await keyRows(s)).toHaveLength(1);
    expect((await staff(s.cookie, 'DELETE', `/${endpoint.id}`, { etag: now.etag })).status).toBe(200);
  });

  it("a disabled client's endpoint is shown, counts, and can only be deleted; the client itself is refused", async () => {
    const s = await side();
    const { endpoint } = await create(s);
    await disableDirectly(t.db, s.tenant, s.client.id, clock.now());
    const id = `/${endpoint.id}`;
    const o = { etag: endpoint.etag };
    expect(await (await staff(s.cookie, 'GET', id)).json()).toMatchObject({
      service_client_status: 'disabled',
    });
    for (const r of [
      await staff(s.cookie, 'PATCH', id, { ...o, body: { name: 'x' } }),
      await staff(s.cookie, 'POST', `${id}/rotate-key`, o),
      await staff(s.cookie, 'POST', '', { body: wanted(s.client) }),
    ])
      expect(await r.json()).toMatchObject({
        status: 400,
        errors: [{ field: 'service_client_id', code: 'client_disabled' }],
      });
    expect((await partner(s, s.client, 'GET', id)).status).toBe(401);
    expect((await staff(s.cookie, 'DELETE', id, o)).status).toBe(200);
  });
});

describe('changing an endpoint', () => {
  it('takes the version that was read: 428 without it, 412 with an old one', async () => {
    const s = await side();
    const { endpoint } = await create(s);
    const id = `/${endpoint.id}`;
    expect((await staff(s.cookie, 'PATCH', id, { body: { name: 'x' } })).status).toBe(428);
    const body = {
      name: 'Second',
      url: 'https://two.example.com/new',
      subscriptions: [{ resource_type: 'company', change_types: ['updated'] }],
    };
    const done = await staff(s.cookie, 'PATCH', id, { etag: endpoint.etag, body });
    expect(done.status).toBe(200);
    const now = (await done.json()) as Json;
    expect(now).toMatchObject(body);
    expect(now.keys).toEqual(endpoint.keys); // the key does not change with the address
    const old = await staff(s.cookie, 'DELETE', id, { etag: endpoint.etag });
    expect(old.status).toBe(412);
    expect(old.headers.get('etag')).toBe(`"${now.etag}"`);

    const bad = { etag: now.etag, body: { url: 'https://inside.example.com/' } };
    expect((await staff(s.cookie, 'PATCH', id, bad)).status).toBe(400);
    expect(await (await staff(s.cookie, 'GET', id)).json()).toEqual(now);
  });
});

describe('keys', () => {
  const rotate = (s: Side, e: Json) => staff(s.cookie, 'POST', `/${e.id}/rotate-key`, { etag: e.etag });

  it('the replaced key stays valid for 24 hours, then it and its secret are gone; no second rotation in between', async () => {
    const s = await side();
    const { endpoint } = await create(s);
    const start = clock.now().getTime();
    const rotated = ((await (await rotate(s, endpoint)).json()) as Json).endpoint;
    expect(rotated.keys.map((k: Json) => k.expires_at)).toEqual([
      null,
      new Date(start + 24 * HOUR).toISOString(),
    ]);
    expect(rotated.keys[1].id).toBe(endpoint.keys[0].id);
    const again = await rotate(s, rotated);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: 'key_overlap_active' });

    const refs = (await keyRows(s)).map((k) => k.secret_ref);
    clock.advance(24 * HOUR - 1000);
    await sweep();
    expect(await Promise.all(refs.map(held))).toEqual([true, true]);
    clock.advance(1000);
    const read = async () => {
      const cookie = await adminCookie(t.db, s.tenant, clock, [MANAGE]);
      return (await (await staff(cookie, 'GET', `/${endpoint.id}`)).json()) as Json;
    };
    expect((await read()).keys).toHaveLength(1); // over at that moment, swept or not
    await sweep();
    expect(await Promise.all(refs.map(held))).toEqual([false, true]);
    expect(await keyRows(s)).toHaveLength(1);
    expect((await read()).keys[0].id).toBe(rotated.keys[0].id);
  });

  it('ending the overlap removes the replaced key at once, and the next rotation is free', async () => {
    const s = await side();
    const { endpoint } = await create(s);
    const rotated = ((await (await rotate(s, endpoint)).json()) as Json).endpoint;
    const ended = await staff(s.cookie, 'POST', `/${endpoint.id}/previous-key/revoke`, {
      etag: rotated.etag,
    });
    const now = (await ended.json()) as Json;
    expect(now.keys).toEqual([rotated.keys[0]]);
    await sweep();
    expect(await keyRows(s)).toHaveLength(1);
    expect((await rotate(s, now)).status).toBe(200);
  });

  it('deleting an endpoint leaves no key, no address and no secret; the endpoint is gone at once', async () => {
    const s = await side();
    const { endpoint } = await create(s);
    const rotated = ((await (await rotate(s, endpoint)).json()) as Json).endpoint;
    const refs = (await keyRows(s)).map((k) => k.secret_ref);
    const res = await staff(s.cookie, 'DELETE', `/${endpoint.id}`, { etag: rotated.etag });
    expect(await res.json()).toEqual({ id: endpoint.id });
    expect((await staff(s.cookie, 'GET', `/${endpoint.id}`)).status).toBe(404);
    await sweep();
    expect(await keyRows(s)).toEqual([]);
    expect(await Promise.all(refs.map(held))).toEqual([false, false]);
    const row = await pg.query(`select url, host from platform.webhook_endpoint where id = $1`, [
      endpoint.id,
    ]);
    expect(row.rows).toEqual([{ url: null, host: null }]);
    await create(s); // the place is free again
  });

  it('a secret is in no table, log, later answer, audit entry, export or error; the v1 one is shown once', async () => {
    const s = await side();
    const key = 'shown-once';
    const body = wanted(s.client, { signature_scheme: 'v1' });
    const first = (await (await staff(s.cookie, 'POST', '', { key, body })).json()) as Json;
    expect(first.signing_secret).toMatch(SECRET);
    expect([...store.given.values()]).toContain(first.signing_secret);
    const seen: string[] = [];
    const replay = await staff(s.cookie, 'POST', '', { key, body });
    seen.push(await replay.text());
    expect(JSON.parse(seen[0] as string)).toEqual({ ...first, signing_secret: null });

    const turn = { key: 'turned-once', etag: first.endpoint.etag };
    const second = (await (
      await staff(s.cookie, 'POST', `/${first.endpoint.id}/rotate-key`, turn)
    ).json()) as Json;
    expect(second.signing_secret).toMatch(SECRET);
    expect(second.signing_secret).not.toBe(first.signing_secret);
    seen.push(await (await staff(s.cookie, 'POST', `/${first.endpoint.id}/rotate-key`, turn)).text());
    await create(s); // v2a
    seen.push(await (await staff(s.cookie, 'GET')).text());
    // a store that fails and names what it was given
    store.before.putAt = (ref) => {
      throw new Error(`cannot write ${ref} ${first.signing_secret}`);
    };
    const failed = await staff(s.cookie, 'POST', '', { body });
    expect(failed.status).toBe(503);
    seen.push(await failed.text());
    for (const source of platformExportSources)
      seen.push(
        JSON.stringify(
          await t.db.withTenant(s.tenant.tenantId, (tx) => source.read(tx, { after: null, limit: 500 })),
        ),
      );
    seen.push(JSON.stringify(await audits(s)));
    const out = seen.join('\n') + logs.join('\n');
    expect(out).not.toMatch(/sec_webhook_key/); // references stay inside too
    expect(await wholeDatabase()).not.toMatch(SECRET);
    expect(out).not.toMatch(SECRET);
    for (const value of store.given.values()) {
      const bare = value.slice(value.indexOf('_') + 1);
      expect(out.includes(bare)).toBe(false);
      expect((await wholeDatabase()).includes(bare)).toBe(false);
    }
  });

  it('the audit log and the export hold the host name, never the path or the query', async () => {
    const s = await side();
    const { endpoint } = await create(s);
    const rotated = ((await (await rotate(s, endpoint)).json()) as Json).endpoint;
    const id = `/${endpoint.id}`;
    const moved = (await (
      await staff(s.cookie, 'PATCH', id, {
        etag: rotated.etag,
        body: { url: 'https://two.example.com/pathtoken' },
      })
    ).json()) as Json;
    const read = async () => {
      const out: Json = {};
      for (const x of platformExportSources.filter((e) => e.entity.startsWith('webhook_')))
        out[x.entity] = await t.db.withTenant(s.tenant.tenantId, (tx) =>
          x.read(tx, { after: null, limit: 50 }),
        );
      return out;
    };
    const exported = await read();
    expect(JSON.stringify(exported)).toContain('two.example.com');
    expect(exported.webhook_subscriptions).toHaveLength(2);
    await staff(s.cookie, 'DELETE', id, { etag: moved.etag });
    const entries = await audits(s);
    expect(entries.map((e) => e.action)).toEqual([
      'webhook_endpoint.created',
      'webhook_endpoint.key_rotated',
      'webhook_endpoint.changed',
      'webhook_endpoint.deleted',
    ]);
    expect(entries[0]?.data).toMatchObject({ host: 'hooks.example.com', key_id: endpoint.keys[0].id });
    expect(JSON.stringify([entries, exported])).not.toMatch(/pathtoken|querytoken/);
    expect(await read()).toEqual({ webhook_endpoints: [], webhook_subscriptions: [] });
  });
});

describe('a write that stops half way', () => {
  /** After the hour a stopped write may take, nothing of it is left and every remaining row still has its secret. */
  async function nothingLeftOver(s: Side, keys: number) {
    clock.advance(HOUR);
    await sweep();
    const rows = await keyRows(s);
    expect(rows).toHaveLength(keys);
    expect(await Promise.all(rows.map((r) => held(r.secret_ref)))).toEqual(rows.map(() => true));
  }

  it('the store refuses, stores and then fails, or the last step is refused: nothing is saved, every secret has a row', async () => {
    const s = await side();
    const stops: [string, () => void, number][] = [
      [
        'before the secret is stored',
        () => {
          store.before.putAt = () => Promise.reject(new Error('down'));
        },
        503,
      ],
      [
        'after it, the answer lost',
        () => {
          store.after.putAt = () => Promise.reject(new Error('cut'));
        },
        503,
      ],
      [
        'at the last step',
        () => {
          store.after.putAt = () => disableDirectly(t.db, s.tenant, s.client.id, clock.now());
        },
        400,
      ],
    ];
    for (const [name, arrange, status] of stops) {
      store.before = {};
      store.after = {};
      arrange();
      const o = { key: `stops ${status}`.replace(' ', '-') + name.length, body: wanted(s.client) };
      expect((await staff(s.cookie, 'POST', '', o)).status, name).toBe(status);
      expect(await endpointCount(s), name).toBe(0);
      const rows = await keyRows(s);
      expect(rows, name).toHaveLength(1);
      expect(rows[0]?.endpoint_id).toBeNull();
      // whatever the store holds is named by that row
      expect(await held(rows[0]?.secret_ref as string)).toBe(name !== 'before the secret is stored');
      const ref = rows[0]?.secret_ref as string;
      clock.advance(HOUR);
      await sweep();
      expect(await keyRows(s), name).toEqual([]);
      expect(await held(ref), name).toBe(false);
      await makeCookieSecondFactorFresh(t, s.cookie, clock.now());
    }
  });

  it('a stopped rotation leaves the current key as it was, and the same request can be sent again', async () => {
    const s = await side();
    const { endpoint } = await create(s);
    store.after.putAt = () => Promise.reject(new Error('cut'));
    const o = { key: 'rotate-again', etag: endpoint.etag };
    expect((await staff(s.cookie, 'POST', `/${endpoint.id}/rotate-key`, o)).status).toBe(503);
    expect(await (await staff(s.cookie, 'GET', `/${endpoint.id}`)).json()).toEqual(endpoint);
    store.after = {};
    const done = await staff(s.cookie, 'POST', `/${endpoint.id}/rotate-key`, o);
    expect(done.status).toBe(200);
    expect(done.headers.get('idempotent-replayed')).toBeNull();
    await nothingLeftOver(s, 2);
  });

  it('a reservation within ten minutes of its end cannot be used, swept or not', async () => {
    const s = await side();
    store.after.putAt = () => void clock.advance(50 * 60_000 + 1000);
    const { service_client_id: _, ...body } = wanted(s.client);
    expect((await partner(s, s.client, 'POST', '', { body })).status).toBeGreaterThanOrEqual(400);
    expect(await endpointCount(s)).toBe(0);
    store.after = {};
    await nothingLeftOver(s, 0);
  });

  it('a write that binds the key while the sweep is after it: the sweep waits, and leaves the key and its secret', async () => {
    const s = await side();
    const { endpoint } = await create(s);
    store.after.putAt = () => Promise.reject(new Error('cut'));
    const o = { etag: endpoint.etag };
    expect((await staff(s.cookie, 'POST', `/${endpoint.id}/rotate-key`, o)).status).toBe(503);
    store.after = {};
    const [old, reserved] = (await keyRows(s)) as unknown as [
      { id: string },
      { id: string; secret_ref: string },
    ];
    // the last step of the rotation, still open
    const binding = await t.raw('postgres');
    await binding.query('begin');
    const now = clock.now();
    await binding.query('update platform.webhook_key set retire_at = $2 where id = $1', [
      old.id,
      new Date(now.getTime() + 24 * HOUR),
    ]);
    await binding.query('update platform.webhook_key set endpoint_id = $2, retire_at = null where id = $1', [
      reserved.id,
      endpoint.id,
    ]);
    clock.advance(HOUR);
    const sweeping = sweep();
    for (let i = 0; ; i++) {
      const w = await pg.query(
        `select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (w.rows.length > 0) break;
      if (i > 400) throw new Error('the sweep never waited');
      await new Promise((ok) => setTimeout(ok, 25));
    }
    expect(await held(reserved.secret_ref)).toBe(true); // the store is not touched before the row is claimed
    await binding.query('commit');
    await sweeping;
    expect(await held(reserved.secret_ref)).toBe(true);
    expect(await keyRows(s)).toHaveLength(2);
  });

  it('a store so slow that the row is gone by then: the request itself removes the secret it stored', async () => {
    const s = await side();
    let ref = '';
    store.before.putAt = async (r) => {
      ref = r;
      clock.advance(HOUR);
      await sweep(); // its hour is over: the row goes, there is no secret yet
    };
    expect((await staff(s.cookie, 'POST', '', { body: wanted(s.client) })).status).toBe(503);
    expect(ref).not.toBe('');
    expect(await keyRows(s)).toEqual([]);
    expect(await held(ref)).toBe(false);
  });

  it('the sweep that stops between the secret and its row finishes on its next run; a store that is down loses nothing', async () => {
    const s = await side();
    const { endpoint } = await create(s);
    const ref = (await keyRows(s))[0]?.secret_ref as string;
    await staff(s.cookie, 'DELETE', `/${endpoint.id}`, { etag: endpoint.etag });
    store.before.remove = () => Promise.reject(new Error('down'));
    await sweep();
    expect(await held(ref)).toBe(true);
    expect(await keyRows(s)).toHaveLength(1);
    store.before = {};
    // removed, then cut before its row goes: that try leaves the row, and the next one finds the secret already gone
    const tries: number[] = [];
    store.before.remove = async () => void tries.push((await keyRows(s)).length);
    store.after.remove = () => Promise.reject(new Error('cut'));
    for (let i = 0; i < 3; i++) {
      clock.advance(HOUR);
      await sweep();
    }
    expect(tries).toEqual([1, 1]);
    expect(await held(ref)).toBe(false);
    expect(await keyRows(s)).toEqual([]);
  });
});

describe('the sweep', () => {
  it("is armed when a key is due and no run took it, waits in maintenance, runs for a suspended tenant, leaves another tenant's keys", async () => {
    const a = await side();
    const b = await side();
    for (const s of [a, b]) {
      const { endpoint } = await create(s);
      await staff(s.cookie, 'DELETE', `/${endpoint.id}`, { etag: endpoint.etag });
    }
    const arm = () =>
      t.db.withTenant(a.tenant.tenantId, (tx) => ensureWebhookKeySweep(tx, registry, clock, uuidv7()));
    expect(await arm()).toBe(false); // the delete queued one
    // both tenants' items died
    await pg.query(`update platform.work_item set state = 'dead', claimed_at = $2 where kind = $1`, [
      WEBHOOK_KEY_SWEEP_KIND,
      clock.now(),
    ]);
    clock.advance(25 * HOUR);
    const set = (what: string) =>
      pg.query(`update platform.tenant set ${what} where id = $1`, [a.tenant.tenantId]);
    expect(await arm()).toBe(true);
    await set("mode = 'maintenance'");
    await sweep();
    expect(await keyRows(a)).toHaveLength(1);
    await set("mode = 'normal', state = 'suspended'");
    await sweep();
    expect(await keyRows(a)).toEqual([]);
    expect(await keyRows(b)).toHaveLength(1);
    expect(await arm()).toBe(false);
  });

  it('a store that stays down ends in a dead letter that is reported, and the key row is kept', async () => {
    const s = await side();
    const { endpoint } = await create(s);
    await staff(s.cookie, 'DELETE', `/${endpoint.id}`, { etag: endpoint.etag });
    store.before.remove = () => Promise.reject(new Error('down'));
    deadLetters.length = 0;
    for (let i = 0; i < 14 && deadLetters.length === 0; i++) {
      await sweep();
      clock.advance(HOUR);
    }
    expect(deadLetters).toContain('secret_remove_failed');
    expect(await keyRows(s)).toHaveLength(1);
  });
});
