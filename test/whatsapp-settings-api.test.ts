// M4-10: the WhatsApp settings API over HTTP on real PostgreSQL, with the real Gallabox client talking to the local
// Gallabox fake (test/support/gallabox-fake.ts, Gallabox's literal wire names, synthetic values). No call leaves the
// machine.
//
// Criteria (TASKS-M4.md M4-03 "moved to M4-10" and M4-10):
//   * connect is asynchronous: 202 `pending`, the worker checks the keys with a call scoped to the channel and the
//     account, claims the channel, registers the webhook; the request ends `done` with the connection id, or `failed`
//     with one fixed code; the key pair is never in a response, a log line or any database row;
//   * pause, resume, rotate the token, remove: 202, then `done`; remove unsets the connection's Locations;
//   * permissions: integrations.view for reads, integrations.manage for writes (403 before the body is read);
//   * another tenant's ids answer the same 404 as unknown and malformed ones; two tenants never see each other's rows;
//   * Idempotency-Key: the same key and body replays the same request and queues nothing more;
//   * 503 `database_unavailable` without a secret store; refusals are 400 with an errors[] code;
//   * the checklist (PADR-081 item 9), the Location map, the template list with blocked sends, clearing
//     `awaiting_platform_category`, the contact-time windows, the tenant default and a Contact's preference.
// Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { registerContactKinds, registerContactRoutes } from '../src/modules/contact/index.ts';
import { registerWhatsAppSettingsRoutes } from '../src/modules/integration/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { gallaboxStoredDisplayPhone } from '../src/platform/messaging/gallabox.ts';
import {
  type ConnectDeps,
  gallaboxChannelFromSecret,
  registerConnectionRequestKind,
  registerMessagingKinds,
} from '../src/platform/messaging/index.ts';
import type { SecretStore } from '../src/platform/secrets/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { testKeys } from './support/identity.ts';
import { WatchedSecrets } from './support/secrets.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const BASE = '/v1/integrations/whatsapp';
const CALLBACK_BASE = 'https://crm.example.test';
const DISPLAY = '+971 4 555 0100';

let t: TestDb;
let api: ApiHarness;
let bare: ApiHarness; // the same routes without a secret store
let fake: GallaboxFake;
let keys: IdentityKeys;
let A: Tenant;
let B: Tenant;
let admin: string;
let viewer: string;
let nobody: string;
let adminB: string;
const clock = new TestClock('2026-11-21T08:00:00Z');
const registry = new WorkRegistry();
const secrets = new WatchedSecrets();
const permissions = buildPermissionCatalogue();
const logs: string[] = [];
let pool: WorkerPool;

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const schema = spec.components.schemas[name];
  expect(schema, `schema ${name} in api/openapi.yaml`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)} for ${JSON.stringify(value)}`);
};

let seq = 0;
async function caller(tenantId: string, perms: string[], label: string) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  return makeSession(t.db, tenantId, m.membershipId, clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  fake = new GallaboxFake();
  await fake.start();
  const logger = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        logs.push(line);
        return true;
      },
    } as never,
  });
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registerContactKinds(registry, t.db);
  registerMessagingKinds(registry, { clock, alert: { silent: () => undefined, recovered: () => undefined } });
  const connectDeps: ConnectDeps = {
    db: t.db,
    secrets,
    clock,
    registry,
    callbackBase: CALLBACK_BASE,
    channelFromCredentials: () => {
      throw new Error('not used: every connect reads its pair from the secret store');
    },
    openChannel: (ref, target) =>
      gallaboxChannelFromSecret(secrets, ref, target, { clock, baseUrl: fake.baseUrl, timeoutMs: 3000 }),
  };
  registerConnectionRequestKind(registry, {
    db: t.db,
    registry,
    clock,
    logger,
    connectDeps,
    displayPhoneOf: (ref) => gallaboxStoredDisplayPhone(secrets, ref),
  });
  const configure = (store: SecretStore | undefined) => (server: ApiServer) => {
    registerWhatsAppSettingsRoutes(server.app, server.pipeline, {
      clock,
      registry,
      secrets: store,
      publicBaseUrl: CALLBACK_BASE,
    });
    registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
  };
  const sink = (line: string) => logs.push(line);
  api = await startApi(t.db, clock, { registry, permissions, configure: configure(secrets), logSink: sink });
  bare = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: configure(undefined),
    logSink: sink,
  });
  A = await makeTenant(t.db, 'WhatsApp Settings A', 'AE');
  B = await makeTenant(t.db, 'WhatsApp Settings B', 'IN');
  const ALL = [
    'integrations.view',
    'integrations.manage',
    'contacts.view',
    'contacts.manage',
    'locations.view',
  ];
  admin = await caller(A.tenantId, ALL, 'admin');
  viewer = await caller(A.tenantId, ['integrations.view', 'contacts.view'], 'viewer');
  nobody = await caller(A.tenantId, ['locations.view'], 'nobody');
  adminB = await caller(B.tenantId, ALL, 'adminb');
  pool = new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'w-settings', concurrency: 2 });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await bare?.stop();
  await fake?.stop();
  await t?.dispose();
});

const call = (
  h: ApiHarness,
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  key: string = uuidv7(),
): Promise<Captured> =>
  capture(`${h.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': key }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (cookie: string, path: string) => call(api, 'GET', cookie, path);
const post = (cookie: string, path: string, body?: unknown, key?: string) =>
  call(api, 'POST', cookie, path, body, key);
const put = (cookie: string, path: string, body: unknown) => call(api, 'PUT', cookie, path, body);
const del = (cookie: string, path: string) => call(api, 'DELETE', cookie, path);

const ok = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return JSON.parse(c.body);
};
const problem = (c: Captured, code: keyof typeof PROBLEMS) => {
  const body = JSON.parse(c.body);
  expect({ status: c.status, code: body.code }, c.body).toEqual({ status: PROBLEMS[code].status, code });
  return body as { errors?: { field: string; code: string }[] };
};
const refused = (c: Captured, code: string) => {
  const body = problem(c, 'bad_request');
  expect((body.errors ?? []).map((e) => e.code)).toContain(code);
};

const drain = async () => {
  for (let i = 0; i < 8; i++) if ((await pool.runOnce()).length === 0) return;
};

const connectBody = (over: Record<string, string> = {}) => ({
  account_id: FAKE_ACCOUNT,
  channel_id: FAKE_CHANNEL,
  api_key: FAKE_KEY,
  api_secret: FAKE_SECRET,
  display_phone: DISPLAY,
  ...over,
});

/** Connect through the API and run the worker; returns the finished request. */
async function connect(cookie: string, over: Record<string, string> = {}): Promise<Json> {
  const queued = ok(await post(cookie, `${BASE}/connections`, connectBody(over)), 202);
  await drain();
  return ok(await get(cookie, `${BASE}/requests/${queued.id}`), 200);
}

/** Every row of every table, as text, that holds one of the needles (the scan of the M3 boundary tests). */
async function scan(needles: string[]): Promise<Record<string, number>> {
  const c = await t.raw('postgres');
  const tables = (
    await c.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}

let connA: string; // tenant A's live connection (the fake's channel)

describe('connect (asynchronous)', () => {
  it('202 pending, then the worker connects: done with the connection id; the webhook is registered at the provider', async () => {
    const queued = ok(await post(admin, `${BASE}/connections`, connectBody()), 202);
    validate('WhatsAppConnectionRequest', queued);
    expect(queued).toMatchObject({
      kind: 'connect',
      status: 'pending',
      error_code: null,
      connection_id: null,
    });
    const pending = ok(await get(viewer, `${BASE}/requests/${queued.id}`), 200);
    expect(pending.status).toBe('pending');
    await drain();
    const done = ok(await get(viewer, `${BASE}/requests/${queued.id}`), 200);
    validate('WhatsAppConnectionRequest', done);
    expect(done).toMatchObject({ status: 'done', error_code: null });
    expect(done.connection_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(done.completed_at).not.toBeNull();
    connA = done.connection_id;
    const hooks = [...fake.webhooks.values()];
    expect(hooks).toHaveLength(1);
    expect(hooks[0]?.requestUrl.startsWith(`${CALLBACK_BASE}/webhooks/gallabox/`)).toBe(true);

    const list = ok(await get(viewer, `${BASE}/connections`), 200);
    validate('WhatsAppConnectionList', list);
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({
      id: connA,
      provider: 'gallabox',
      status: 'active',
      display_phone: DISPLAY,
      account_id: FAKE_ACCOUNT,
      channel_id: FAKE_CHANNEL,
      checklist_confirmed: 0,
      checklist_total: 10,
      checklist_complete: false,
    });
    const detail = ok(await get(viewer, `${BASE}/connections/${connA}`), 200);
    validate('WhatsAppConnectionDetail', detail);
    // the finished connect names its connection, so it is the connection's latest request
    expect(detail.latest_request).toMatchObject({ id: queued.id, kind: 'connect', status: 'done' });
    expect(detail.checklist).toHaveLength(10);
  });

  it('the key pair is in no response, no log line and no database row; only the secret store holds it', async () => {
    const needles = [FAKE_KEY, FAKE_SECRET];
    expect(await scan(needles)).toEqual({});
    for (const line of logs) for (const n of needles) expect(line).not.toContain(n);
    const responses = [
      (await get(admin, `${BASE}/connections`)).body,
      (await get(admin, `${BASE}/connections/${connA}`)).body,
      (await get(admin, `${BASE}/requests`)).body,
    ].join('\n');
    for (const n of [...needles, 'secret_ref', 'sec_gallabox', 'webhooks/gallabox'])
      expect(responses).not.toContain(n);
    // exactly one live secret: the connection's
    expect(secrets.live.size).toBe(1);
    expect(secrets.refs(A.tenantId)).toHaveLength(1); // M12-06c: stored for this tenant
    // the request row no longer holds the reference once it ended
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.connection_request').select(['secret_ref', 'status']).execute(),
    );
    expect(rows.every((r) => r.secret_ref === null)).toBe(true);
  });

  // M15-S5: keys that work but only see another channel's templates answer not_found (the channel is not this account's)
  it('keys that work but do not own the channel are refused before any claim: failed not_found, secret removed', async () => {
    const before = secrets.live.size;
    const done = await connect(admin, { channel_id: 'chan-not-owned-9' });
    expect(done).toMatchObject({ status: 'failed', error_code: 'not_found', connection_id: null });
    expect(secrets.live.size).toBe(before);
    const conns = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.whatsapp_connection').select('provider_channel_id').execute(),
    );
    expect(conns.map((c) => c.provider_channel_id)).toEqual([FAKE_CHANNEL]);
  });

  it('a refused key pair: failed keys_refused; nothing registered', async () => {
    const hooks = fake.webhooks.size;
    const done = await connect(admin, { api_secret: 'wrong-secret-synthetic', channel_id: 'chan-other-2' });
    expect(done).toMatchObject({ status: 'failed', error_code: 'keys_refused' });
    expect(fake.webhooks.size).toBe(hooks);
  });

  it('a second tenant claiming the same channel: failed channel_unavailable (never says whose it is)', async () => {
    const before = secrets.live.size;
    const done = await connect(adminB);
    expect(done).toMatchObject({ status: 'failed', error_code: 'channel_unavailable', connection_id: null });
    expect(secrets.live.size).toBe(before);
    expect(ok(await get(adminB, `${BASE}/connections`), 200).data).toEqual([]);
  });

  it('Idempotency-Key: the same key and body replays the same request and queues nothing more; another body is 422', async () => {
    const key = uuidv7();
    const body = connectBody({ channel_id: 'chan-idem-1' });
    const first = ok(await post(admin, `${BASE}/connections`, body, key), 202);
    const again = await post(admin, `${BASE}/connections`, body, key);
    expect(ok(again, 202).id).toBe(first.id);
    expect(again.headers.some(([k, v]) => k === 'idempotent-replayed' && v === 'true')).toBe(true);
    problem(
      await post(admin, `${BASE}/connections`, connectBody({ channel_id: 'chan-idem-2' }), key),
      'idempotency_key_reused',
    );
    const items = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .select('id')
        .where('kind', '=', 'messaging.connection_request')
        .where('ref_id', '=', first.id)
        .execute(),
    );
    expect(items).toHaveLength(1);
    await drain(); // ends keys_refused (the fake owns no such channel)
  });

  it('without a secret store: 503 database_unavailable and nothing stored', async () => {
    const before = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.connection_request').select('id').execute(),
    );
    problem(await call(bare, 'POST', admin, `${BASE}/connections`, connectBody()), 'database_unavailable');
    const after = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.connection_request').select('id').execute(),
    );
    expect(after.length).toBe(before.length);
  });

  it('permissions: a viewer cannot connect (403 before the body is read); a caller without the right sees nothing', async () => {
    problem(await post(viewer, `${BASE}/connections`, { nonsense: true }), 'forbidden');
    problem(await post(viewer, `${BASE}/connections`, connectBody()), 'forbidden');
    problem(await get(nobody, `${BASE}/connections`), 'forbidden');
    problem(await get(nobody, `${BASE}/requests`), 'forbidden');
  });

  it('a connect write that fails after the key pair was stored removes it (review L5)', async () => {
    // a second admin reuses an Idempotency-Key another admin's request already holds in this tenant: the request row
    // is refused by its unique key after the secret was put
    const other = await caller(A.tenantId, ['integrations.view', 'integrations.manage'], 'admin-two');
    const key = uuidv7();
    ok(await post(admin, `${BASE}/connections`, connectBody({ channel_id: 'chan-l5-1' }), key), 202);
    const live = secrets.live.size;
    refused(
      await post(other, `${BASE}/connections`, connectBody({ channel_id: 'chan-l5-2' }), key),
      'idempotency_key_used',
    );
    expect(secrets.live.size).toBe(live); // the second request's secret is gone again
    await drain(); // the first one ends keys_refused (the fake owns no such channel) and removes its own
  });

  it('a malformed body is 400 with the schema path, never the value', async () => {
    const c = await post(admin, `${BASE}/connections`, connectBody({ channel_id: 'bad id!' }));
    expect(c.status).toBe(400);
    expect(c.body).not.toContain('bad id!');
  });
});

describe('pause, resume, rotate, remove', () => {
  const run = async (path: string, cookie = admin): Promise<Json> => {
    const q = ok(await post(cookie, `${BASE}/connections/${connA}/${path}`), 202);
    validate('WhatsAppConnectionRequest', q);
    expect(q.status).toBe('pending');
    await drain();
    return ok(await get(cookie, `${BASE}/requests/${q.id}`), 200);
  };
  const statusOf = async () => ok(await get(admin, `${BASE}/connections/${connA}`), 200).status;

  it('pause then resume: each done; the connection is disabled, then active', async () => {
    expect(await run('pause')).toMatchObject({ kind: 'pause', status: 'done', connection_id: connA });
    expect(await statusOf()).toBe('disabled');
    expect(await run('resume')).toMatchObject({ kind: 'resume', status: 'done' });
    expect(await statusOf()).toBe('active');
    const detail = ok(await get(admin, `${BASE}/connections/${connA}`), 200);
    expect(detail.latest_request).toMatchObject({ kind: 'resume', status: 'done' });
  });

  it('rotate-token: done; the provider webhook now points at a new token', async () => {
    const before = [...fake.webhooks.values()][0]?.requestUrl;
    expect(await run('rotate-token')).toMatchObject({ kind: 'rotate', status: 'done' });
    const after = [...fake.webhooks.values()][0]?.requestUrl;
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
    expect(after?.startsWith(`${CALLBACK_BASE}/webhooks/gallabox/`)).toBe(true);
  });

  it("another tenant's, unknown and malformed connection ids answer the same 404, for reads and writes", async () => {
    const forB = stable(await get(adminB, `${BASE}/connections/${connA}`));
    const unknown = stable(await get(adminB, `${BASE}/connections/${uuidv7()}`));
    const malformed = stable(await get(adminB, `${BASE}/connections/not-a-uuid`));
    expect(forB.status).toBe(404);
    expect(forB).toEqual(unknown);
    expect(forB.body).toEqual(malformed.body);
    problem(await post(adminB, `${BASE}/connections/${connA}/pause`), 'not_found');
    problem(await get(adminB, `${BASE}/connections/${connA}/templates`), 'not_found');
    problem(await get(adminB, `${BASE}/connections/${connA}/checklist`), 'not_found');
    const reqA = ok(await get(admin, `${BASE}/requests`), 200).data[0].id;
    const reqForB = stable(await get(adminB, `${BASE}/requests/${reqA}`));
    expect(reqForB).toEqual(stable(await get(adminB, `${BASE}/requests/${uuidv7()}`)));
    expect(
      ok(await get(adminB, `${BASE}/requests`), 200).data.every((r: Json) => r.connection_id !== connA),
    ).toBe(true);
    // nothing changed for A
    expect(await statusOf()).toBe('active');
  });

  it('a viewer cannot pause (403)', async () => {
    problem(await post(viewer, `${BASE}/connections/${connA}/pause`), 'forbidden');
  });

  it('M15-S8: the Gallabox region is saved and read back, and the next Gallabox call carries x-region: AE', async () => {
    const patch = (cookie: string, id: string, body: unknown) =>
      call(api, 'PATCH', cookie, `${BASE}/connections/${id}`, body);
    expect(ok(await get(viewer, `${BASE}/connections/${connA}`), 200).region).toBe('default');
    // another tenant's connection answers 404 as an unknown one, and nothing changes for A
    expect(stable(await patch(adminB, connA, { region: 'ae' }))).toEqual(
      stable(await patch(adminB, uuidv7(), { region: 'ae' })),
    );
    problem(await patch(adminB, connA, { region: 'ae' }), 'not_found');
    problem(await patch(viewer, connA, { region: 'ae' }), 'forbidden');
    expect(ok(await get(admin, `${BASE}/connections/${connA}`), 200).region).toBe('default');

    const saved = ok(await patch(admin, connA, { region: 'ae' }), 200);
    validate('WhatsAppConnection', saved);
    expect(saved).toMatchObject({ id: connA, region: 'ae' });
    expect(ok(await get(viewer, `${BASE}/connections`), 200).data[0].region).toBe('ae');
    validate('WhatsAppConnectionDetail', ok(await get(viewer, `${BASE}/connections/${connA}`), 200));
    const from = fake.requests.length;
    expect(await run('rotate-token')).toMatchObject({ kind: 'rotate', status: 'done' });
    const calls = fake.requests.slice(from);
    expect(calls.length).toBeGreaterThan(0);
    for (const r of calls) expect(r.headers['x-region']).toBe('AE');
    // the key pair is never in the answer; back to the standard servers for the tests below
    expect(JSON.stringify(saved)).not.toContain(FAKE_KEY);
    expect(ok(await patch(admin, connA, { region: 'default' }), 200).region).toBe('default');
  });
});

describe('the checklist (PADR-081 item 9)', () => {
  it('ten items, none confirmed; confirm records who and when; withdraw removes it; complete when all are confirmed', async () => {
    const first = ok(await get(viewer, `${BASE}/connections/${connA}/checklist`), 200);
    validate('WhatsAppChecklist', first);
    expect(first.items).toHaveLength(10);
    expect(first.complete).toBe(false);
    const c = ok(await put(admin, `${BASE}/connections/${connA}/checklist/bots`, { confirmed: true }), 200);
    const bots = c.items.find((i: Json) => i.item === 'bots');
    expect(bots).toMatchObject({ confirmed: true });
    expect(bots.confirmed_by).toMatch(/^[0-9a-f-]{36}$/);
    expect(bots.confirmed_at).toBe(clock.now().toISOString());
    const w = ok(await put(admin, `${BASE}/connections/${connA}/checklist/bots`, { confirmed: false }), 200);
    expect(w.items.find((i: Json) => i.item === 'bots').confirmed).toBe(false);
    let last: Json;
    for (const i of first.items as Json[])
      last = ok(
        await put(admin, `${BASE}/connections/${connA}/checklist/${i.item}`, { confirmed: true }),
        200,
      );
    expect(last.complete).toBe(true);
    expect(ok(await get(viewer, `${BASE}/connections/${connA}`), 200).checklist_complete).toBe(true);
  });

  it('an unknown item is 404; a viewer cannot confirm; tenant B cannot confirm A’s item', async () => {
    problem(
      await put(admin, `${BASE}/connections/${connA}/checklist/not_an_item`, { confirmed: true }),
      'not_found',
    );
    problem(
      await put(viewer, `${BASE}/connections/${connA}/checklist/bots`, { confirmed: true }),
      'forbidden',
    );
    problem(
      await put(adminB, `${BASE}/connections/${connA}/checklist/bots`, { confirmed: false }),
      'not_found',
    );
    expect(ok(await get(admin, `${BASE}/connections/${connA}/checklist`), 200).complete).toBe(true);
  });
});

describe('which connection sends for a Location', () => {
  it('set, list, unset; the send path then finds no connection there', async () => {
    const loc = A.locationIds[0] as string;
    const set = ok(await put(admin, `${BASE}/locations/${loc}`, { connection_id: connA }), 200);
    validate('WhatsAppLocationLink', set);
    expect(set).toMatchObject({ location_id: loc, connection_id: connA });
    // setting again is fine (one row per Location)
    ok(await put(admin, `${BASE}/locations/${loc}`, { connection_id: connA }), 200);
    const list = ok(await get(viewer, `${BASE}/locations`), 200);
    validate('WhatsAppLocationLinkList', list);
    expect(list.data).toEqual([expect.objectContaining({ location_id: loc, connection_id: connA })]);
    expect(ok(await get(viewer, `${BASE}/connections/${connA}`), 200).location_ids).toEqual([loc]);
    const unset = ok(await del(admin, `${BASE}/locations/${loc}`), 200);
    expect(unset).toMatchObject({ location_id: loc, connection_id: null });
    expect(ok(await get(viewer, `${BASE}/locations`), 200).data).toEqual([]);
    ok(await put(admin, `${BASE}/locations/${loc}`, { connection_id: connA }), 200);
  });

  it("another tenant's Location or connection answers 404; nothing is written", async () => {
    problem(await put(admin, `${BASE}/locations/${B.locationIds[0]}`, { connection_id: connA }), 'not_found');
    problem(
      await put(adminB, `${BASE}/locations/${B.locationIds[0]}`, { connection_id: connA }),
      'not_found',
    );
    problem(await del(adminB, `${BASE}/locations/${A.locationIds[0]}`), 'not_found');
    expect(ok(await get(adminB, `${BASE}/locations`), 200).data).toEqual([]);
    expect(ok(await get(admin, `${BASE}/locations`), 200).data).toHaveLength(1);
  });
});

describe('templates: effective category, why blocked, waiting sends; staff set the platform category', () => {
  let awaiting: string;
  it('lists each template with categories, status, blocked reason and the count of waiting sends and Bookings', async () => {
    const ids = await t.db.withTenant(A.tenantId, async (tx) => {
      const ok1 = await registerTemplate(
        tx,
        {
          connection_id: connA,
          template_name: 'visit_reminder',
          language: 'en',
          meta_category: 'UTILITY',
          meta_status: 'APPROVED',
          platform_category: 'transactional',
        },
        clock,
      );
      const recat = await registerTemplate(
        tx,
        {
          connection_id: connA,
          template_name: 'visit_followup',
          language: 'en',
          meta_category: 'MARKETING',
          meta_status: 'APPROVED',
          platform_category: 'transactional',
        },
        clock,
      );
      const wait = await registerTemplate(
        tx,
        {
          connection_id: connA,
          template_name: 'new_from_provider',
          language: 'en',
          meta_category: 'MARKETING',
          meta_status: 'DISABLED',
          platform_category: 'marketing',
          awaiting_platform_category: true,
        },
        clock,
      );
      // two queued sends of the re-categorized template for one Booking, one already sent
      const booking = uuidv7();
      for (const status of ['queued', 'pending', 'accepted'] as const)
        await tx.db
          .insertInto('inbound.message_attempt')
          .values({
            id: uuidv7(),
            connection_id: connA,
            booking_id: booking,
            template_id: recat,
            category: 'transactional',
            status,
            recipient_hash: '0'.repeat(32),
            created_at: clock.now(),
            updated_at: clock.now(),
          })
          .execute();
      return { ok: ok1, recat, wait };
    });
    awaiting = ids.wait;
    const list = ok(await get(viewer, `${BASE}/connections/${connA}/templates`), 200);
    validate('WhatsAppTemplateList', list);
    const by = new Map(list.data.map((x: Json) => [x.name, x]));
    expect(by.get('visit_reminder')).toMatchObject({
      sendable: true,
      blocked_reason: null,
      effective_category: 'transactional',
      provider_category: 'UTILITY',
      open_sends: 0,
    });
    expect(by.get('visit_followup')).toMatchObject({
      sendable: false,
      blocked_reason: 'recategorized_to_marketing',
      platform_category: 'transactional',
      provider_category: 'MARKETING',
      effective_category: 'marketing',
      open_sends: 2,
      affected_bookings: 1,
    });
    expect(by.get('new_from_provider')).toMatchObject({
      sendable: false,
      blocked_reason: 'awaiting_platform_category',
      awaiting_platform_category: true,
      status: 'DISABLED',
    });
  });

  it("M15-TPL-E: staff change the category of a settled template at any time; Meta's MARKETING still wins", async () => {
    const list = ok(await get(admin, `${BASE}/connections/${connA}/templates`), 200);
    const known = list.data.find((x: Json) => x.name === 'visit_followup'); // APPROVED, MARKETING at Meta, not waiting
    expect(known).toMatchObject({ awaiting_platform_category: false, platform_category: 'transactional' });
    const toMarketing = ok(
      await post(admin, `${BASE}/templates/${known.id}/platform-category`, {
        platform_category: 'marketing',
      }),
      200,
    );
    validate('WhatsAppTemplate', toMarketing);
    expect(toMarketing).toMatchObject({
      platform_category: 'marketing',
      effective_category: 'marketing',
      sendable: true,
      blocked_reason: null,
    });
    // back to transactional: the effective category stays Meta's stricter one, so it is held, never sent as transactional
    const back = ok(
      await post(admin, `${BASE}/templates/${known.id}/platform-category`, {
        platform_category: 'transactional',
      }),
      200,
    );
    expect(back).toMatchObject({
      platform_category: 'transactional',
      provider_category: 'MARKETING',
      effective_category: 'marketing',
      sendable: false,
      blocked_reason: 'recategorized_to_marketing',
    });
    const audited = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select(['action'])
        .where('entity_id', '=', known.id)
        .where('action', '=', 'integration.whatsapp.template_category_set')
        .execute(),
    );
    expect(audited).toHaveLength(2);
  });

  it('M15-TPL-E: on a settled template, a caller without integrations.manage is refused and another business gets 404', async () => {
    const list = ok(await get(admin, `${BASE}/connections/${connA}/templates`), 200);
    const known = list.data.find((x: Json) => x.name === 'visit_reminder'); // UTILITY, transactional, not waiting
    problem(
      await post(viewer, `${BASE}/templates/${known.id}/platform-category`, {
        platform_category: 'marketing',
      }),
      'forbidden',
    );
    problem(
      await post(adminB, `${BASE}/templates/${known.id}/platform-category`, {
        platform_category: 'marketing',
      }),
      'not_found',
    );
    const after = ok(await get(admin, `${BASE}/connections/${connA}/templates`), 200);
    expect(after.data.find((x: Json) => x.id === known.id)).toMatchObject({
      platform_category: 'transactional',
      effective_category: 'transactional',
    });
    // the negative control: tenant B has its own connection and template, and may change it (so 404 above is not "B sees nothing")
    const conn = await t.db.withConnector(B.tenantId, async (tx) =>
      createWhatsAppConnection(tx, {
        routeId: await connectRoute(tx, 'gallabox', 'digest-tpl-e-b'),
        phoneNumberId: 'pn_tpl_e_b',
        displayPhone: '+971500000077',
        wabaId: 'waba_tpl_e_b',
      }),
    );
    const id = await t.db.withTenant(B.tenantId, (tx) =>
      registerTemplate(
        tx,
        {
          connection_id: conn,
          template_name: 'b_visit_notice',
          language: 'en',
          meta_category: 'UTILITY',
          meta_status: 'APPROVED',
          platform_category: 'transactional',
        },
        clock,
      ),
    );
    const own = { id };
    expect(
      ok(
        await post(adminB, `${BASE}/templates/${own.id}/platform-category`, {
          platform_category: 'marketing',
        }),
        200,
      ),
    ).toMatchObject({ platform_category: 'marketing', effective_category: 'marketing' });
    // and A cannot touch B's
    problem(
      await post(admin, `${BASE}/templates/${own.id}/platform-category`, {
        platform_category: 'transactional',
      }),
      'not_found',
    );
  });

  it('setting the platform category clears awaiting_platform_category (the next sync writes the real status)', async () => {
    problem(
      await post(viewer, `${BASE}/templates/${awaiting}/platform-category`, {
        platform_category: 'transactional',
      }),
      'forbidden',
    );
    problem(
      await post(adminB, `${BASE}/templates/${awaiting}/platform-category`, {
        platform_category: 'transactional',
      }),
      'not_found',
    );
    const r = ok(
      await post(admin, `${BASE}/templates/${awaiting}/platform-category`, {
        platform_category: 'transactional',
      }),
      200,
    );
    validate('WhatsAppTemplate', r);
    expect(r).toMatchObject({ awaiting_platform_category: false, platform_category: 'transactional' });
    // still not sendable until the provider's status is read: never sendable by staff's word alone
    expect(r).toMatchObject({ sendable: false, blocked_reason: 'not_approved' });
    const row = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.whatsapp_template')
        .select(['awaiting_platform_category', 'platform_category'])
        .where('id', '=', awaiting)
        .executeTakeFirstOrThrow(),
    );
    expect(row).toEqual({ awaiting_platform_category: false, platform_category: 'transactional' });
  });
});

describe('contact-time: windows per Location, the tenant default, a Contact’s preference', () => {
  it('defaults: any time, and morning, afternoon and evening at every Location', async () => {
    const c = ok(await get(viewer, `${BASE}/contact-time`), 200);
    validate('WhatsAppContactTime', c);
    expect(c.default_preference).toBe('any');
    expect(c.locations[0].windows).toEqual({
      morning: { start_minute: 540, end_minute: 720 },
      afternoon: { start_minute: 720, end_minute: 1020 },
      evening: { start_minute: 1020, end_minute: 1200 },
    });
  });

  it('the tenant default and the windows are bounded and need integrations.manage', async () => {
    const loc = A.locationIds[0] as string;
    problem(await put(viewer, `${BASE}/contact-time/default`, { preference: 'morning' }), 'forbidden');
    const d = ok(await put(admin, `${BASE}/contact-time/default`, { preference: 'morning' }), 200);
    expect(d.default_preference).toBe('morning');
    refused(
      await put(admin, `${BASE}/contact-time/locations/${loc}`, {
        morning: { start_minute: 120, end_minute: 600 },
      }),
      'out_of_bounds',
    );
    refused(
      await put(admin, `${BASE}/contact-time/locations/${loc}`, {
        evening: { start_minute: 1100, end_minute: 1130 },
      }),
      'out_of_bounds',
    );
    const w = ok(
      await put(admin, `${BASE}/contact-time/locations/${loc}`, {
        morning: { start_minute: 480, end_minute: 660 },
      }),
      200,
    );
    validate('WhatsAppLocationContactTime', w);
    expect(w.windows.morning).toEqual({ start_minute: 480, end_minute: 660 });
    expect(w.windows.evening).toEqual({ start_minute: 1020, end_minute: 1200 });
    problem(
      await put(adminB, `${BASE}/contact-time/locations/${loc}`, {
        morning: { start_minute: 480, end_minute: 660 },
      }),
      'not_found',
    );
    // tenant B keeps its own default
    expect(ok(await get(adminB, `${BASE}/contact-time`), 200).default_preference).toBe('any');
  });

  it("a Contact's preference: null follows the default; set; another tenant's Contact is 404", async () => {
    const created = ok(
      await post(admin, '/v1/contacts', { name: 'Rana Synthetic', location_id: A.locationIds[0] }),
      201,
    );
    const path = `/v1/contacts/${created.id}/contact-time`;
    const first = ok(await get(viewer, path), 200);
    validate('ContactTimePreference', first);
    expect(first).toMatchObject({ preference: null, effective: 'morning' });
    problem(await put(viewer, path, { preference: 'evening' }), 'forbidden');
    const set = ok(await put(admin, path, { preference: 'evening' }), 200);
    expect(set).toMatchObject({ preference: 'evening', effective: 'evening' });
    expect(ok(await get(viewer, path), 200).preference).toBe('evening');
    problem(await get(adminB, path), 'not_found');
    problem(await put(adminB, path, { preference: 'any' }), 'not_found');
    const cleared = ok(await put(admin, path, { preference: null }), 200);
    expect(cleared).toMatchObject({ preference: null, effective: 'morning' });
  });
});

describe('remove', () => {
  it('remove: done; the connection is removed, its Locations unset, its secret deleted, the webhook gone', async () => {
    const q = ok(await post(admin, `${BASE}/connections/${connA}/remove`), 202);
    await drain();
    expect(ok(await get(admin, `${BASE}/requests/${q.id}`), 200)).toMatchObject({
      status: 'done',
      kind: 'remove',
    });
    expect(ok(await get(admin, `${BASE}/connections/${connA}`), 200).status).toBe('removed');
    expect(ok(await get(admin, `${BASE}/connections`), 200).data).toEqual([]);
    expect(ok(await get(admin, `${BASE}/locations`), 200).data).toEqual([]);
    expect(fake.webhooks.size).toBe(0);
    expect(secrets.live.size).toBe(0);
    // a removed connection takes no more requests
    problem(await post(admin, `${BASE}/connections/${connA}/pause`), 'not_found');
  });

  it('after everything, still no key or secret in any row or log line', async () => {
    expect(await scan([FAKE_KEY, FAKE_SECRET])).toEqual({});
    for (const line of logs) {
      expect(line).not.toContain(FAKE_KEY);
      expect(line).not.toContain(FAKE_SECRET);
    }
  });
});

// ---- review fixes (M4-10 migration review and isolation audit) -----------------------------------------------------

describe('review: contact-time windows never overlap', () => {
  it('a window that would overlap its neighbour is refused windows_overlap; touching is fine', async () => {
    const loc = A.locationIds[0] as string;
    const now = ok(await get(admin, `${BASE}/contact-time`), 200).locations.find(
      (l: Json) => l.location_id === loc,
    ).windows;
    // morning up to 13:00 runs into the afternoon (12:00 by default)
    refused(
      await put(admin, `${BASE}/contact-time/locations/${loc}`, {
        morning: { start_minute: 540, end_minute: 780 },
      }),
      'windows_overlap',
    );
    // both moved together so they only touch: allowed
    ok(
      await put(admin, `${BASE}/contact-time/locations/${loc}`, {
        morning: { start_minute: 540, end_minute: 780 },
        afternoon: { start_minute: 780, end_minute: 1020 },
      }),
      200,
    );
    // the refused write changed nothing before it
    expect(now.evening).toEqual({ start_minute: 1020, end_minute: 1200 });
  });
});

describe('review: the platform category of a waiting template, set by two staff at once', () => {
  it('M15-TPL-E: two simultaneous posts both apply, one after the other (the row is locked); the flag is cleared', async () => {
    for (let round = 0; round < 3; round++) {
      const tid = await t.db.withTenant(A.tenantId, (tx) =>
        registerTemplate(
          tx,
          {
            connection_id: connA,
            template_name: `race_template_${round}`,
            language: 'en',
            meta_category: 'MARKETING',
            meta_status: 'DISABLED',
            platform_category: 'marketing',
            awaiting_platform_category: true,
          },
          clock,
        ),
      );
      const [x, y] = await Promise.all([
        post(admin, `${BASE}/templates/${tid}/platform-category`, { platform_category: 'transactional' }),
        post(admin, `${BASE}/templates/${tid}/platform-category`, { platform_category: 'marketing' }),
      ]);
      expect([x.status, y.status], `${x.body} ${y.body}`).toEqual([200, 200]);
      const row = await t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .selectFrom('inbound.whatsapp_template')
          .select(['awaiting_platform_category', 'platform_category', 'effective_category'])
          .where('id', '=', tid)
          .executeTakeFirstOrThrow(),
      );
      expect(row.awaiting_platform_category).toBe(false);
      expect(['transactional', 'marketing']).toContain(row.platform_category);
      expect(row.effective_category).toBe('marketing'); // Meta's MARKETING wins either way
    }
  });

  it('M15-TPL-E: the database lets the app relabel a categorized template (the stricter category still wins) and refuses setting the flag back', async () => {
    const id = await t.db.withTenant(A.tenantId, (tx) =>
      registerTemplate(
        tx,
        {
          connection_id: connA,
          template_name: 'known_template',
          language: 'en',
          meta_category: 'UTILITY',
          meta_status: 'APPROVED',
          platform_category: 'marketing',
        },
        clock,
      ),
    );
    const relabelled = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .updateTable('inbound.whatsapp_template')
        .set({ platform_category: 'transactional' })
        .where('id', '=', id)
        .returning(['platform_category', 'effective_category'])
        .executeTakeFirstOrThrow(),
    );
    expect(relabelled).toEqual({ platform_category: 'transactional', effective_category: 'transactional' });
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .updateTable('inbound.whatsapp_template')
          .set({ awaiting_platform_category: true })
          .where('id', '=', id)
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('review: requests whose item can no longer run, and a requester who lost the right', () => {
  let poolB: WorkerPool;
  const member = async (perms: string[]) => {
    const m = await addStaffMember(t.db, keys, {
      tenantId: A.tenantId,
      email: `rev-${++seq}@example.invalid`,
    });
    return {
      id: m.membershipId,
      cookie: await makeSession(t.db, A.tenantId, m.membershipId, clock.now(), perms),
    };
  };
  const pg = () => t.raw('postgres');

  it('a connect whose requester was removed: the item is dropped, the sweep fails the request and removes the secret', async () => {
    poolB = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-settings-b', concurrency: 2 });
    const m = await member(['integrations.view', 'integrations.manage']);
    const before = new Set(secrets.live);
    const q = ok(
      await post(m.cookie, `${BASE}/connections`, connectBody({ channel_id: 'chan-sweep-1' })),
      202,
    );
    const ref = [...secrets.live].find((r) => !before.has(r));
    expect(ref).toBeDefined();
    // the Membership is removed before the worker runs
    await (await pg()).query(
      "update iam.membership set status = 'removed', removed_at = now() where tenant_id = $1 and id = $2",
      [A.tenantId, m.id],
    );
    await drain();
    expect(ok(await get(admin, `${BASE}/requests/${q.id}`), 200).status).toBe('pending');
    const item = await (await pg()).query(
      'select state from platform.work_item where tenant_id = $1 and ref_id = $2',
      [A.tenantId, q.id],
    );
    expect(item.rows[0]?.state).toBe('dropped');
    clock.advance(3_600_000 + 1000);
    for (let i = 0; i < 4; i++) if ((await poolB.runOnce()).length === 0) break;
    // an hour later the earlier sessions have gone idle: the admin signs in again
    admin = await caller(A.tenantId, ['integrations.view', 'integrations.manage'], 'admin-again');
    expect(ok(await get(admin, `${BASE}/requests/${q.id}`), 200)).toMatchObject({
      status: 'failed',
      error_code: 'provider_failed',
    });
    expect(secrets.live.has(ref as string)).toBe(false);
    const row = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.connection_request')
        .select('secret_ref')
        .where('id', '=', q.id)
        .executeTakeFirstOrThrow(),
    );
    expect(row.secret_ref).toBeNull();
  });

  it('a requester who lost integrations.manage before the worker ran: failed not_found, the connection untouched', async () => {
    const live = await connect(admin);
    expect(live.status).toBe('done');
    const m = await member(['integrations.view', 'integrations.manage']);
    const q = ok(await post(m.cookie, `${BASE}/connections/${live.connection_id}/pause`), 202);
    await (await pg()).query('delete from iam.role_assignment where tenant_id = $1 and membership_id = $2', [
      A.tenantId,
      m.id,
    ]);
    await drain();
    expect(ok(await get(admin, `${BASE}/requests/${q.id}`), 200)).toMatchObject({
      status: 'failed',
      error_code: 'not_found',
    });
    expect(ok(await get(admin, `${BASE}/connections/${live.connection_id}`), 200).status).toBe('active');
    // tidy up: this connection is removed so the fake's channel is free again
    ok(await post(admin, `${BASE}/connections/${live.connection_id}/remove`), 202);
    await drain();
  });

  it('crm_app can only clear a request: the secret reference never set again, an ended request never reopened', async () => {
    const q = ok(await get(admin, `${BASE}/requests`), 200).data[0];
    expect(q.status).not.toBe('pending');
    for (const set of [
      { secret_ref: 'sec_gallabox_keys_00000000000000000000000000000000' },
      { status: 'pending' as const },
    ])
      await expect(
        t.db.withTenant(A.tenantId, (tx) =>
          tx.db.updateTable('inbound.connection_request').set(set).where('id', '=', q.id).execute(),
        ),
      ).rejects.toMatchObject({ code: '23514' });
  });
});
