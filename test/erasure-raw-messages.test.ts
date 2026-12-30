// M12-21: erasing a person also clears their raw and queued WhatsApp messages, through the REAL compositions
// (`composeApi` and `composeWorkerRuntime`, one fingerprint key) on real PostgreSQL. The provider is the local Gallabox
// fake; nothing leaves the machine.
//   1 what the erasure clears: a scan of every table (processed, waiting and dead entries; a queued reply), and that a
//     repeated webhook stays a duplicate while a new message is an ordinary new person;
//   2 the shared number, a second tenant with the same number, another person of the same tenant;
//   3 races, with a second connection holding a row so each order really happens: a message being processed, a message
//     arriving during the erasure, a send leased by a worker, a send whose call is out (refused for now, refused, no
//     answer, accepted);
//   4 the database refuses every other payload change;
//   5 the one-time run for people erased earlier.
// Synthetic data only (phone range 9715000221xx).

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { clearEarlierErased, senderErasedAt } from '../src/app/message-erasure.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import {
  addContactPoint,
  createContact,
  findContactsByPoint,
  lockContactShared,
  recordConsent,
  removeContactPoint,
} from '../src/modules/contact/index.ts';
import { updateConversation } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { setChatLeads } from '../src/platform/messaging/chat-leads.ts';
import { connectGallabox, createSimulatedChannel } from '../src/platform/messaging/index.ts';
import { RECIPIENT_ERASED } from '../src/platform/messaging/send.ts';
import { fingerprintKeys, recordErasure } from '../src/platform/retention/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type Captured, capture, makeSession, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const ROOT_KEY = Buffer.alloc(32, 21);
const WA = '/v1/integrations/whatsapp';
const MIN = 60_000;
const PERMS = [
  'integrations.view',
  'integrations.manage',
  'conversations.view',
  'conversations.manage',
  'contacts.view',
  'contacts.manage',
  'locations.view',
  'retention.manage',
  'retention_hold.view',
];
const clock = new TestClock('2026-12-22T08:00:00Z');
const realFetch = globalThis.fetch;

let t: TestDb;
let pg: Client;
let fake: GallaboxFake;
let secretsDir: string;
let server: ApiServer;
let base = '';
let worker: Runtime;
let poolA: WorkerPool;
let poolB: WorkerPool;
let poolD: WorkerPool;
let A: Tenant;
let B: Tenant;
let admin = '';
let tokenA = '';
let tokenB = '';
const logs: string[] = [];

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  pg = await t.raw('postgres');
  const keys = testKeys();
  fake = new GallaboxFake();
  await fake.start();
  secretsDir = mkdtempSync(join(tmpdir(), 'crm-m12-21-'));
  const secrets = new LocalFileSecretStore(secretsDir, { NODE_ENV: 'test' });
  const config = loadConfig({
    ...process.env,
    CRM_HTTP_PORT: '0',
    CRM_ERASURE_FINGERPRINT_KEY: ROOT_KEY.toString('base64'),
    CRM_WEBHOOK_PARK_KEY: 'park-key-synthetic-'.padEnd(48, 'x'),
    CRM_PUBLIC_BASE_URL: 'https://crm.example.test',
  } as NodeJS.ProcessEnv);
  const logger = createLogger({
    clock,
    destination: { write: (l: string) => logs.push(l) > 0 } as never,
  });
  const log = logger.with({ tenantId: 'platform', correlationId: 'test' });
  server = composeApi({ db: t.db, config, log, logger, clock, secrets }).server;
  base = `http://127.0.0.1:${await server.listen()}`;
  worker = composeWorkerRuntime({ config, db: t.db, clock, logger, secrets, gallaboxBaseUrl: fake.baseUrl });
  const opts = (pool: 'a' | 'b' | 'd') => ({
    pool,
    workerId: `raw-${pool}`,
    concurrency: 2,
    random: () => 0,
  });
  poolA = new WorkerPool(t.db, worker.registry, clock, opts('a'));
  poolB = new WorkerPool(t.db, worker.registry, clock, opts('b'));
  poolD = new WorkerPool(t.db, worker.registry, clock, opts('d'));
  A = await makeTenant(t.db, 'Raw A', 'AE');
  B = await makeTenant(t.db, 'Raw B', 'AE');
  // "make leads from new WhatsApp chats" (on by default since M15-S7-4) off: this file is about something else
  for (const tn of [A, B]) await t.db.withTenant(tn.tenantId, (tx) => setChatLeads(tx, clock, false, null));
  const m = await addStaffMember(t.db, keys, { tenantId: A.tenantId, email: 'raw-admin@example.invalid' });
  admin = await makeSession(t.db, A.tenantId, m.membershipId, clock.now(), PERMS);

  const q = ok(
    await call('POST', `${WA}/connections`, {
      account_id: FAKE_ACCOUNT,
      channel_id: FAKE_CHANNEL,
      api_key: FAKE_KEY,
      api_secret: FAKE_SECRET,
      display_phone: '+971 4 000 0021',
    }),
    202,
  );
  await drain('a');
  const done = ok(await call('GET', `${WA}/requests/${q.id}`), 200);
  ok(await call('PUT', `${WA}/locations/${A.locationIds[0]}`, { connection_id: done.connection_id }), 200);
  tokenA = [...fake.webhooks.values()][0]?.requestUrl.split('/').pop() as string;
  const sim = createSimulatedChannel({ clock });
  await connectGallabox(
    {
      db: t.db,
      secrets,
      clock,
      registry: worker.registry,
      callbackBase: 'https://crm.example.test',
      channelFromCredentials: () => ({
        ...sim.channel,
        registerWebhook: async (r) => {
          tokenB = r.callbackUrl.split('/').pop() as string;
          return sim.channel.registerWebhook(r);
        },
      }),
      openChannel: () => sim.channel,
    },
    B.tenantId,
    {
      accountId: 'acct-raw-b',
      channelId: 'chan-raw-b',
      apiKey: 'raw-b-key-synthetic',
      apiSecret: 'raw-b-secret-synthetic',
      displayPhone: '+971 4 000 0022',
    },
  );
}, 120_000);
afterEach(() => {
  globalThis.fetch = realFetch;
});
afterAll(async () => {
  await server?.shutdown();
  await fake?.stop();
  await t?.dispose();
  if (secretsDir) rmSync(secretsDir, { recursive: true, force: true });
});

const call = (method: string, path: string, body?: unknown): Promise<Captured> =>
  capture(`${base}${path}`, {
    method,
    ...withSession(admin, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const ok = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return c.body ? JSON.parse(c.body) : {};
};
const erase = async (id: string) => ok(await call('POST', `/v1/contacts/${id}/erasure`, {}), 202);
async function drain(...pools: ('a' | 'b' | 'd')[]) {
  for (let i = 0; i < 20; i++) {
    let n = 0;
    for (const p of pools.length ? pools : (['a', 'b', 'd'] as const))
      n += (await { a: poolA, b: poolB, d: poolD }[p].runOnce()).length;
    if (n === 0) return;
  }
}
let seq = 0;
const newDigits = () => `9715000221${String(++seq).padStart(2, '0')}`;
const body = (digits: string, text: string, tenant: 'A' | 'B' = 'A', at = clock.now()) => ({
  id: `wamid.synthetic-raw-${++seq}-${randomBytes(4).toString('hex')}`,
  accountId: tenant === 'A' ? FAKE_ACCOUNT : 'acct-raw-b',
  channelId: tenant === 'A' ? FAKE_CHANNEL : 'chan-raw-b',
  contact: { name: `Sender ${text}`, phone: [digits] },
  whatsapp: { from: digits, type: 'text', text: { body: text }, time: at.toISOString() },
});
const hook = async (b: Json, tenant: 'A' | 'B' = 'A') => {
  const r = await capture(`${base}/webhooks/gallabox/${tenant === 'A' ? tokenA : tokenB}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(b),
  });
  expect(r.status, r.body).toBe(200);
};
const entry = async (id: string, tenant = A) =>
  (
    await t.db.withTenant(tenant.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.inbox')
        .select(['id', 'payload', 'processed', 'processed_at'])
        .where('vendor_event_id', '=', id)
        .execute(),
    )
  )[0];
const BLANK = { erased: true };
const contactsOn = (digits: string, tenant = A) =>
  t.db.withTenant(tenant.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: `+${digits}` }));
/** a patient who wrote once and whose message was processed; the thread is open for a reply */
async function patient(text: string) {
  const digits = newDigits();
  const b = body(digits, text);
  await hook(b);
  await drain('b');
  const [contactId] = await contactsOn(digits);
  const thread = await pg.query('select id from conversation.conversation where contact_id = $1', [
    contactId,
  ]);
  return { digits, msgId: b.id, contactId: contactId as string, threadId: thread.rows[0].id as string };
}
type P = Awaited<ReturnType<typeof patient>>;
const ctxOf = (tx: TenantTx) => ({
  tx,
  clock,
  registry: worker.registry,
  actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
  origin: 'user' as const,
});
async function contactWith(name: string, digits: string): Promise<{ id: string; pointId: string }> {
  return t.db.withTenant(A.tenantId, async (tx) => {
    const k = await createContact(ctxOf(tx), { name, locationId: A.locationIds[0] as string });
    const point = await addContactPoint(ctxOf(tx), k.id, { kind: 'phone', value: `+${digits}` });
    return { id: k.id, pointId: point.id };
  });
}
async function queueReply(p: P, text: string): Promise<string> {
  ok(await call('POST', `/v1/conversations/${p.threadId}/reply`, { text }), 202);
  const r = await pg.query(`select attempt_id from inbound.message_outbox where payload::text like $1`, [
    `%${text}%`,
  ]);
  expect(r.rows).toHaveLength(1);
  return r.rows[0].attempt_id;
}
const attempt = async (id: string) =>
  (await pg.query('select status, error_code from inbound.message_attempt where id = $1', [id])).rows[0];
const outbox = async (id: string) =>
  (await pg.query('select 1 from inbound.message_outbox where attempt_id = $1', [id])).rowCount;
const taskCount = async () => (await pg.query('select count(*)::int as n from task.task')).rows[0].n;
/** the fault of the provider's next send */
const arm = (f: { failNextWith?: number; loseNext?: { reached: boolean } }) => {
  Object.assign(fake, f);
};
const calls = () => fake.requests.filter((r) => r.url === '/devapi/messages/whatsapp').length;

async function scan(needles: string[]): Promise<Record<string, number>> {
  const tables = await pg.query<{ name: string }>(
    `select format('%I.%I', n.nspname, c.relname) as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')`,
  );
  const hits: Record<string, number> = {};
  for (const { name } of tables.rows) {
    const r = await pg.query(
      `select count(*)::int as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (r.rows[0].n > 0) hits[name] = r.rows[0].n;
  }
  return hits;
}
/** until some session waits for a lock of this kind; proves a race really is in the order the test claims */
async function waitingOn(locktype: 'advisory' | 'other', sessions = 1) {
  for (let i = 0; i < 200; i++) {
    const r = await pg.query(
      `select distinct l.pid from pg_locks l join pg_stat_activity s on s.pid = l.pid
        where not l.granted and s.datname = current_database() and (l.locktype = 'advisory') = $1`,
      [locktype === 'advisory'],
    );
    if ((r.rowCount ?? 0) >= sessions) return;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error(`nothing waited on ${locktype}`);
}

describe('1 what the erasure clears', () => {
  it('no table holds the number, name or text; processed, waiting and dead entries and the queued reply are cleared', async () => {
    const p = await patient('Quorvelle processed');
    const attemptId = await queueReply(p, 'Quorvelle queued answer');
    const waiting = body(p.digits, 'Quorvelle waiting');
    await hook(waiting);
    const dead = body(p.digits, 'Quorvelle dead');
    await hook(dead);
    await pg.query(
      `update platform.work_item set state = 'dead', finished_at = now()
        where kind = 'inbound.process_inbox' and state = 'ready' and ref_id = $1`,
      [(await entry(dead.id))?.id],
    );
    const needles = [p.digits, 'Quorvelle'];
    const before = await scan(needles);
    expect(before['inbound.inbox']).toBe(3);
    expect(before['inbound.message_outbox']).toBe(1);

    const tasks = await taskCount();
    const sent = calls();
    await erase(p.contactId);
    for (const id of [p.msgId, waiting.id, dead.id]) {
      expect(await entry(id)).toMatchObject({ payload: BLANK, processed: true });
      expect((await entry(id))?.processed_at).not.toBeNull();
    }
    expect(await attempt(attemptId)).toEqual({ status: 'failed', error_code: RECIPIENT_ERASED });
    await drain();
    expect(await scan(needles)).toEqual({});
    expect(calls()).toBe(sent); // the queued reply was never sent
    expect(await taskCount()).toBe(tasks);
    for (const l of logs) for (const n of needles) expect(l).not.toContain(n);
    const audit = await pg.query(
      `select data from platform.audit_log where action = 'contact.erasure_hooks' and entity_id = $1`,
      [p.contactId],
    );
    expect(JSON.stringify(audit.rows[0].data)).toMatch(/"cleared_raw_messages": ?3/);
    expect(JSON.stringify(audit.rows[0].data)).toMatch(/"cleared_queued_messages": ?1/);
  });

  it('a repeated webhook stays a duplicate; a message written after the erasure is an ordinary new person', async () => {
    const digits = newDigits();
    const first = body(digits, 'Marrowick first');
    await hook(first);
    await drain('b');
    const [contactId] = await contactsOn(digits);
    await erase(contactId as string);
    await drain();
    await hook(first);
    await drain('b');
    expect(await entry(first.id)).toMatchObject({ payload: BLANK });
    expect(await contactsOn(digits)).toEqual([]);

    clock.advance(MIN);
    const next = body(digits, 'Marrowick again');
    await hook(next);
    await drain('b');
    const now = await contactsOn(digits);
    expect(now).toHaveLength(1);
    expect(now[0]).not.toBe(contactId);
    expect((await entry(next.id))?.payload).toMatchObject({ whatsapp: { from: digits } });
  });

  it('a message sent before the erasure but delivered after it is blanked, not made into a new person', async () => {
    const p = await patient('Tessaly early');
    const late = body(p.digits, 'Tessaly late');
    await erase(p.contactId);
    await drain();
    clock.advance(5 * MIN);
    await hook(late);
    await drain('b');
    expect(await entry(late.id)).toMatchObject({ payload: BLANK, processed: true });
    expect(await contactsOn(p.digits)).toEqual([]);
    expect(await scan(['Tessaly'])).toEqual({});
  });
});

describe('2 whose messages', () => {
  it('a number erased twice: a message sent before the LATEST erasure is blanked', async () => {
    const p = await patient('Umberwick first');
    await erase(p.contactId);
    await drain();
    clock.advance(MIN);
    await hook(body(p.digits, 'Umberwick back'));
    await drain('b');
    const [again] = await contactsOn(p.digits);
    clock.advance(MIN);
    const late = body(p.digits, 'Umberwick late');
    clock.advance(MIN);
    await erase(again as string);
    await drain();
    clock.advance(MIN);
    await hook(late);
    await drain('b');
    expect(await entry(late.id)).toMatchObject({ payload: BLANK, processed: true });
    expect(await contactsOn(p.digits)).toEqual([]);
    const next = body(p.digits, 'Umberwick third');
    await hook(next);
    await drain('b');
    expect(await contactsOn(p.digits)).toHaveLength(1);
  });

  it('a sender without a phone, linked by staff: cleared with the person, and a late message does not bring them back', async () => {
    const id = `US.${randomBytes(8).toString('hex')}`;
    const from = (text: string) => body(id, text);
    const first = from('Vossamer first');
    await hook(first);
    await drain('b');
    const thread = await pg.query(
      'select conversation_id from inbound.whatsapp_conversation where contact_wa_id = $1',
      [id],
    );
    const threadId = thread.rows[0].conversation_id as string;
    const who = await contactWith('Vossamer Person', newDigits());
    await t.db.withTenant(A.tenantId, (tx) => updateConversation(ctxOf(tx), threadId, { contactId: who.id }));
    const late = from('Vossamer late');
    clock.advance(MIN);
    await erase(who.id);
    await drain();
    expect((await entry(first.id))?.payload).toEqual(BLANK);
    clock.advance(MIN);
    await hook(late);
    await drain('b');
    expect(await entry(late.id)).toMatchObject({ payload: BLANK, processed: true });
    expect(await scan(['Vossamer'])).toEqual({});
    const later = from('Vossamer new words');
    await hook(later);
    await drain('b');
    expect(JSON.stringify((await entry(later.id))?.payload)).toContain('Vossamer new words');
  });

  it('a number the person only gave consent on, now used by a sender held for staff: that sender keeps everything', async () => {
    const digits = newDigits();
    const x = await contactWith('Wexcombe X', digits);
    const y = await contactWith('Wexcombe Y', digits);
    const b = body(digits, 'Wexcombe held');
    await hook(b); // two people use the number: the thread is held for staff
    await drain('b');
    await t.db.withTenant(A.tenantId, async (tx) => {
      await recordConsent(ctxOf(tx), {
        contactPointId: x.pointId,
        contactId: x.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      });
      await removeContactPoint(ctxOf(tx), x.id, x.pointId);
      await removeContactPoint(ctxOf(tx), y.id, y.pointId);
    });
    const late = body(digits, 'Wexcombe held again');
    await erase(x.id);
    await drain();
    expect((await entry(b.id))?.payload).toMatchObject({ whatsapp: { from: digits } });
    clock.advance(MIN);
    await hook(late);
    await drain('b');
    expect((await entry(late.id))?.payload).toMatchObject({ whatsapp: { from: digits } });
    const onThread = await pg.query(
      'select count(*)::int as n from conversation.message_stub where body = $1',
      ['Wexcombe held again'],
    );
    expect(onThread.rows[0].n).toBe(1);
  });

  it('a number another active Contact also uses keeps its messages and that person’s queued send', async () => {
    const p = await patient('Ollerby shared');
    const attemptId = await queueReply(p, 'Ollerby for the parent');
    const child = (await contactWith('Ollerby Child', p.digits)).id;
    await erase(child);
    expect((await entry(p.msgId))?.payload).toMatchObject({ whatsapp: { from: p.digits } });
    expect(await attempt(attemptId)).toMatchObject({ status: 'queued' });
    expect(await outbox(attemptId)).toBe(1);
    // the other way round: the thread's own person is erased and the number stays in use; the send that names them ends
    const second = (await contactWith('Ollerby Partner', p.digits)).id;
    await erase(p.contactId);
    expect((await entry(p.msgId))?.payload).toMatchObject({ whatsapp: { from: p.digits } });
    expect(await attempt(attemptId)).toEqual({ status: 'failed', error_code: RECIPIENT_ERASED });
    expect(await outbox(attemptId)).toBe(0);
    expect(await contactsOn(p.digits)).toEqual([second]);
  });

  it('another person and another tenant with the same number are untouched', async () => {
    const p = await patient('Fennimar mine');
    const other = await patient('Fennimar neighbour');
    const otherAttempt = await queueReply(other, 'Fennimar neighbour answer');
    const inB = body(p.digits, 'Fennimar other tenant', 'B');
    await hook(inB, 'B');
    await erase(p.contactId);
    expect((await entry(p.msgId))?.payload).toEqual(BLANK);
    expect((await entry(other.msgId))?.payload).toMatchObject({ whatsapp: { from: other.digits } });
    expect(await attempt(otherAttempt)).toMatchObject({ status: 'queued' });
    expect((await entry(inB.id, B))?.payload).toMatchObject({ whatsapp: { from: p.digits } });
    await drain('b');
    expect(await contactsOn(p.digits, B)).toHaveLength(1);
  });
});

describe('3 races', () => {
  it('a message being processed when the erasure starts: the erasure waits, then clears what it made', async () => {
    const p = await patient('Harrowgate one');
    const b = body(p.digits, 'Harrowgate two');
    await hook(b);
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query('select 1 from inbound.inbox where vendor_event_id = $1 for update', [b.id]);
    const processing = poolB.runOnce(); // has the sender lock, waits for the entry
    await waitingOn('other');
    const erasing = erase(p.contactId);
    await waitingOn('advisory');
    await holder.query('commit');
    await processing;
    await erasing;
    await drain();
    expect(await entry(b.id)).toMatchObject({ payload: BLANK, processed: true });
    expect(await contactsOn(p.digits)).toEqual([]);
    expect(await scan([p.digits, 'Harrowgate'])).toEqual({});
  });

  it('a message arriving during the erasure waits for it and is then blanked, not processed', async () => {
    const p = await patient('Isembard one');
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query('select 1 from contact.contact where id = $1 for update', [p.contactId]);
    const erasing = erase(p.contactId); // has the sender lock, waits for the Contact
    await waitingOn('other');
    const b = body(p.digits, 'Isembard two');
    const storing = hook(b);
    await waitingOn('advisory');
    await holder.query('commit');
    await erasing;
    await storing;
    await drain();
    expect(await entry(b.id)).toMatchObject({ payload: BLANK, processed: true });
    expect(await scan([p.digits, 'Isembard'])).toEqual({});
  });

  it('a staff reply holding its thread when the erasure starts: no deadlock, the reply is ended by the erasure', async () => {
    const p = await patient('Ivorleigh one');
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query('select 1 from conversation.conversation where id = $1 for update', [p.threadId]);
    // has the sender and the Contact, waits for the thread
    const replying = call('POST', `/v1/conversations/${p.threadId}/reply`, { text: 'Ivorleigh answer' });
    await waitingOn('other');
    const erasing = call('POST', `/v1/contacts/${p.contactId}/erasure`, {});
    await waitingOn('advisory');
    const sent = calls();
    await holder.query('commit');
    expect((await replying).status).toBe(202);
    expect((await erasing).status).toBe(202);
    await drain();
    expect(calls()).toBe(sent);
    expect(await scan([p.digits, 'Ivorleigh'])).toEqual({});
  });

  it('a send asked for by a caller that already holds the Contact never waits for the erasure: it is refused, to be tried again', async () => {
    const p = await patient('Juniperry one');
    let erasing: Promise<Captured> | undefined;
    const asking = t.db.withTenant(A.tenantId, async (tx) => {
      await lockContactShared(ctxOf(tx), p.contactId); // as an earlier step of the same workflow run does
      erasing = call('POST', `/v1/contacts/${p.contactId}/erasure`, {});
      await waitingOn('other'); // the erasure has the sender and waits for the Contact
      return worker.messaging.send?.requestSend(tx, {
        category: 'reply',
        locationId: A.locationIds[0] as string,
        contactId: p.contactId,
        senderKey: p.digits,
        to: { kind: 'phone', digits: p.digits },
        content: { kind: 'text', body: 'Juniperry step' },
      });
    });
    await expect(asking).rejects.toMatchObject({ code: 'request_in_progress' });
    expect((await erasing)?.status).toBe(202);
    await drain();
    expect(await scan([p.digits, 'Juniperry'])).toEqual({});
  });

  it('a send a worker has leased but not started is dropped without a call', async () => {
    const p = await patient('Jessamy one');
    const id = await queueReply(p, 'Jessamy answer');
    const sent = calls();
    const tasks = await taskCount();
    // the erasure is first in line for the attempt, the worker (its item leased) right behind it
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query('select 1 from inbound.message_attempt where id = $1 for update', [id]);
    const erasing = erase(p.contactId);
    await waitingOn('other');
    const sending = poolA.runOnce();
    await waitingOn('other', 2);
    await holder.query('commit');
    await erasing;
    await sending;
    await drain('a');
    expect(calls()).toBe(sent);
    expect(await attempt(id)).toEqual({ status: 'failed', error_code: RECIPIENT_ERASED });
    expect(await taskCount()).toBe(tasks);
  });

  /** erase the person while the provider call of their reply is out, then let the call go on */
  const eraseDuringCall = (p: P) => {
    const state = { ran: false };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/devapi/messages/whatsapp') && !state.ran) {
        state.ran = true;
        const r = await realFetch(`${base}/v1/contacts/${p.contactId}/erasure`, {
          method: 'POST',
          ...withSession(admin, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
          body: '{}',
        });
        expect(r.status).toBe(202);
      }
      return realFetch(input, init);
    }) as typeof fetch;
    return state;
  };
  it.each([
    ['refused for now (429)', () => arm({ failNextWith: 429 }), 'failed'],
    ['refused for good (400)', () => arm({ failNextWith: 400 }), 'failed'],
    ['no answer', () => arm({ loseNext: { reached: true } }), 'outcome_unknown'],
  ])('a send whose call is out, %s: never queued again, no staff task', async (label, armFault, status) => {
    const p = await patient(`Kestrelow ${label}`);
    const id = await queueReply(p, `Kestrelow answer ${label}`);
    const tasks = await taskCount();
    const sent = calls();
    armFault();
    const during = eraseDuringCall(p);
    await drain('a');
    expect(during.ran).toBe(true);
    clock.advance(30 * MIN);
    await drain('a');
    expect(calls()).toBe(sent + 1);
    expect(await attempt(id)).toEqual({ status, error_code: RECIPIENT_ERASED });
    expect(await outbox(id)).toBe(0);
    expect(await taskCount()).toBe(tasks);
  });

  it('a send the provider accepted while the erasure ran is recorded as sent', async () => {
    const p = await patient('Lindqvane accepted');
    const id = await queueReply(p, 'Lindqvane answer');
    eraseDuringCall(p);
    await drain('a');
    expect((await attempt(id)).status).toBe('accepted');
    expect(await outbox(id)).toBe(0);
  });
});

describe('4 the database allows one value only', () => {
  it('crm_app cannot write another value, blank an entry that is not WhatsApp, or bring a text back', async () => {
    const p = await patient('Mirandel kept');
    const set = (where: string, value: string) =>
      t.db.withTenant(A.tenantId, (tx) =>
        sql`update inbound.inbox set payload = ${value}::jsonb where vendor_event_id = ${where}`.execute(
          tx.db,
        ),
      );
    const refused = /only be replaced by the fixed erased value/;
    await expect(set(p.msgId, '{"erased": true, "x": 1}')).rejects.toThrow(refused);
    await expect(set(p.msgId, '{}')).rejects.toThrow(refused);
    const lead = `lead-${uuidv7()}`;
    await pg.query('set session_replication_role = replica'); // no Meta route is needed for this
    await pg.query(
      `insert into inbound.inbox (tenant_id, route_id, system, vendor_event_id, event_type, payload)
       select tenant_id, route_id, 'meta_leadgen', $1, 'leadgen', '{"leadgen_id": "1"}'
         from inbound.inbox where vendor_event_id = $2`,
      [lead, p.msgId],
    );
    await pg.query('set session_replication_role = default');
    await expect(set(lead, '{"erased": true}')).rejects.toThrow(refused);
    await set(p.msgId, '{"erased": true}');
    await expect(set(p.msgId, '{"whatsapp": {}}')).rejects.toThrow(refused);
  });
});

describe('5 people erased before this existed', () => {
  /** the ledger row an earlier erasure left, with the raw message still there */
  const erasedEarlier = (tenant: Tenant, digits: string) =>
    t.db.withTenant(tenant.tenantId, (tx) =>
      recordErasure(
        { tx, clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
        fingerprintKeys(ROOT_KEY),
        { entityType: 'contact', recordId: uuidv7(), phones: [`+${digits}`] },
      ),
    );
  const tool = (key: string | undefined, ...extra: string[]) => {
    const secret = () => randomBytes(32).toString('base64');
    const r = spawnSync(process.execPath, ['tools/ops/clear-erased-messages.ts', ...extra], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
        CRM_DB_HOST: t.config.host,
        CRM_DB_PORT: String(t.config.port),
        CRM_DB_NAME: t.name,
        CRM_DB_PASSWORD: DB_PASSWORD,
        CRM_IDENTITY_HMAC_KEY: secret(),
        CRM_IDENTITY_ENCRYPTION_KEY: secret(),
        ...(key ? { CRM_ERASURE_FINGERPRINT_KEY: key } : {}),
      },
    });
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  const auditRows = async (tenant: Tenant) =>
    (
      await pg.query(
        `select data from platform.audit_log where tenant_id = $1 and action = 'retention.earlier_erasures_cleared'`,
        [tenant.tenantId],
      )
    ).rows;

  it('clears their messages and queued sends in every tenant, keeps everybody else’s; dry run first; repeatable', async () => {
    const who = [
      { tenant: A, side: 'A' as const, digits: newDigits() },
      { tenant: B, side: 'B' as const, digits: newDigits() },
    ];
    const old = [];
    for (const w of who) {
      const b = body(w.digits, 'Norrisande old', w.side);
      await hook(b, w.side);
      await erasedEarlier(w.tenant, w.digits);
      old.push({ ...w, id: b.id });
    }
    // erased in A only: the same number in B is somebody B still has
    const sameInB = body(who[0]?.digits as string, 'Norrisande other tenant', 'B');
    await hook(sameInB, 'B');
    // a queued send to a number erased since
    const q = await patient('Norrisande queued');
    const attemptId = await queueReply(q, 'Norrisande queued answer');
    await erasedEarlier(A, q.digits);
    // came back after the erasure: the later message belongs to an active person
    const back = newDigits();
    await erasedEarlier(A, back);
    clock.advance(MIN);
    const again = body(back, 'Norrisande came back');
    await hook(again);
    const stranger = body(newDigits(), 'Norrisande never erased');
    await hook(stranger);
    await drain('b');
    // the worker already blanks what it handles; these two were processed before the erasure existed
    const args = ['--operator', 'ops.handle', '--ticket', 'OPS-1221'];
    const root = ROOT_KEY.toString('base64');
    const raw = (id: string, tenant = A) => entry(id, tenant).then((e) => JSON.stringify(e?.payload));

    // put the raw text back as it was before this build: only the owner of the table can, with the trigger off
    await pg.query('alter table inbound.inbox disable trigger inbox_payload_only_erased');
    for (const o of old)
      await pg.query('update inbound.inbox set payload = $1 where vendor_event_id = $2', [
        JSON.stringify(body(o.digits, 'Norrisande old', o.side, new Date(clock.now().getTime() - 10 * MIN))),
        o.id,
      ]);
    await pg.query('alter table inbound.inbox enable trigger inbox_payload_only_erased');

    const dry = tool(root, ...args);
    expect(dry.code, dry.out).toBe(0);
    for (const o of old) expect(await raw(o.id, o.tenant)).toContain('Norrisande old');
    expect(await attempt(attemptId)).toMatchObject({ status: 'queued' });
    expect(await auditRows(A)).toEqual([]);

    const real = tool(root, ...args, '--yes');
    expect(real.code, real.out).toBe(0);
    for (const o of old) expect((await entry(o.id, o.tenant))?.payload).toEqual(BLANK);
    expect(await attempt(attemptId)).toEqual({ status: 'failed', error_code: RECIPIENT_ERASED });
    expect(await outbox(attemptId)).toBe(0);
    expect(await raw(sameInB.id, B)).toContain('Norrisande other tenant');
    expect(await raw(again.id)).toContain('Norrisande came back');
    expect(await raw(stranger.id)).toContain('Norrisande never erased');
    expect((await auditRows(A)).length).toBeGreaterThan(0);
    expect(JSON.stringify(await auditRows(B))).toContain('OPS-1221');
    for (const text of [dry.out, real.out, JSON.stringify(await auditRows(A))])
      for (const n of ['Norrisande', '971500']) expect(text).not.toContain(n);

    const rows = (await auditRows(A)).length;
    const twice = tool(root, ...args, '--yes');
    expect(twice.code, twice.out).toBe(0);
    expect((await auditRows(A)).length).toBe(rows);
  });

  it('refuses without the fingerprint key, an operator or a ticket', () => {
    expect(tool(undefined, '--operator', 'ops.handle', '--ticket', 'OPS-1').code).toBe(2);
    expect(tool(ROOT_KEY.toString('base64'), '--operator', 'ops.handle', '--yes').code).toBe(2);
    expect(tool(ROOT_KEY.toString('base64'), '--ticket', 'OPS-1', '--yes').code).toBe(2);
  });

  it('walks every page (small batches) and reports a tenant that failed without stopping the others', async () => {
    const digits = newDigits();
    const ids = [];
    for (let i = 0; i < 5; i++) {
      const b = body(digits, `Pellamont ${i}`);
      await hook(b);
      ids.push(b.id);
    }
    await erasedEarlier(A, digits);
    const res = await clearEarlierErased(t.db, clock, {
      tenantIds: ['not-a-tenant', A.tenantId],
      keys: fingerprintKeys(ROOT_KEY),
      dryRun: false,
      operator: 'ops.handle',
      ticket: 'OPS-1',
      correlationId: uuidv7(),
      batch: 2,
    });
    expect(res[0]?.error).toBeDefined();
    expect(res[1]).toMatchObject({ rawMessages: 5 });
    for (const id of ids) expect((await entry(id))?.payload).toEqual(BLANK);
  });
});

// last: it moves the clock past the session of the tests above
describe('6 no erasure key configured', () => {
  it('a message that may be from before an erasure waits, and is blanked when the key is back; one written later goes on', async () => {
    const p = await patient('Marrowby early');
    const late = body(p.digits, 'Marrowby late');
    clock.advance(MIN);
    await erase(p.contactId);
    await drain();
    clock.advance(MIN);
    const other = newDigits();
    const withKey = worker.inbound.erasedAt;
    worker.inbound.erasedAt = senderErasedAt(undefined);
    try {
      await hook(late);
      await hook(body(other, 'Marrowby new'));
      logs.length = 0;
      await drain('b');
      expect((await entry(late.id))?.processed).toBe(false);
      expect(await contactsOn(p.digits)).toEqual([]);
      expect(await contactsOn(other)).toHaveLength(1);
      expect(logs.filter((l) => l.includes('inbound.held_without_erasure_key'))).toHaveLength(1);
    } finally {
      worker.inbound.erasedAt = withKey;
    }
    clock.advance(60 * MIN);
    await drain('b');
    expect(await entry(late.id)).toMatchObject({ payload: BLANK, processed: true });
    expect(await contactsOn(p.digits)).toEqual([]);
  });
});
