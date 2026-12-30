// M4 independent review, third batch: the REAL compositions end to end. `composeApi` (as main.ts builds it) and
// `composeWorkerRuntime` (as worker.ts builds it) run together on real PostgreSQL with a park key, a public base URL and
// the development secret store; the provider is the local Gallabox fake (test/support/gallabox-fake.ts) for the
// connection made over HTTP, and the simulator for a second connection. Nothing leaves the machine.
//
// Criteria (one describe each):
//   M6  an HTTP connect reaches `done` through the worker, and an inbound webhook reaches the inbox;
//   M1  status webhooks of our own send move it forward only (sent, delivered, read; a late `sent` and a duplicate
//       change nothing); an unknown id and another tenant's attempt id are parked;
//   M12-02d  a status webhook during maintenance is kept, answered as always, and applied once when the maintenance ends;
//   H1  two Locations with two connections: each patient lands in the Location of the connection they wrote to, and a
//       staff reply from that thread is accepted (never `no_connection`);
//   M2  a STOP is mirrored to the provider's flags (marketing off, messages still on), best effort;
//   M4  a dead silence chain is armed again by `ensureMessagingChecks`;
//   H4  without the webhook receiver (no park key) connect answers 503; the start-up warnings name what is missing;
//   M5  a worker without the connection dependencies keeps the key pair while attempts remain, then fails loudly.
// Synthetic data only (phone range 97150000xxxx, example hosts).

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { sendRecipientKey } from '../src/app/send-ports.ts';
import { messagingConfigWarnings } from '../src/app/template-ports.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type Config, loadConfig } from '../src/platform/config/index.ts';
import { Database } from '../src/platform/db/index.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { setChatLeads } from '../src/platform/messaging/chat-leads.ts';
import {
  CONNECTION_REQUEST_KIND,
  connectGallabox,
  createConnectionRequest,
  createSimulatedChannel,
  ensureMessagingChecks,
  MESSAGING_SILENCE_KIND,
  type MessagingChannel,
} from '../src/platform/messaging/index.ts';
import { recipientHash } from '../src/platform/messaging/send.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { LocalFileSecretStore, type SecretRef } from '../src/platform/secrets/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type Captured, capture, makeSession, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const BASE_URL = 'https://crm.example.test';
const FINGERPRINT_KEY = Buffer.alloc(32, 7).toString('base64');
/**
 * The keyed hash the send path stores for a phone recipient (the same derivation as the API's). Keyed per business since
 * M12-06b-F2: business A's code, also where a test puts it into B's rows (then only row level security keeps it from matching).
 */
const recipientHashOf = (digits: string, tenantId: string = A.tenantId): string =>
  recipientHash(
    { kind: 'phone', digits },
    sendRecipientKey(Buffer.from(FINGERPRINT_KEY, 'base64')) as string,
    tenantId,
  );
const PARK_KEY = 'park-key-synthetic-'.padEnd(48, 'x');
const WA = '/v1/integrations/whatsapp';
const PERMS = [
  'integrations.view',
  'integrations.manage',
  'conversations.view',
  'conversations.manage',
  'contacts.view',
  'contacts.manage',
  'locations.view',
];

const clock = new TestClock('2026-11-22T06:00:00Z');
let t: TestDb;
let fake: GallaboxFake;
let keys: IdentityKeys;
let secretsDir: string;
let secrets: LocalFileSecretStore;
let server: ApiServer;
let base = '';
let worker: Runtime;
let poolA: WorkerPool;
let poolB: WorkerPool;
let A: Tenant;
let B: Tenant;
let admin = '';
let adminB = '';
const logs: string[] = [];
const logger = createLogger({
  clock,
  destination: {
    write: (line: string) => {
      logs.push(line);
      return true;
    },
  } as never,
});

const configWith = (env: Record<string, string | undefined>): Config => {
  // one fingerprint root key for the API and the worker: the recipient hash key is derived from it, so a test can make
  // the same keyed hash the send path stores
  const e = {
    ...process.env,
    CRM_HTTP_PORT: '0',
    CRM_ERASURE_FINGERPRINT_KEY: FINGERPRINT_KEY,
    ...env,
  } as NodeJS.ProcessEnv;
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete e[k];
  return loadConfig(e);
};

let seq = 0;
async function session(tenant: Tenant, label: string): Promise<string> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `${label}-${++seq}@example.invalid`,
  });
  return makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), PERMS);
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  keys = testKeys();
  fake = new GallaboxFake();
  await fake.start();
  secretsDir = mkdtempSync(join(tmpdir(), 'crm-m4-secrets-'));
  secrets = new LocalFileSecretStore(secretsDir, { NODE_ENV: 'test' });
  const config = configWith({ CRM_WEBHOOK_PARK_KEY: PARK_KEY, CRM_PUBLIC_BASE_URL: BASE_URL });
  const log = logger.with({ tenantId: 'platform', correlationId: 'test' });
  server = composeApi({ db: t.db, config, log, logger, clock, secrets }).server;
  base = `http://127.0.0.1:${await server.listen()}`;
  worker = composeWorkerRuntime({ config, db: t.db, clock, logger, secrets, gallaboxBaseUrl: fake.baseUrl });
  poolA = new WorkerPool(t.db, worker.registry, clock, { pool: 'a', workerId: 'comp-a', concurrency: 2 });
  poolB = new WorkerPool(t.db, worker.registry, clock, { pool: 'b', workerId: 'comp-b', concurrency: 2 });
  A = await makeTenant(t.db, 'Composition A', 'AE');
  B = await makeTenant(t.db, 'Composition B', 'AE');
  // "make leads from new WhatsApp chats" (on by default since M15-S7-4) off: this file is about something else
  for (const tn of [A, B]) await t.db.withTenant(tn.tenantId, (tx) => setChatLeads(tx, clock, false, null));
  admin = await session(A, 'admin');
  adminB = await session(B, 'adminb');
}, 120_000);
afterAll(async () => {
  await server?.shutdown();
  await fake?.stop();
  await t?.dispose();
  if (secretsDir) rmSync(secretsDir, { recursive: true, force: true });
});

const call = (cookie: string, method: string, path: string, body?: unknown): Promise<Captured> =>
  capture(`${base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const ok = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return JSON.parse(c.body);
};
const hook = (token: string, body: unknown) =>
  capture(`${base}/webhooks/gallabox/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const drain = async (pools: ('a' | 'b')[] = ['a', 'b']) => {
  for (let i = 0; i < 10; i++) {
    let n = 0;
    for (const p of pools) n += (await (p === 'a' ? poolA : poolB).runOnce()).length;
    if (n === 0) return;
  }
};
let msgSeq = 0;
const inbound = (digits: string, text: string, ids = { account: FAKE_ACCOUNT, channel: FAKE_CHANNEL }) => ({
  id: `wamid.synthetic-comp-${++msgSeq}-${randomBytes(4).toString('hex')}`,
  accountId: ids.account,
  channelId: ids.channel,
  whatsapp: { from: digits, type: 'text', text: { body: text }, time: clock.now().toISOString() },
});
const statusEvent = (id: string, status: string, digits: string) => ({
  id,
  status,
  timestamp: String(Math.floor(clock.now().getTime() / 1000)),
  recipient_id: digits,
});
const parked = () =>
  t.db.withRouter(
    async (tx) => (await tx.db.selectFrom('inbound.parked_notification').select('id').execute()).length,
  );
const tokenOf = (url: string) => url.slice(url.lastIndexOf('/') + 1);

const PATIENT_1 = '971500000101';
const PATIENT_2 = '971500000102';
let conn1 = '';
let token1 = '';
let thread1 = '';
let loc2 = '';

describe('M6: the API and worker compositions together', () => {
  it('an HTTP connect reaches done, the Location is mapped, and an inbound webhook reaches the inbox', async () => {
    const q = ok(
      await call(admin, 'POST', `${WA}/connections`, {
        account_id: FAKE_ACCOUNT,
        channel_id: FAKE_CHANNEL,
        api_key: FAKE_KEY,
        api_secret: FAKE_SECRET,
        display_phone: '+971 4 000 0001',
      }),
      202,
    );
    await drain(['a']);
    const done = ok(await call(admin, 'GET', `${WA}/requests/${q.id}`), 200);
    expect(done).toMatchObject({ status: 'done', error_code: null });
    conn1 = done.connection_id;
    const hookUrl = [...fake.webhooks.values()][0]?.requestUrl as string;
    expect(hookUrl.startsWith(`${BASE_URL}/webhooks/gallabox/`)).toBe(true);
    token1 = tokenOf(hookUrl);
    ok(await call(admin, 'PUT', `${WA}/locations/${A.locationIds[0]}`, { connection_id: conn1 }), 200);

    expect((await hook(token1, inbound(PATIENT_1, 'Hello, is Tuesday free?'))).status).toBe(200);
    expect(ok(await call(admin, 'GET', '/v1/conversations'), 200).data).toEqual([]); // not before the worker ran
    await drain(['b']);
    const list = ok(await call(admin, 'GET', '/v1/conversations'), 200).data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ location_id: A.locationIds[0], window_open: true });
    thread1 = list[0].id;
  });
});

describe('M1: delivery status webhooks of our own send', () => {
  let providerId = '';
  const status = async () =>
    ok(await call(admin, 'GET', `/v1/conversations/${thread1}/messages?order=oldest`), 200).data.find(
      (m: Json) => m.direction === 'outbound',
    )?.delivery_status;

  it('sent, delivered and read arrive by webhook and move the reply forward', async () => {
    ok(
      await call(admin, 'POST', `/v1/conversations/${thread1}/reply`, { text: 'Yes, Tuesday at ten.' }),
      202,
    );
    await drain(['a']);
    expect(fake.messages.size).toBe(1);
    providerId = [...fake.messages.keys()][0] as string;
    expect(await status()).toBe('accepted');
    for (const s of ['sent', 'delivered', 'read']) {
      expect((await hook(token1, statusEvent(providerId, s, PATIENT_1))).status).toBe(200);
      expect(await status()).toBe(s);
    }
  });

  it('a late sent after read and a duplicate read change nothing', async () => {
    const before = await parked();
    expect((await hook(token1, statusEvent(providerId, 'sent', PATIENT_1))).status).toBe(200);
    expect((await hook(token1, statusEvent(providerId, 'read', PATIENT_1))).status).toBe(200);
    expect(await status()).toBe('read');
    expect(await parked()).toBe(before); // our own message: accepted, not parked
  });

  it('an unknown id, another recipient and another tenant’s attempt id are parked; nothing changes', async () => {
    // tenant B's own attempt with a provider id
    const sim = createSimulatedChannel({ clock });
    const connB = await connectGallabox(
      {
        db: t.db,
        secrets,
        clock,
        registry: worker.registry,
        callbackBase: BASE_URL,
        channelFromCredentials: () => sim.channel,
        openChannel: () => sim.channel,
      },
      B.tenantId,
      {
        accountId: 'acct-comp-b',
        channelId: 'chan-comp-b',
        apiKey: 'comp-b-key-synthetic',
        apiSecret: 'comp-b-secret-synthetic',
        displayPhone: '+971 4 000 0002',
      },
    );
    const bId = `wamid-b-${randomBytes(4).toString('hex')}`;
    await t.db.withTenant(B.tenantId, (tx) =>
      tx.db
        .insertInto('inbound.message_attempt')
        .values({
          id: uuidv7(),
          connection_id: connB.id,
          category: 'reply',
          status: 'accepted',
          provider_message_id: bId,
          // the REAL keyed hash of the same recipient: only row level security can keep it from matching
          recipient_hash: recipientHashOf(PATIENT_1),
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute(),
    );
    const before = await parked();
    for (const ev of [
      statusEvent(`wamid-unknown-${randomBytes(4).toString('hex')}`, 'delivered', PATIENT_1),
      statusEvent(bId, 'read', PATIENT_1),
      statusEvent(providerId, 'failed', '971500000999'), // our id, another recipient: not ours to trust
    ])
      expect((await hook(token1, ev)).status).toBe(200);
    expect(await parked()).toBe(before + 3);
    expect(await status()).toBe('read');
    const bRow = await t.db.withTenant(B.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.message_attempt')
        .select('status')
        .where('provider_message_id', '=', bId)
        .executeTakeFirstOrThrow(),
    );
    expect(bRow.status).toBe('accepted');
    // a parked status event is logged at info, never with an id or a number
    const parkedLines = logs.filter((l) => l.includes('inbound.webhook_parked'));
    expect(parkedLines.some((l) => l.includes('"level":"info"') || l.includes('"level":30'))).toBe(true);
    for (const l of logs) for (const n of [PATIENT_1, providerId, bId]) expect(l).not.toContain(n);
  });
});

describe('M12-02d: a delivery status that arrives while the clinic is in maintenance', () => {
  const OPS = { reason: 'upgrade', operator: 'ops.handle', ticket: 'OPS-1202' };
  const command = () => ({ tenantId: A.tenantId, ...OPS, clock, registry: worker.registry });
  const attempt = async (): Promise<{ id: string; providerId: string }> => {
    const [id, providerId] = [uuidv7(), `wamid-freeze-${randomBytes(4).toString('hex')}`];
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('inbound.message_attempt')
        .values({
          id,
          connection_id: conn1,
          location_id: A.locationIds[0] as string,
          category: 'transactional',
          status: 'sent',
          provider_message_id: providerId,
          recipient_hash: recipientHashOf(PATIENT_1),
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute(),
    );
    return { id, providerId };
  };
  const state = async (id: string) =>
    t.db.withTenant(A.tenantId, async (tx) => ({
      status: (
        await tx.db
          .selectFrom('inbound.message_attempt')
          .select('status')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).status,
      tasks: (
        await tx.db
          .selectFrom('task.task')
          .select('id')
          .where('execution_key', '=', `message_failed:${id}`)
          .execute()
      ).length,
    }));
  const held = async (tenantId: string) =>
    t.db.withTenant(tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.inbox')
        .select(['payload', 'processed'])
        .where('event_type', '=', 'delivery_notice')
        .execute(),
    );

  it('a failed one is kept without a number, changes nothing, and makes one Task when the maintenance ends', async () => {
    const [failed, arrived] = [await attempt(), await attempt()];
    await startMaintenance(t.db, command());
    const parkedBefore = await parked();
    for (let i = 0; i < 2; i++)
      expect((await hook(token1, statusEvent(failed.providerId, 'failed', PATIENT_1))).status).toBe(200);
    for (const s of ['read', 'delivered'])
      expect((await hook(token1, statusEvent(arrived.providerId, s, PATIENT_1))).status).toBe(200);
    await drain();
    expect(await parked()).toBe(parkedBefore);
    expect(await state(failed.id)).toEqual({ status: 'sent', tasks: 0 });
    expect(await state(arrived.id)).toEqual({ status: 'sent', tasks: 0 });
    const kept = await held(A.tenantId);
    expect(kept.map((k) => k.processed)).toEqual([false, false, false]); // the repeated one is stored once
    expect(JSON.stringify(kept)).not.toContain(PATIENT_1);
    expect(await held(B.tenantId)).toEqual([]);

    await endMaintenance(t.db, command());
    await drain();
    expect(await state(failed.id)).toEqual({ status: 'failed', tasks: 1 });
    expect(await state(arrived.id)).toEqual({ status: 'read', tasks: 0 });
    expect((await held(A.tenantId)).every((k) => k.processed)).toBe(true);
    expect((await hook(token1, statusEvent(failed.providerId, 'failed', PATIENT_1))).status).toBe(200);
    await drain();
    expect(await state(failed.id)).toEqual({ status: 'failed', tasks: 1 });
  });

  it('one that arrives while a freeze holds the lock waits, and then sees the freeze', async () => {
    const a = await attempt();
    const freeze = await t.raw('postgres');
    await freeze.query('begin');
    await freeze.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `tenant-lifecycle:${A.tenantId}`,
    ]);
    let answered = false;
    const event = hook(token1, statusEvent(a.providerId, 'failed', PATIENT_1)).then((r) => {
      answered = true;
      return r;
    });
    await expect
      .poll(async () => {
        const r = await freeze.query(
          `select 1 from pg_locks l join pg_stat_activity s on s.pid = l.pid
            where not l.granted and l.locktype = 'advisory' and s.datname = current_database()`,
        );
        return r.rows.length;
      })
      .toBe(1);
    expect(answered).toBe(false);
    await freeze.query(
      "update platform.tenant set mode = 'maintenance', maintenance_since = $2 where id = $1",
      [A.tenantId, clock.now()],
    );
    await freeze.query('commit');
    expect((await event).status).toBe(200);
    expect(await state(a.id)).toEqual({ status: 'sent', tasks: 0 });
    await endMaintenance(t.db, command());
    await drain();
    expect(await state(a.id)).toEqual({ status: 'failed', tasks: 1 });
  });
});

describe('H1: two Locations, two connections', () => {
  it('each patient lands in the Location of the connection they wrote to, and a reply there is accepted', async () => {
    loc2 = await t.db.withTenant(A.tenantId, async ({ db }) =>
      db
        .insertInto('platform.location')
        .values({
          name: 'Composition A second',
          country_code: 'AE',
          time_zone: 'Asia/Dubai',
          phone_country: 'AE',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .then((r) => r.id),
    );
    const sim = createSimulatedChannel({ clock });
    const urls: string[] = [];
    const channel: MessagingChannel = {
      ...sim.channel,
      registerWebhook: async (reg) => {
        urls.push(reg.callbackUrl);
        return sim.channel.registerWebhook(reg);
      },
    };
    const conn2 = await connectGallabox(
      {
        db: t.db,
        secrets,
        clock,
        registry: worker.registry,
        callbackBase: BASE_URL,
        channelFromCredentials: () => channel,
        openChannel: () => channel,
      },
      A.tenantId,
      {
        accountId: 'acct-comp-2',
        channelId: 'chan-comp-2',
        apiKey: 'comp-2-key-synthetic',
        apiSecret: 'comp-2-secret-synthetic',
        displayPhone: '+971 4 000 0003',
      },
    );
    ok(await call(admin, 'PUT', `${WA}/locations/${loc2}`, { connection_id: conn2.id }), 200);
    const token2 = tokenOf(urls[0] as string);
    expect(
      (
        await hook(
          token2,
          inbound(PATIENT_2, 'Hi from the second clinic', { account: 'acct-comp-2', channel: 'chan-comp-2' }),
        )
      ).status,
    ).toBe(200);
    await drain(['b']);
    const list = ok(await call(admin, 'GET', '/v1/conversations'), 200).data as Json[];
    expect(list).toHaveLength(2);
    const second = list.find((c) => c.id !== thread1);
    expect(second.location_id).toBe(loc2);
    expect(list.find((c) => c.id === thread1).location_id).toBe(A.locationIds[0]);
    // a reply from the second thread leaves from the second number: accepted, queued on conn2
    ok(await call(admin, 'POST', `/v1/conversations/${second.id}/reply`, { text: 'Welcome.' }), 202);
    const attempts = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.message_attempt').select(['connection_id', 'location_id']).execute(),
    );
    expect(attempts).toContainEqual({ connection_id: conn2.id, location_id: loc2 });

    // the same tenant, another connection: an attempt on conn2 to the right recipient, its status posted on conn1's
    // token, is not conn1's to change: parked, and the attempt keeps its status (only the connection filter decides)
    const otherId = `wamid-a2-${randomBytes(4).toString('hex')}`;
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('inbound.message_attempt')
        .values({
          id: uuidv7(),
          connection_id: conn2.id,
          category: 'reply',
          status: 'accepted',
          provider_message_id: otherId,
          recipient_hash: recipientHashOf(PATIENT_1),
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute(),
    );
    const before = await parked();
    expect((await hook(token1, statusEvent(otherId, 'read', PATIENT_1))).status).toBe(200);
    expect(await parked()).toBe(before + 1);
    const other = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.message_attempt')
        .select('status')
        .where('provider_message_id', '=', otherId)
        .executeTakeFirstOrThrow(),
    );
    expect(other.status).toBe('accepted');
    // control: the same event on conn2's own token is applied
    expect((await hook(token2, statusEvent(otherId, 'read', PATIENT_1))).status).toBe(200);
    const applied = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.message_attempt')
        .select('status')
        .where('provider_message_id', '=', otherId)
        .executeTakeFirstOrThrow(),
    );
    expect(applied.status).toBe('read');
  });
});

describe('M2: the consent mirror', () => {
  it('a STOP is mirrored to the provider: marketing off, messages still on; nothing personal in the log', async () => {
    expect((await hook(token1, inbound(PATIENT_1, 'STOP'))).status).toBe(200);
    await drain(['b']);
    await drain(['a']);
    expect(fake.consent.get(PATIENT_1)).toEqual({ message: true, marketing: false });
    expect(logs.some((l) => l.includes('messaging.consent_mirrored'))).toBe(true);
    for (const l of logs) expect(l).not.toContain(PATIENT_1);
    // START (a minute later: on equal times an opt-out wins) mirrors the opt-in back
    clock.advance(60_000);
    expect((await hook(token1, inbound(PATIENT_1, 'START'))).status).toBe(200);
    await drain(['b']);
    await drain(['a']);
    expect(fake.consent.get(PATIENT_1)).toEqual({ message: true, marketing: true });
  });
});

describe('M4: the silence chain is armed again', () => {
  it('a dead silence item of a live connection gets a new one from ensureMessagingChecks', async () => {
    const live = async () =>
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .selectFrom('platform.work_item')
          .select('id')
          .where('kind', '=', MESSAGING_SILENCE_KIND)
          .where('ref_id', '=', conn1)
          .where('state', 'in', ['ready', 'claimed'])
          .execute(),
      );
    expect((await live()).length).toBe(1);
    const root = await t.raw('postgres');
    await root.query(`update platform.work_item set state = 'dead' where kind = $1 and ref_id = $2`, [
      MESSAGING_SILENCE_KIND,
      conn1,
    ]);
    expect(await live()).toEqual([]);
    await ensureMessagingChecks(t.db, worker.registry, clock);
    expect((await live()).length).toBe(1);
  });
});

describe('H4 and M5: a half-configured process', () => {
  it('without the webhook receiver (no park key) connect answers 503 and stores nothing', async () => {
    const config = configWith({ CRM_WEBHOOK_PARK_KEY: undefined, CRM_PUBLIC_BASE_URL: BASE_URL });
    const log = logger.with({ tenantId: 'platform', correlationId: 'test' });
    // its own pool: shutting a server down closes its database
    const half = composeApi({ db: new Database(t.config), config, log, logger, clock, secrets }).server;
    const port = await half.listen();
    try {
      const c = await capture(`http://127.0.0.1:${port}${WA}/connections`, {
        method: 'POST',
        ...withSession(admin, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
        body: JSON.stringify({
          account_id: 'acct-half',
          channel_id: 'chan-half',
          api_key: 'half-key-synthetic',
          api_secret: 'half-secret-synthetic',
          display_phone: '+971 4 000 0004',
        }),
      });
      expect(c.status, c.body).toBe(503);
      expect(JSON.parse(c.body).code).toBe('database_unavailable');
    } finally {
      await half.shutdown();
    }
  });

  it('the start-up warnings name what is missing', () => {
    expect(
      messagingConfigWarnings({ publicBaseUrl: BASE_URL, webhookParkKey: undefined, secrets: true }),
    ).toEqual(['park_key_missing']);
    expect(
      messagingConfigWarnings({ publicBaseUrl: undefined, webhookParkKey: PARK_KEY, secrets: true }),
    ).toEqual(['public_base_url_missing']);
    expect(
      messagingConfigWarnings({ publicBaseUrl: BASE_URL, webhookParkKey: PARK_KEY, secrets: false }),
    ).toEqual(['secret_store_missing']);
    expect(
      messagingConfigWarnings({ publicBaseUrl: undefined, webhookParkKey: undefined, secrets: false }),
    ).toEqual([]);
  });

  it('a worker without the connection dependencies keeps the key pair while attempts remain, then fails loudly', async () => {
    const noBase = composeWorkerRuntime({
      config: configWith({ CRM_WEBHOOK_PARK_KEY: PARK_KEY, CRM_PUBLIC_BASE_URL: undefined }),
      db: t.db,
      clock,
      logger,
      secrets,
      gallaboxBaseUrl: fake.baseUrl, // it also takes other due work: the reply queued above for the second number
    });
    expect(
      logs.some((l) => l.includes('messaging.config_incomplete') && l.includes('public_base_url_missing')),
    ).toBe(true);
    // nothing else of pool a may be waiting, so each run below takes this request's item
    await drain(['a']);
    const ref = await secrets.put(
      A.tenantId,
      'gallabox_keys',
      JSON.stringify({ apiKey: 'k', apiSecret: 's', displayPhone: 'x' }),
    );
    const view = await t.db.withTenant(A.tenantId, (tx) =>
      createConnectionRequest(tx, worker.registry, clock, {
        kind: 'connect',
        idempotencyKey: uuidv7(),
        secretRef: ref,
        accountId: 'acct-nodeps',
        channelId: 'chan-nodeps',
        correlationId: uuidv7(),
      }),
    );
    const pool = new WorkerPool(t.db, noBase.registry, clock, {
      pool: 'a',
      workerId: 'nodeps',
      concurrency: 1,
    });
    const statusOf = async () =>
      (
        await t.db.withTenant(A.tenantId, (tx) =>
          tx.db
            .selectFrom('inbound.connection_request')
            .select(['status', 'error_code'])
            .where('id', '=', view.id)
            .executeTakeFirstOrThrow(),
        )
      ).status;
    const alive = () =>
      secrets.reveal(ref as SecretRef).then(
        () => true,
        () => false,
      );
    const max = noBase.registry.get(CONNECTION_REQUEST_KIND).retry.maxAttempts;
    const root = await t.raw('postgres');
    const item = async () =>
      (
        await root.query<{ state: string; failures: number }>(
          'select state, failures from platform.work_item where ref_id = $1',
          [view.id],
        )
      ).rows[0];
    /** runs the pool until this request's item has been tried once more (other due items may come first) */
    const tryOnce = async () => {
      const before = await item();
      for (let i = 0; i < 10; i++) {
        await pool.runOnce();
        const now = await item();
        if (now?.state !== 'ready' || now.failures !== before?.failures) return;
      }
      throw new Error('the request item was never claimed');
    };
    for (let i = 1; i < max; i++) {
      await tryOnce();
      expect(await statusOf()).toBe('pending');
      expect(await alive()).toBe(true);
      clock.advance(6 * 60_000); // past the retry delay
    }
    await tryOnce();
    expect(await statusOf()).toBe('failed');
    expect(await alive()).toBe(false);
    expect(logs.some((l) => l.includes('messaging.connection_deps_unavailable'))).toBe(true);
  });
});

describe('L8: the dev settings writer', () => {
  it('a commented-out park key does not count as set; the base-URL placeholder is written once', async () => {
    const { ensureDevWhatsAppSettings } = await import('../tools/env.ts');
    const { readFileSync, writeFileSync } = await import('node:fs');
    const file = join(secretsDir, 'env.test');
    writeFileSync(file, '# CRM_WEBHOOK_PARK_KEY=old\n# CRM_PUBLIC_BASE_URL=https://x.example.com\n');
    expect(ensureDevWhatsAppSettings(file)).toEqual(['CRM_WEBHOOK_PARK_KEY', 'CRM_DEV_SECRETS_DIR']);
    const text = readFileSync(file, 'utf8');
    expect(text).toMatch(/^CRM_WEBHOOK_PARK_KEY=.{40,}$/m);
    expect(text.match(/CRM_PUBLIC_BASE_URL=/g)).toHaveLength(1);
    expect(ensureDevWhatsAppSettings(file)).toEqual([]);
  });
});
