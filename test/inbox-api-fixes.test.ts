// M4-08 fix pass (TASKS-M4.md, "M4-08 built 2026-11-21 and merged fix list", items 1 to 8), over real HTTP and PostgreSQL
// 18, written from the list and not from the code. Same harness as test/inbox-api.test.ts. One group per fix item.
// Synthetic data only (reserved phones 97150001xxxx, example.invalid); time from the TestClock (it is never moved here,
// so the 24-hour window is driven by the patient's message time as in inbox-api.test.ts).
//
// NAMES THE BUILDER MUST PROVIDE (stated by the test brief, not invented here):
//  * column conversation.message_stub.attempt_id uuid null, set at reply time from requestSend's attemptId;
//  * optional additive field `delivery_status` on ConversationMessage: queued | accepted | sent | delivered | read |
//    failed; OMITTED for inbound messages and when no attempt is linked;
//  * `needs_reply` = open AND (the last message is inbound OR the last outbound attempt failed or expired), "last" by
//    arrival order (created_at, id) and not by the patient's send time;
//  * assign refusal: 400 bad_request (an existing Problem code, no new one) with errors[0].code `assignee_cannot_view`.
// Not covered here: the status webhook and reconcile read-back that will call applyDeliveryStatus (the test calls it
// directly, as the webhook would), the real expiry sweep (an expired attempt is set up by SQL: the sweep and its alert are
// covered by test/messaging-send-fixes.test.ts), the staff screens, oasdiff itself (GitHub CI).

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  registerContactPermissions,
} from '../src/modules/contact/index.ts';
import {
  conversationErasureHook,
  recordInboundMessage,
  registerConversationPermissions,
  registerConversationRoutes,
} from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  registerTemplate,
  storeInboxEntry,
} from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing, inboundProcessKind } from '../src/platform/inbound/process.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createSimulatedChannel, type SimulatedChannel } from '../src/platform/messaging/index.ts';
import { createSendPath, sendKind } from '../src/platform/messaging/send.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  grantPermissions,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { recordLog } from './support/telemetry-capture.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];

const clock = new TestClock('2026-11-21T09:00:00Z');
const MIN = 60_000;
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerConversationPermissions(registerContactPermissions(platformPermissions()));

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

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let pool: WorkerPool;
let sendPool: WorkerPool;
let sendPath: ReturnType<typeof createSendPath>;
const sims = new Map<string, SimulatedChannel>();
/** every alert the send path raised (the real alert helper still runs behind this spy) */
const alerts: Record<string, unknown>[] = [];

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  keys = testKeys();
  const logger = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        recordLog(line);
        return true;
      },
    } as never,
  });
  const port = createInboundIdentity({ clock });
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(inboundProcessKind(clock, { port: () => port, bus: () => bus }));
  const base = createSendDeps({ clock, registry, logger, metrics: new MetricsRegistry() });
  const sendDeps = {
    ...base,
    alert: (a: Parameters<typeof base.alert>[0]) => {
      alerts.push(a as unknown as Record<string, unknown>);
      base.alert(a);
    },
    channelFor: (connectionId: string) => {
      const s = sims.get(connectionId);
      if (!s) throw new Error('unknown connection');
      return s.channel;
    },
  };
  registry.register(sendKind(sendDeps));
  sendPath = createSendPath(sendDeps);
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) =>
      registerConversationRoutes(server.app, server.pipeline, { clock, registry, permissions, sendPath }),
  });
  pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-fix-in', concurrency: 2 });
  sendPool = new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'w-fix-out', concurrency: 2 });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---- worlds --------------------------------------------------------------------------------------------------------
interface Person {
  cookie: string;
  membershipId: string;
}
interface World {
  tenantId: string;
  routeId: string;
  connId: string;
  loc1: string;
  loc2: string;
  sim: SimulatedChannel;
  agent: Person; // view + manage + contacts + health data, tenant-wide
  agent2: Person;
  elsewhere: Person; // the same rights in loc2 only
  none: Person; // no conversation permission
}

let seq = 0;
async function staff(tenantId: string, perms: string[], label: string, locationId?: string): Promise<Person> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms, locationId);
    return {
      cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), []),
      membershipId: m.membershipId,
    };
  }
  return {
    cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), perms),
    membershipId: m.membershipId,
  };
}
const FULL = [
  'conversations.view',
  'conversations.manage',
  'contacts.view',
  'health_data.view',
  'locations.view',
];

/** a WhatsApp connection with a route, a simulated provider, a Location mapping and one approved template */
async function addConnection(tenantId: string, locationId: string, templateName: string) {
  const n = `${++seq}-${uuidv7()}`;
  const ids = await t.db.withConnector(tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-${n}`);
    const connId = await createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${n}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_${n}`.slice(0, 60),
    });
    return { routeId, connId };
  });
  const sim = createSimulatedChannel({ clock });
  sims.set(ids.connId, sim);
  await t.db.withTenant(tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${ids.connId}, ${locationId})`.execute(tx.db);
    sim.controls.setTemplate({
      providerTemplateId: `tp_${templateName}`,
      name: templateName,
      language: 'en',
      category: 'UTILITY',
      status: 'APPROVED',
    });
    await registerTemplate(
      tx,
      {
        connection_id: ids.connId,
        meta_status: 'APPROVED',
        template_name: templateName,
        language: 'en',
        meta_category: 'UTILITY',
        platform_category: 'transactional',
      },
      clock,
    );
  });
  return { ...ids, sim };
}

async function newWorld(label: string): Promise<World> {
  const tn = await makeTenant(t.db, label, 'AE');
  const loc1 = tn.locationIds[0] as string;
  const loc2 = await t.db.withTenant(tn.tenantId, async ({ db }) =>
    db
      .insertInto('platform.location')
      .values({ name: `${label} second`, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );
  const conn = await addConnection(tn.tenantId, loc1, 'appointment_reminder');
  return {
    tenantId: tn.tenantId,
    routeId: conn.routeId,
    connId: conn.connId,
    loc1,
    loc2,
    sim: conn.sim,
    agent: await staff(tn.tenantId, FULL, 'agent'),
    agent2: await staff(tn.tenantId, FULL, 'agent2'),
    elsewhere: await staff(tn.tenantId, FULL, 'elsewhere', loc2),
    none: await staff(tn.tenantId, ['locations.view'], 'none'),
  };
}

// ---- inbound seeding through the real processor --------------------------------------------------------------------
const ctxOf = (tx: Tx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
let phoneSeq = 2000;
const nextDigits = () => `97150001${phoneSeq++}`;
const person = (w: World, name: string, digits?: string) =>
  t.db.withTenant(w.tenantId, async (tx) => {
    const c = ctxOf(tx);
    const k = await createContact(c, { name, locationId: w.loc1 });
    if (digits) await addContactPoint(c, k.id, { kind: 'phone', value: `+${digits}` });
    return k.id;
  });
const addPhone = (w: World, contactId: string, digits: string) =>
  t.db.withTenant(w.tenantId, (tx) =>
    addContactPoint(ctxOf(tx), contactId, { kind: 'phone', value: `+${digits}` }),
  );

interface Msg {
  from: string;
  text?: string;
  at?: Date;
}
let msgSeq = 0;
const bodyOf = (m: Msg) => ({
  id: `wamid.fix-${++msgSeq}-${randomBytes(4).toString('hex')}`,
  accountId: 'acct-synthetic',
  channelId: 'chan-synthetic',
  whatsapp: {
    from: m.from,
    type: 'text',
    text: { body: m.text ?? 'hello there' },
    time: (m.at ?? new Date(clock.now().getTime() - 5 * MIN)).toISOString(),
  },
});
const drain = async (p: WorkerPool) => {
  for (let i = 0; i < 40; i++) if ((await p.runOnce()).length === 0) return;
};
const threadOf = (w: World, digits: string) =>
  t.db.withTenant(w.tenantId, async (tx) => {
    const r = await sql<{ conversation_id: string }>`
      select conversation_id from inbound.whatsapp_conversation where contact_wa_id = ${digits}`.execute(
      tx.db,
    );
    return r.rows[0]?.conversation_id as string;
  });
async function inbound(w: World, m: Msg, routeId = w.routeId): Promise<string> {
  await t.db.withTenant(w.tenantId, async (tx) => {
    const body = bodyOf(m);
    const r = await storeInboxEntry(tx, {
      routeId,
      system: 'gallabox',
      vendorEventId: body.id,
      eventType: 'message',
      payload: body,
    });
    await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
  });
  await drain(pool);
  return threadOf(w, m.from);
}
const freshThread = async (w: World, text = 'hello there', at?: Date) => {
  const from = nextDigits();
  const id = await inbound(w, { from, text, ...(at ? { at } : {}) });
  return { id, from };
};

// ---- HTTP ----------------------------------------------------------------------------------------------------------
const call = (
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  o: { ifMatch?: number } = {},
): Promise<Captured> =>
  capture(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
      ...(o.ifMatch === undefined ? {} : { 'if-match': `"${o.ifMatch}"` }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (p: Person, path: string) => call(p.cookie, 'GET', path);
const json = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return JSON.parse(c.body);
};
const problem = (c: Captured, code: keyof typeof PROBLEMS) => {
  const body = JSON.parse(c.body);
  expect({ status: c.status, code: body.code }, c.body).toEqual({ status: PROBLEMS[code].status, code });
  return body as { errors?: { field: string; code: string }[] };
};
const detail = async (p: Person, id: string): Promise<{ body: Json; version: number }> => {
  const c = await get(p, `/v1/conversations/${id}`);
  const body = json(c, 200);
  return { body, version: body.version as number };
};
const assign = async (p: Person, id: string, membershipId: string) => {
  const d = await detail(p, id);
  return call(
    p.cookie,
    'POST',
    `/v1/conversations/${id}/assign`,
    { membership_id: membershipId },
    { ifMatch: d.version },
  );
};
const resolve = async (p: Person, id: string) => {
  const d = await detail(p, id);
  return call(p.cookie, 'POST', `/v1/conversations/${id}/resolve`, {}, { ifMatch: d.version });
};
const reply = (p: Person, id: string, body: unknown) =>
  call(p.cookie, 'POST', `/v1/conversations/${id}/reply`, body);
const listIds = async (p: Person, query: string): Promise<string[]> =>
  json(await get(p, `/v1/conversations${query}`), 200).data.map((r: { id: string }) => r.id);
const messages = async (p: Person, id: string): Promise<Json> => {
  const page = json(await get(p, `/v1/conversations/${id}/messages?order=newest`), 200);
  validate('ConversationMessagePage', page);
  return page;
};

const q = <R = Record<string, unknown>>(w: World, query: ReturnType<typeof sql>) =>
  t.db.withTenant(w.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const attempts = (w: World) =>
  q<{ id: string; status: string; provider_message_id: string | null }>(
    w,
    sql`select id, status, provider_message_id from inbound.message_attempt order by created_at, id`,
  );
const stubs = (w: World, id: string) =>
  q<{ id: string; direction: string; body: string | null; provider_message_id: string | null }>(
    w,
    sql`select id, direction, body, provider_message_id from conversation.message_stub
         where conversation_id = ${id} order by created_at, id`,
  );
const received = (w: World, id: string) =>
  q<{ entity_version: string }>(
    w,
    sql`select entity_version from platform.business_event
         where type = 'message.received' and entity_id = ${id} order by created_at, id`,
  );
const applyStatus = async (w: World, attemptId: string, status: string) => {
  const row = (await attempts(w)).find((a) => a.id === attemptId);
  expect(row?.provider_message_id, 'the attempt was accepted by the provider first').toBeTruthy();
  return t.db.withTenant(w.tenantId, (tx) =>
    sendPath.applyDeliveryStatus(tx, {
      providerMessageId: row?.provider_message_id as string,
      status,
      failureCodes: [],
      at: clock.now(),
    }),
  );
};
/** a staff reply with its attempt: returns the message id and the new attempt's id */
async function staffReply(w: World, threadId: string, text = 'Staff answer Linden') {
  const before = new Set((await attempts(w)).map((a) => a.id));
  const body = json(await reply(w.agent, threadId, { text }), 202);
  const fresh = (await attempts(w)).filter((a) => !before.has(a.id));
  expect(fresh).toHaveLength(1);
  return { messageId: body.id as string, attemptId: (fresh[0] as { id: string }).id };
}
const deliveryOf = async (w: World, threadId: string) =>
  ((await messages(w.agent, threadId)).data as Json[]).find((m) => m.direction === 'outbound')
    ?.delivery_status;

// ========================================================================================================================
describe('fix 1: a message on a resolved thread reopens it', () => {
  it('a patient message after "resolved" makes the thread open again: needs_reply, in the list, version bumped, one message recorded', async () => {
    const w = await newWorld('Fix reopen');
    const th = await freshThread(w, 'Reopen-first');
    json(await resolve(w.agent, th.id), 200);
    const closed = await detail(w.agent, th.id);
    expect(closed.body.status).toBe('closed');
    expect(await listIds(w.agent, '?needs_reply=true')).not.toContain(th.id);
    const before = (await stubs(w, th.id)).length;

    await inbound(w, { from: th.from, text: 'Reopen-second' });

    const after = await detail(w.agent, th.id);
    expect(after.body.status).toBe('open');
    expect(after.version).toBeGreaterThan(closed.version);
    expect(await listIds(w.agent, '?needs_reply=true')).toContain(th.id);
    expect(await listIds(w.agent, '?status=open')).toContain(th.id);
    expect((await stubs(w, th.id)).length - before).toBe(1);
  });

  it('negative: a thread that is open stays open and gets no extra version bump beyond the message; another resolved thread is not touched', async () => {
    const w = await newWorld('Fix reopen negative');
    const a = await freshThread(w, 'Neg-a');
    const b = await freshThread(w, 'Neg-b');
    json(await resolve(w.agent, b.id), 200);
    const bVersion = (await detail(w.agent, b.id)).version;
    await inbound(w, { from: a.from, text: 'Neg-a-again' });
    expect((await detail(w.agent, a.id)).body.status).toBe('open');
    const bAfter = await detail(w.agent, b.id);
    expect(bAfter.body.status).toBe('closed'); // only the sender's own thread is reopened
    expect(bAfter.version).toBe(bVersion);
  });
});

// ========================================================================================================================
describe('fix 2: a detached thread counts as gone, the message is never dropped', () => {
  const detach = (w: World, contactId: string) =>
    t.db.withTenant(w.tenantId, (tx) => conversationErasureHook(ctxOf(tx), { erasedIds: [contactId] }));

  it('a message on the thread of an erased person makes a NEW thread, relinks the platform row, records the message there, and emits message.received once', async () => {
    const w = await newWorld('Fix detached');
    const digits = nextDigits();
    const x = await person(w, 'Erased Person Quince', digits);
    const old = await inbound(w, { from: digits, text: 'Detached-before' });
    expect((await detail(w.agent, old)).body.contact_id).toBe(x);
    await detach(w, x);
    expect((await detail(w.agent, old)).body.identity_state).toBe('detached');
    const oldEvents = (await received(w, old)).length;
    const oldMessages = (await stubs(w, old)).length;

    const fresh = await inbound(w, { from: digits, text: 'Detached-after' });

    expect(fresh, 'the platform row points at a new thread').not.toBe(old);
    expect(await stubs(w, fresh)).toHaveLength(1);
    expect((await stubs(w, fresh))[0]?.body).toBe('Detached-after');
    expect((await stubs(w, old)).length, 'the erased person thread is not written to').toBe(oldMessages);
    expect(await received(w, fresh)).toHaveLength(1);
    expect((await received(w, old)).length).toBe(oldEvents);
    const items = await q<{ state: string }>(
      w,
      sql`select state from platform.work_item where kind = 'inbound.process_inbox'`,
    );
    expect(items.length).toBeGreaterThan(0);
    expect(
      items.every((i) => i.state === 'done'),
      JSON.stringify(items),
    ).toBe(true);
    // the staff see it: the new thread is listed and needs a reply
    expect(await listIds(w.agent, '?needs_reply=true')).toContain(fresh);
  });

  it('a shared number: Contact X erased while Contact Y still uses the number: the message is recorded on a new thread, not dropped', async () => {
    const w = await newWorld('Fix detached shared');
    const digits = nextDigits();
    const x = await person(w, 'Erased Sharer Plum', digits);
    const old = await inbound(w, { from: digits, text: 'Shared-before' });
    const y = await person(w, 'Remaining Sharer Fig');
    await addPhone(w, y, digits);
    await detach(w, x);

    const fresh = await inbound(w, { from: digits, text: 'Shared-after' });

    expect(fresh).not.toBe(old);
    expect((await stubs(w, fresh)).map((m) => m.body)).toEqual(['Shared-after']);
    expect(['held_for_staff', 'resolved']).toContain((await detail(w.agent, fresh)).body.identity_state);
    expect(await received(w, fresh)).toHaveLength(1);
  });

  it('control: a message on a normal thread keeps its thread (no relink), one message, one event', async () => {
    const w = await newWorld('Fix detached control');
    const th = await freshThread(w, 'Control-one');
    await inbound(w, { from: th.from, text: 'Control-two' });
    expect(await threadOf(w, th.from)).toBe(th.id);
    expect(await stubs(w, th.id)).toHaveLength(2);
    expect(await received(w, th.id)).toHaveLength(2);
  });
});

// ========================================================================================================================
describe('fix 3: a staff reply is linked to its send attempt; delivery state; needs_reply', () => {
  let w: World;
  beforeAll(async () => {
    w = await newWorld('Fix delivery');
  }, 60_000);
  beforeEach(async () => {
    await drain(sendPool); // attempts left queued by an earlier test must not take a refusal meant for this one
    alerts.length = 0;
  });

  it('a staff reply stores a message_stub whose attempt_id is the reply attempt; inbound stubs have none', async () => {
    const th = await freshThread(w, 'Link-first');
    const r = await staffReply(w, th.id);
    const rows = await q<{ id: string; direction: string; attempt_id: string | null }>(
      w,
      sql`select id, direction, attempt_id from conversation.message_stub where conversation_id = ${th.id}`,
    );
    expect(rows.find((m) => m.id === r.messageId)?.attempt_id).toBe(r.attemptId);
    expect(rows.find((m) => m.direction === 'inbound')?.attempt_id).toBeNull();
  });

  it('GET messages shows delivery_status queued, then accepted after the send runs, then delivered, then read; a late "sent" never moves it back; inbound messages have no field', async () => {
    const th = await freshThread(w, 'Status-first');
    const r = await staffReply(w, th.id);
    expect(await deliveryOf(w, th.id)).toBe('queued');
    await drain(sendPool);
    expect(await deliveryOf(w, th.id)).toBe('accepted');
    await applyStatus(w, r.attemptId, 'delivered');
    expect(await deliveryOf(w, th.id)).toBe('delivered');
    await applyStatus(w, r.attemptId, 'read');
    expect(await deliveryOf(w, th.id)).toBe('read');
    await applyStatus(w, r.attemptId, 'sent');
    expect(await deliveryOf(w, th.id)).toBe('read');
    const page = await messages(w.agent, th.id);
    const inboundMsg = page.data.find((m: Json) => m.direction === 'inbound');
    expect(inboundMsg).not.toHaveProperty('delivery_status');
  });

  it('a provider refusal makes the delivery status failed, the thread appears under needs_reply again, and an alert is raised; a new reply that goes out clears it', async () => {
    const th = await freshThread(w, 'Refuse-first');
    const r = await staffReply(w, th.id);
    expect(await listIds(w.agent, '?needs_reply=true'), 'queued reply: answered for now').not.toContain(
      th.id,
    );
    w.sim.controls.failNextSend('invalid_request');
    await drain(sendPool);
    expect((await attempts(w)).find((a) => a.id === r.attemptId)?.status).toBe('failed');
    expect(await deliveryOf(w, th.id)).toBe('failed');
    expect(await listIds(w.agent, '?needs_reply=true')).toContain(th.id);
    expect(alerts.map((a) => a.attemptId)).toContain(r.attemptId);
    // staff try again and it goes out: answered
    await staffReply(w, th.id, 'Second try Linden');
    await drain(sendPool);
    expect(await listIds(w.agent, '?needs_reply=true')).not.toContain(th.id);
  });

  it('a "failed" delivery event after the provider accepted it has the same effect and raises the alert', async () => {
    const th = await freshThread(w, 'Event-failed-first');
    const r = await staffReply(w, th.id);
    await drain(sendPool);
    expect(await listIds(w.agent, '?needs_reply=true')).not.toContain(th.id);
    alerts.length = 0;
    await applyStatus(w, r.attemptId, 'failed');
    expect(await deliveryOf(w, th.id)).toBe('failed');
    expect(await listIds(w.agent, '?needs_reply=true')).toContain(th.id);
    expect(alerts.map((a) => a.attemptId)).toContain(r.attemptId);
  });

  it('an expired reply (failed, error expired) also puts the thread back under needs_reply', async () => {
    const th = await freshThread(w, 'Expired-first');
    const r = await staffReply(w, th.id);
    const pg = await t.raw('postgres');
    await pg.query(
      `update inbound.message_attempt set status = 'failed', error_code = 'expired' where id = $1`,
      [r.attemptId],
    );
    expect(await deliveryOf(w, th.id)).toBe('failed');
    expect(await listIds(w.agent, '?needs_reply=true')).toContain(th.id);
  });

  it('a delivered reply keeps needs_reply false (queued, accepted and delivered all count as answered)', async () => {
    const th = await freshThread(w, 'Answered-first');
    const r = await staffReply(w, th.id);
    expect(await listIds(w.agent, '?needs_reply=true')).not.toContain(th.id);
    await drain(sendPool);
    expect(await listIds(w.agent, '?needs_reply=true')).not.toContain(th.id);
    await applyStatus(w, r.attemptId, 'delivered');
    expect(await listIds(w.agent, '?needs_reply=true')).not.toContain(th.id);
    const row = json(await get(w.agent, '/v1/conversations'), 200).data.find((x: Json) => x.id === th.id);
    expect(row).toMatchObject({ needs_reply: false, last_message_direction: 'outbound' });
  });

  it('"last message" is decided by arrival order, not by the patient send time: a message sent before the staff reply but processed after it needs a reply', async () => {
    const th = await freshThread(w, 'Order-first', new Date(clock.now().getTime() - 30 * MIN));
    await staffReply(w, th.id); // recorded at the platform clock now (the "10:05")
    await drain(sendPool);
    expect(await listIds(w.agent, '?needs_reply=true')).not.toContain(th.id);
    // the patient's second message carries an EARLIER time (the "10:04") but is processed now, after the reply
    await inbound(w, { from: th.from, text: 'Order-late', at: new Date(clock.now().getTime() - 2 * MIN) });
    expect(await listIds(w.agent, '?needs_reply=true')).toContain(th.id);
    const row = json(await get(w.agent, '/v1/conversations'), 200).data.find((x: Json) => x.id === th.id);
    expect(row).toMatchObject({ needs_reply: true, last_message_direction: 'inbound' });
    const page = await messages(w.agent, th.id);
    expect(page.data[0], 'newest first follows arrival too').toMatchObject({
      direction: 'inbound',
      body: 'Order-late',
    });
  });

  it('isolation: tenant B cannot see tenant A delivery state (its own thread answers, A thread answers 404) ', async () => {
    const b = await newWorld('Fix delivery other');
    const bth = await freshThread(b, 'B-thread');
    await staffReply(b, bth.id);
    const athread = await freshThread(w, 'A-thread');
    await staffReply(w, athread.id);
    expect(await deliveryOf(b, bth.id)).toBe('queued'); // control: B reads its own
    expect((await get(b.agent, `/v1/conversations/${athread.id}/messages?order=newest`)).status).toBe(404);
  });
});

// ========================================================================================================================
describe('fix 4: assign checks that the assignee can view the thread', () => {
  let w: World;
  beforeAll(async () => {
    w = await newWorld('Fix assign');
  }, 60_000);

  it('a Membership with no conversations.view in the thread Location is refused with an errors[] code and nothing changes', async () => {
    const th = await freshThread(w, 'Assign-view');
    const d = await detail(w.agent, th.id);
    for (const who of [w.elsewhere, w.none]) {
      const err = problem(
        await call(
          w.agent.cookie,
          'POST',
          `/v1/conversations/${th.id}/assign`,
          { membership_id: who.membershipId },
          { ifMatch: d.version },
        ),
        'bad_request',
      );
      expect(err.errors?.[0]?.code).toBe('assignee_cannot_view');
    }
    const after = await detail(w.agent, th.id);
    expect(after.version).toBe(d.version);
    expect(after.body.assignee_membership_id).toBeNull();
  });

  it('control: a tenant-wide Membership and a Membership with the right in exactly this Location are accepted', async () => {
    const th = await freshThread(w, 'Assign-ok');
    json(await assign(w.agent, th.id, w.agent2.membershipId), 200);
    const local = await staff(w.tenantId, ['conversations.view'], 'local-viewer', w.loc1);
    const th2 = await freshThread(w, 'Assign-ok-2');
    json(await assign(w.agent, th2.id, local.membershipId), 200);
    expect((await detail(w.agent, th2.id)).body.assignee_membership_id).toBe(local.membershipId);
  });

  it('the unassigned filter lists a thread whose assignee was deactivated, and still not one assigned to an active member', async () => {
    const leaver = await staff(w.tenantId, FULL, 'leaver');
    const gone = await freshThread(w, 'Unassigned-gone');
    const kept = await freshThread(w, 'Unassigned-kept');
    json(await assign(w.agent, gone.id, leaver.membershipId), 200);
    json(await assign(w.agent, kept.id, w.agent2.membershipId), 200);
    const before = await listIds(w.agent, '?unassigned=true');
    expect(before).not.toContain(gone.id);
    await q(
      w,
      sql`update iam.membership set status = 'removed', removed_at = ${clock.now()} where id = ${leaver.membershipId}`,
    );
    const after = await listIds(w.agent, '?unassigned=true');
    expect(after).toContain(gone.id);
    expect(after).not.toContain(kept.id);
  });
});

// ========================================================================================================================
describe('fix 5: a reply leaves from the number the patient wrote to', () => {
  it('a thread moved to a Location with another connection: reply is no_connection and nothing is recorded or sent; the templates are the thread own connection', async () => {
    const w = await newWorld('Fix number');
    const second = await addConnection(w.tenantId, w.loc2, 'second_number_notice');
    const control = await freshThread(w, 'Number-control');
    json(await reply(w.agent, control.id, { text: 'Control answer Maple' }), 202); // same Location, same number: fine
    await drain(sendPool);

    const th = await freshThread(w, 'Number-moved');
    // the patient also wrote to the SECOND number, so its 24-hour window is open there: nothing but the connection rule
    // can stop a reply from leaving from that other number
    await inbound(w, { from: th.from, text: 'Number-other-line' }, second.routeId);
    const pg = await t.raw('postgres');
    await pg.query(
      `update conversation.conversation set location_id = $2, version = version + 1 where id = $1`,
      [th.id, w.loc2],
    );
    const attemptsBefore = (await attempts(w)).length;
    const sentBefore = w.sim.controls.messages.length + second.sim.controls.messages.length;

    const err = problem(await reply(w.agent, th.id, { text: 'Moved answer Cedar' }), 'bad_request');
    expect(err.errors?.[0]?.code).toBe('no_connection');
    expect((await attempts(w)).length).toBe(attemptsBefore);
    expect((await stubs(w, th.id)).filter((m) => m.direction === 'outbound')).toEqual([]);
    await drain(sendPool);
    expect(w.sim.controls.messages.length + second.sim.controls.messages.length).toBe(sentBefore);

    const names = json(await get(w.agent, `/v1/conversations/${th.id}/templates`), 200).data.map(
      (x: Json) => x.name,
    );
    expect(names).toContain('appointment_reminder');
    expect(names, 'the other connection template is not offered').not.toContain('second_number_notice');
    const other = await q<{ n: string }>(
      w,
      sql`select count(*)::text n from inbound.whatsapp_template where connection_id = ${second.connId}`,
    );
    expect(Number(other[0]?.n), 'control: the other connection does have a template').toBe(1);
  });
});

// ========================================================================================================================
describe('fix 6: the referral headline is for conversations.manage only', () => {
  it('returned to a caller with conversations.manage, omitted for conversations.view only; click id, address and raw values never returned', async () => {
    const w = await newWorld('Fix referral');
    const viewer = await staff(
      w.tenantId,
      ['conversations.view', 'contacts.view', 'locations.view'],
      'ref-viewer',
    );
    const from = nextDigits();
    await t.db.withTenant(w.tenantId, async (tx) => {
      const body = {
        ...bodyOf({ from, text: 'Referral-hello' }),
      } as Json;
      body.whatsapp.referral = {
        source_id: 'ad-synthetic-4',
        source_type: 'ad',
        headline: 'Whitening week Zinnia',
        source_url: 'https://example.invalid/ad-zinnia',
        ctwa_clid: 'clid-Zinnia-77',
      };
      const r = await storeInboxEntry(tx, {
        routeId: w.routeId,
        system: 'gallabox',
        vendorEventId: body.id,
        eventType: 'message',
        payload: body,
      });
      await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
    });
    await drain(pool);
    const id = await threadOf(w, from);
    for (const [who, expectHeadline] of [
      [w.agent, true],
      [viewer, false],
    ] as const) {
      const c = await get(who, `/v1/conversations/${id}`);
      const body = json(c, 200);
      validate('Conversation', body);
      if (expectHeadline) expect(body.referral_headline).toBe('Whitening week Zinnia');
      else expect(body).not.toHaveProperty('referral_headline');
      expect(c.body).not.toMatch(/clid-Zinnia|ctwa_clid|example\.invalid|wa_source_url|wa_headline/);
      if (!expectHeadline) expect(c.body).not.toContain('Zinnia');
    }
    const list = (await get(w.agent, '/v1/conversations')).body;
    expect(list, 'the list never carries it').not.toContain('Zinnia');
  });
});

// ========================================================================================================================
describe('fix 7: smaller fixes', () => {
  let w: World;
  beforeAll(async () => {
    w = await newWorld('Fix small');
  }, 60_000);

  it('the resolve-hold audit row holds the picked contact_id (an id only), and still no text or number', async () => {
    const digits = nextDigits();
    const c1 = await person(w, 'Hold Sharer One', digits);
    await person(w, 'Hold Sharer Two', digits);
    const text = 'Hold-audit-message-Sorrel';
    const id = await inbound(w, { from: digits, text });
    json(await call(w.agent.cookie, 'POST', `/v1/conversations/${id}/resolve-hold`, { contact_id: c1 }), 200);
    const rows = await q<{ data: Json; row: string }>(
      w,
      sql`select data, x::text as row from platform.audit_log x where entity_id = ${id}`,
    );
    const linked = rows.filter((r) => r.data?.contact_id === c1);
    expect(linked, JSON.stringify(rows.map((r) => r.data))).toHaveLength(1);
    for (const r of rows) {
      expect(r.row).not.toContain(text);
      expect(r.row).not.toContain(digits);
    }
  });

  it('an old base64url cursor still decodes on the three list routes and returns the same page as the hex cursor', async () => {
    const oldOf = (hex: string) =>
      Buffer.from(Buffer.from(hex, 'hex').toString('utf8')).toString('base64url');
    const pw = await newWorld('Fix cursor');
    const d1 = nextDigits();
    const owner = await person(pw, 'Cursor Owner Basil', d1);
    const d2 = nextDigits();
    await addPhone(pw, owner, d2);
    await inbound(pw, { from: d1, text: 'Cursor-one' });
    await inbound(pw, { from: d2, text: 'Cursor-two' });
    await freshThread(pw, 'Cursor-three');
    const th = await freshThread(pw, 'Cursor-four');
    for (let i = 0; i < 3; i++) await inbound(pw, { from: th.from, text: `Cursor-more-${i}` });
    const routes: [string, string][] = [
      ['threads', '/v1/conversations?limit=1'],
      ['contact threads', `/v1/contacts/${owner}/conversations?limit=1`],
      ['messages', `/v1/conversations/${th.id}/messages?order=newest&limit=2`],
    ];
    for (const [name, path] of routes) {
      const first = json(await get(pw.agent, path), 200);
      expect(first.next_cursor, name).toEqual(expect.any(String));
      const old = oldOf(first.next_cursor);
      expect(old, `${name}: the old form really differs`).not.toBe(first.next_cursor);
      const viaHex = await get(pw.agent, `${path}&cursor=${encodeURIComponent(first.next_cursor)}`);
      const viaOld = await get(pw.agent, `${path}&cursor=${encodeURIComponent(old)}`);
      expect(viaOld.status, `${name}: ${viaOld.body}`).toBe(200);
      expect(JSON.parse(viaOld.body), name).toEqual(JSON.parse(viaHex.body));
      expect(JSON.parse(viaOld.body).data.length, name).toBeGreaterThan(0);
      // mutation: a cursor that is neither form is still refused
      expect(
        (await get(pw.agent, `${path}&cursor=${encodeURIComponent('not-a-cursor!')}`)).status,
        name,
      ).toBe(400);
    }
  });

  it('a provider message id longer than 200 characters is stored as a hash: the message is recorded and a retried entry adds no second message', async () => {
    const th = await freshThread(w, 'Longid-first');
    const longId = `wamid.${'Q'.repeat(300)}`;
    const record = () =>
      t.db.withTenant(w.tenantId, (tx) =>
        recordInboundMessage(ctxOf(tx), th.id, {
          body: 'Longid-message',
          providerMessageId: longId,
          sentAt: new Date(clock.now().getTime() - MIN),
        }),
      );
    await record();
    await record(); // the retried entry
    const rows = (await stubs(w, th.id)).filter((m) => m.body === 'Longid-message');
    expect(rows, 'one message, not two').toHaveLength(1);
    const stored = rows[0]?.provider_message_id;
    expect(stored, 'a hash is kept, so a retry can be recognised').toBeTruthy();
    expect((stored as string).length).toBeLessThanOrEqual(200);
    expect(stored).not.toBe(longId);
    // control: a normal id is still kept as it is and also deduplicates
    const ok = `wamid.short-${randomBytes(4).toString('hex')}`;
    const recordShort = () =>
      t.db.withTenant(w.tenantId, (tx) =>
        recordInboundMessage(ctxOf(tx), th.id, {
          body: 'Shortid-message',
          providerMessageId: ok,
          sentAt: new Date(clock.now().getTime() - MIN),
        }),
      );
    await recordShort();
    await recordShort();
    const shortRows = (await stubs(w, th.id)).filter((m) => m.body === 'Shortid-message');
    expect(shortRows).toHaveLength(1);
    expect(shortRows[0]?.provider_message_id).toBe(ok);
  });

  it('message.received carries the thread version AFTER the message (new thread and existing thread)', async () => {
    const th = await freshThread(w, 'Version-first');
    const afterFirst = (await detail(w.agent, th.id)).version;
    expect(Number((await received(w, th.id)).at(-1)?.entity_version), 'first message, new thread').toBe(
      afterFirst,
    );
    await inbound(w, { from: th.from, text: 'Version-second' });
    const afterSecond = (await detail(w.agent, th.id)).version;
    expect(afterSecond).toBeGreaterThan(afterFirst);
    const events = await received(w, th.id);
    expect(events).toHaveLength(2);
    expect(Number(events.at(-1)?.entity_version), 'second message, existing thread').toBe(afterSecond);
  });
});
