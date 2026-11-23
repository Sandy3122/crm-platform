// M4-12 exit demo: one simulated day of a WhatsApp clinic, as ONE story on real PostgreSQL 18, through the real HTTP
// app (settings, inbox, contact routes, the Gallabox webhook), the real work pools and the real send path with the real
// consent, Location-map, outbox, contact-time and staff-task ports. The provider is the local Gallabox fake
// (test/support/gallabox-fake.ts): the real Gallabox client talks to it over local HTTP. Any request to another host
// throws (a guard on fetch for the whole file), so "nothing leaves the machine" is checked, not assumed.
//
// Steps (each asserted):
//   1 an admin connects WhatsApp over HTTP (202, polled to done), maps the Location, sets the template categories and
//     confirms the ten checklist items;
//   2 a patient message arrives on the webhook and is a conversation in the inbox API within one minute of platform time
//     (and NOT before the worker ran); a staff reply goes through the one send path; its delivery status moves
//     accepted -> sent -> delivered -> read and never backwards;
//   3 the provider re-categorizes the reminder template to marketing for patients without marketing consent: that
//     template's queued and new sends are blocked, ONE deadline task per affected booking and ONE admin alert are made,
//     and the other template still sends;
//   4 a STOP records the opt-out: marketing is refused, a reminder and a reply still go;
//   5 forged webhooks (wrong token; right token with another account) store nothing; a forged status event changes nothing;
//   6 a second tenant sees none of it (404) while its own data is visible and untouched;
//   7 a deferrable message to a patient with a contact-time preference waits for the next window, a reminder does not.
// Synthetic data only (invented names, example.* hosts, phone range 97150000xxxx). Time: the TestClock only.
//
// Not covered (honest list): the real Gallabox wire (only the fake); provider status WEBHOOKS (the route parks them by
// design, so statuses come from the reconcile and, for `read`, from the send path's own apply function); a real browser;
// the deferrable send has no HTTP route yet, so step 7 enqueues it through the runtime's send path (the same object the
// reply route uses); the dev server / main.ts composition (composeApi mounts /webhooks/gallabox/:token when CRM_WEBHOOK_PARK_KEY is set;
// test/m4-composition.test.ts boots that real composition, this file wires the same kinds by hand so the provider is the fake).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import { connectionDeps, createCheckDeps } from '../src/app/template-ports.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  recordConsent,
  registerContactKinds,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import { registerConversationRoutes } from '../src/modules/conversation/index.ts';
import { registerWhatsAppSettingsRoutes } from '../src/modules/integration/index.ts';
import { registerTaskRoutes } from '../src/modules/task/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { gallaboxStoredDisplayPhone } from '../src/platform/messaging/gallabox.ts';
import {
  type ConnectDeps,
  gallaboxChannelFromSecret,
  registerConnectionRequestKind,
  registerMessagingChecks,
  registerMessagingKinds,
  scheduleReconcile,
} from '../src/platform/messaging/index.ts';
import { createSendPath, sendKind, sendSweepKind } from '../src/platform/messaging/send.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const SECONDS = 1000;
const MIN = 60 * SECONDS;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BASE = '/v1/integrations/whatsapp';
const CALLBACK_BASE = 'https://crm.example.test';
const APP_SECRET = 'm4-day-app-secret-not-real';
const RECIPIENT_KEY = 'm4-day-recipient-key-0123456789';
const DISPLAY = '+971 4 555 0142';
// 08:00 UTC is 12:00 in Dubai; step 7 jumps to 18:00 UTC (22:00 local, outside every default window)
const clock = new TestClock('2026-11-21T08:00:00Z');

const registry = buildRuntime(clock);
const secrets = new InMemorySecretStore();
const metrics = new MetricsRegistry();
const logLines: string[] = [];
const logger = createLogger({
  clock,
  destination: {
    write: (l: string) => {
      logLines.push(l);
      return true;
    },
  } as never,
});

let t: TestDb;
let api: ApiHarness;
let fake: GallaboxFake;
let keys: IdentityKeys;
let A: Tenant;
let B: Tenant;
let poolA: WorkerPool;
let poolB: WorkerPool;
let realFetch: typeof fetch;
const memberships = new Map<string, string>(); // label -> membership id
let adminId = '';
let adminBId = '';

const ALL = [
  'integrations.view',
  'integrations.manage',
  'conversations.view',
  'conversations.manage',
  'contacts.view',
  'contacts.manage',
  'locations.view',
  'tasks.view',
  'tasks.manage',
  'health_data.view',
];

/** A fresh session for a Membership at the current platform time (the idle limit is an hour; the day jumps further). */
const cookie = (membershipId: string, tenantId: string) =>
  makeSession(t.db, tenantId, membershipId, clock.now(), []);
async function staff(tenant: Tenant, label: string): Promise<string> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `${label}@example.invalid`,
  });
  const c = await makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), ALL);
  memberships.set(label, m.membershipId);
  void c;
  return m.membershipId;
}

const call = async (
  as: { m: string; tenant: Tenant },
  method: string,
  path: string,
  body?: unknown,
): Promise<Captured> =>
  capture(`${api.base}${path}`, {
    method,
    ...withSession(await cookie(as.m, as.tenant.tenantId), {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const asA = () => ({ m: adminId, tenant: A });
const asB = () => ({ m: adminBId, tenant: B });
const ok = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return c.body === '' ? {} : JSON.parse(c.body);
};
const notFound = (c: Captured) => {
  expect(c.status, c.body).toBe(404);
  expect(JSON.parse(c.body).code).toBe('not_found');
};

/** Runs the work pools until nothing is left ready (pool b: inbox, checks; pool a: sends). */
async function drain(which: ('a' | 'b')[] = ['a', 'b']): Promise<void> {
  for (let i = 0; i < 25; i++) {
    let n = 0;
    for (const w of which) n += (await (w === 'a' ? poolA : poolB).runOnce()).length;
    if (n === 0) return;
  }
}

// ---- synthetic people, bookings, consent --------------------------------------------------------------------------------
let nextPhone = 9000;
const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry: registry.registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
interface Patient {
  contactId: string;
  pointId: string;
  digits: string;
}
async function patient(tenant: Tenant, name: string, marketing = false): Promise<Patient> {
  const digits = `97150000${nextPhone++}`;
  return t.db.withTenant(tenant.tenantId, async (tx) => {
    const c = await createContact(ctxOf(tx), { name, locationId: tenant.locationIds[0] as string });
    const p = await addContactPoint(ctxOf(tx), c.id, { kind: 'phone', value: `+${digits}` });
    if (marketing)
      await recordConsent(ctxOf(tx), {
        contactPointId: p.id,
        contactId: c.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      });
    return { contactId: c.id, pointId: p.id, digits };
  });
}
async function booking(p: Patient, startsAt: Date): Promise<string> {
  const loc = A.locationIds[0] as string;
  return t.db.withTenant(A.tenantId, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${uuidv7()}`, duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const b = await db
      .insertInto('platform.booking')
      .values({
        location_id: loc,
        service_id: svc.id,
        starts_at: startsAt,
        ends_at: new Date(startsAt.getTime() + 30 * MIN),
        capacity: 1,
        cancel_reason: null,
        rebooked_booking_id: null,
        updated_at: clock.now(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: b.id,
        contact_id: p.contactId,
        status: 'booked',
        attended_at: null,
        overbook_reason: null,
        updated_at: clock.now(),
      })
      .execute();
    return b.id;
  });
}

/** A send through the runtime's ONE send path (the object the reply route uses). */
async function requestSend(
  p: Patient,
  category: 'transactional' | 'deferrable',
  template: string,
  bookingId?: string,
) {
  const path = registry.messaging.send;
  if (!path) throw new Error('no send path wired');
  return t.db.withTenant(A.tenantId, (tx) =>
    path.requestSend(tx, {
      category,
      locationId: A.locationIds[0] as string,
      ...(bookingId ? { bookingId } : {}),
      contactId: p.contactId,
      contactPointId: p.pointId,
      senderKey: p.digits,
      to: { kind: 'phone', digits: p.digits },
      content: {
        kind: 'template',
        templateName: template,
        language: 'en',
        bodyValues: { name: 'Synthetic' },
      },
    } as never),
  );
}
const attempt = (id: string) =>
  t.db.withTenant(
    A.tenantId,
    async (tx) =>
      (
        await sql<{
          status: string;
          error_code: string | null;
        }>`select status, error_code from inbound.message_attempt where id = ${id}`.execute(tx.db)
      ).rows[0],
  );
const tasksOf = (type: string) =>
  t.db.withTenant(
    A.tenantId,
    async (tx) =>
      (
        await sql<{
          booking_id: string | null;
          title: string | null;
        }>`select booking_id, title from task.task where type_code = ${type} order by id`.execute(tx.db)
      ).rows,
  );
const countOf = (tenant: Tenant, table: string) =>
  t.db.withTenant(tenant.tenantId, async (tx) =>
    Number(
      (await sql<{ n: string }>`select count(*)::text n from ${sql.raw(table)}`.execute(tx.db)).rows[0]?.n,
    ),
  );
const parkedCount = () =>
  t.db.withRouter(
    async (tx) => (await tx.db.selectFrom('inbound.parked_notification').selectAll().execute()).length,
  );

// ---- the webhook -------------------------------------------------------------------------------------------------------
let token = '';
/** The poll interval of the worker pools: the default in src/platform/work (and no override in the worker process). */
function workerPollMs(): number {
  const read = (f: string) => readFileSync(join(import.meta.dirname, '..', 'src', f), 'utf8');
  const m = /pollMs:\s*(\d+)\s*,/.exec(read('platform/work/index.ts'));
  if (!m) throw new Error('the default poll interval of the work pool was not found');
  expect(read('app/worker.ts')).not.toMatch(/pollMs/); // the worker process does not change it
  return Number(m[1]);
}
const hook = (tok: string, body: unknown) =>
  capture(`${api.base}/webhooks/gallabox/${tok}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
let msgSeq = 0;
const inboundBody = (digits: string, text: string, over: Record<string, unknown> = {}) => ({
  id: `wamid.synthetic-day-${++msgSeq}-${randomBytes(4).toString('hex')}`,
  accountId: FAKE_ACCOUNT,
  channelId: FAKE_CHANNEL,
  whatsapp: { from: digits, type: 'text', text: { body: text }, time: clock.now().toISOString() },
  ...over,
});

/** The provider's template list: the same ids every time (tpl-1..4), so a re-categorization is a change of category only. */
function providerTemplates(reminderCategory: 'UTILITY' | 'MARKETING'): void {
  fake.clearTemplates();
  fake.addTemplate('hello_world', 'en', 'UTILITY', 'approved'); // tpl-1
  fake.addTemplate('appointment_reminder', 'en', reminderCategory, 'approved'); // tpl-2
  fake.addTemplate('spring_checkup_offer', 'en', 'MARKETING', 'approved'); // tpl-3
  fake.addTemplate('visit_confirmation', 'en', 'UTILITY', 'approved'); // tpl-4
}

beforeAll(async () => {
  // nothing may leave the machine: every request must go to a loopback address
  realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' || input instanceof URL ? input.toString() : (input as Request).url,
    );
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')
      throw new Error(`m4-simulated-day: a request left the machine: ${url.hostname}`);
    return realFetch(input, init);
  }) as typeof fetch;

  t = await createTestDb({ appPoolSize: 8 });
  keys = testKeys();
  fake = new GallaboxFake();
  await fake.start();
  providerTemplates('UTILITY');

  // the runtime exactly as the composition root builds it, with the provider channel pointed at the fake
  registry.inbound.port = createInboundIdentity({ clock });
  const reg = registry.registry;
  registerMessagingKinds(reg, { clock, alert: { silent: () => undefined, recovered: () => undefined } });
  const channelFor = async (connectionId: string, tx: TenantTx) => {
    const c = await tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select(['secret_ref', 'provider_account_id', 'provider_channel_id'])
      .where('id', '=', connectionId)
      .executeTakeFirstOrThrow();
    return gallaboxChannelFromSecret(
      secrets,
      c.secret_ref as never,
      { accountId: c.provider_account_id as string, channelId: c.provider_channel_id as string },
      { clock, baseUrl: fake.baseUrl, timeoutMs: 3000 },
    );
  };
  const sendDeps = {
    ...createSendDeps({ clock, registry: reg, logger, metrics, secrets, recipientKey: RECIPIENT_KEY }),
    channelFor,
  };
  reg.register(sendKind(sendDeps));
  reg.register(sendSweepKind(sendDeps));
  registry.messaging.send = createSendPath(sendDeps);
  const checkOpts = {
    db: t.db,
    clock,
    registry: reg,
    logger,
    metrics,
    secrets,
    publicBaseUrl: CALLBACK_BASE,
    send: () => registry.messaging.send,
  };
  registerMessagingChecks(reg, { ...createCheckDeps(checkOpts), channelFor });
  const base = connectionDeps({
    db: t.db,
    clock,
    registry: reg,
    secrets,
    publicBaseUrl: CALLBACK_BASE,
  }) as ConnectDeps;
  const connectDeps: ConnectDeps = {
    ...base,
    openChannel: (ref, target) =>
      gallaboxChannelFromSecret(secrets, ref, target, { clock, baseUrl: fake.baseUrl, timeoutMs: 3000 }),
  };
  registerConnectionRequestKind(reg, {
    db: t.db,
    registry: reg,
    clock,
    logger,
    connectDeps,
    displayPhoneOf: (ref) => gallaboxStoredDisplayPhone(secrets, ref),
  });
  registerContactKinds(reg, t.db);

  const permissions = buildPermissionCatalogue();
  api = await startApi(t.db, clock, {
    registry: reg,
    permissions,
    webhooks: { appSecret: APP_SECRET },
    gallabox: { parkKey: APP_SECRET },
    configure: (server) => {
      registerWhatsAppSettingsRoutes(server.app, server.pipeline, {
        clock,
        registry: reg,
        secrets,
        publicBaseUrl: CALLBACK_BASE,
      });
      registerContactRoutes(server.app, server.pipeline, { clock, registry: reg, permissions });
      registerTaskRoutes(server.app, server.pipeline, { clock, registry: reg, permissions });
      registerConversationRoutes(server.app, server.pipeline, {
        clock,
        registry: reg,
        permissions,
        ...(registry.messaging.send ? { sendPath: registry.messaging.send } : {}),
      });
    },
  });
  A = await makeTenant(t.db, 'Day Clinic A', 'AE');
  B = await makeTenant(t.db, 'Day Clinic B', 'AE');
  adminId = await staff(A, 'day-admin-a');
  adminBId = await staff(B, 'day-admin-b');
  poolA = new WorkerPool(t.db, reg, clock, { pool: 'a', workerId: 'w-day-a', concurrency: 2 });
  poolB = new WorkerPool(t.db, reg, clock, { pool: 'b', workerId: 'w-day-b', concurrency: 2 });
}, 90_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  await api?.stop();
  await fake?.stop();
  await t?.dispose();
});

// ---- shared state of the story -----------------------------------------------------------------------------------------
let connId = '';
const tpl = new Map<string, string>(); // template name -> our template id
let ana: Patient; // the patient who writes in (step 2)
let conversationId = '';

describe('step 1: an admin connects WhatsApp over HTTP', () => {
  it('connect is accepted (202 pending), the worker finishes it (done), the key pair is nowhere in the database', async () => {
    const queued = ok(
      await call(asA(), 'POST', `${BASE}/connections`, {
        account_id: FAKE_ACCOUNT,
        channel_id: FAKE_CHANNEL,
        api_key: FAKE_KEY,
        api_secret: FAKE_SECRET,
        display_phone: DISPLAY,
      }),
      202,
    );
    expect(queued).toMatchObject({ kind: 'connect', status: 'pending' });
    // not connected until the worker has run
    expect(ok(await call(asA(), 'GET', `${BASE}/connections`), 200).data).toEqual([]);
    await drain();
    const done = ok(await call(asA(), 'GET', `${BASE}/requests/${queued.id}`), 200);
    expect(done).toMatchObject({ status: 'done', error_code: null });
    connId = done.connection_id;
    expect(connId).toMatch(/^[0-9a-f-]{36}$/);
    const list = ok(await call(asA(), 'GET', `${BASE}/connections`), 200);
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({ id: connId, status: 'active', checklist_confirmed: 0 });
    // the webhook the provider was given points at our public address and carries the token
    const hooks = [...fake.webhooks.values()];
    expect(hooks).toHaveLength(1);
    expect(hooks[0]?.requestUrl.startsWith(`${CALLBACK_BASE}/webhooks/gallabox/`)).toBe(true);
    const hookUrl = String(hooks[0]?.requestUrl);
    token = hookUrl.slice(hookUrl.lastIndexOf('/') + 1);
    // the key pair is kept only by the secret store
    const pg = await t.raw('postgres');
    const hit = await pg.query(
      `select count(*)::int n from inbound.whatsapp_connection x where strpos(x::text, $1) > 0 or strpos(x::text, $2) > 0`,
      [FAKE_KEY, FAKE_SECRET],
    );
    expect(hit.rows[0].n).toBe(0);
    for (const l of logLines) {
      expect(l).not.toContain(FAKE_KEY);
      expect(l).not.toContain(FAKE_SECRET);
      expect(l).not.toContain(token);
    }
  });

  it('the Location is mapped, the templates are read back and categorized by the admin, and the checklist is confirmed', async () => {
    ok(await call(asA(), 'PUT', `${BASE}/locations/${A.locationIds[0]}`, { connection_id: connId }), 200);
    const before = ok(await call(asA(), 'GET', `${BASE}/connections/${connId}/templates`), 200);
    const byName = new Map<string, Json>(before.data.map((x: Json) => [x.name, x]));
    for (const n of ['appointment_reminder', 'spring_checkup_offer', 'visit_confirmation'])
      expect(byName.get(n), `template ${n} synced from the provider`).toBeDefined();
    // a template the provider has but the admin has not categorized is not sendable yet
    expect(byName.get('appointment_reminder')).toMatchObject({
      sendable: false,
      blocked_reason: 'awaiting_platform_category',
    });
    for (const [name, cat] of [
      ['appointment_reminder', 'transactional'],
      ['visit_confirmation', 'transactional'],
      ['spring_checkup_offer', 'marketing'],
    ] as const) {
      const id = (byName.get(name) as Json).id as string;
      tpl.set(name, id);
      ok(
        await call(asA(), 'POST', `${BASE}/templates/${id}/platform-category`, { platform_category: cat }),
        200,
      );
    }
    // the first read registers what the provider has as not sendable until the admin chooses; the next read (here: the
    // provider's Template.Status event) brings the provider's real status and category
    clock.advance(5 * MIN);
    expect(
      (
        await hook(token, {
          name: 'appointment_reminder',
          new_status: 'approved',
          language: 'en',
          id: 'tpl-2',
        })
      ).status,
    ).toBe(200);
    await drain(['b']);
    const after = ok(await call(asA(), 'GET', `${BASE}/connections/${connId}/templates`), 200);
    for (const x of after.data.filter((d: Json) => tpl.has(d.name)))
      expect(x, JSON.stringify(x)).toMatchObject({ sendable: true, blocked_reason: null });

    const checklist = ok(await call(asA(), 'GET', `${BASE}/connections/${connId}/checklist`), 200);
    expect(checklist.items).toHaveLength(10);
    expect(checklist.complete).toBe(false);
    let last: Json;
    for (const i of checklist.items as Json[])
      last = ok(
        await call(asA(), 'PUT', `${BASE}/connections/${connId}/checklist/${i.item}`, { confirmed: true }),
        200,
      );
    expect(last.complete).toBe(true);
    expect(ok(await call(asA(), 'GET', `${BASE}/connections/${connId}`), 200)).toMatchObject({
      checklist_complete: true,
      checklist_confirmed: 10,
    });
  });
});

describe('step 2: a patient writes in; staff reply; delivery moves forward only', () => {
  it('the message is a conversation in the inbox within 1 minute of platform time, and only after the worker has run', async () => {
    ana = await patient(A, 'Ananya Testpatient');
    const receivedAt = clock.now();
    const first = inboundBody(ana.digits, 'Hello, can I move my visit?');
    const res = await hook(token, first);
    expect(res.status).toBe(200);
    // stored but not yet processed: the inbox API has nothing (so the worker is what makes it visible)
    expect(ok(await call(asA(), 'GET', '/v1/conversations'), 200).data).toEqual([]);
    // the worker's real poll interval, read from the product (the pool's default; the worker process does not override it)
    const pollMs = workerPollMs();
    expect(pollMs).toBeGreaterThan(0);
    expect(pollMs).toBeLessThan(MIN);
    // an idle worker wakes one interval after the message arrived, then keeps claiming while work is ready (as the pool
    // loop does: it sleeps only when a round finds nothing)
    clock.advance(pollMs);
    await drain(['b']);
    const list = ok(await call(asA(), 'GET', '/v1/conversations'), 200);
    expect(list.data).toHaveLength(1);
    const c = list.data[0];
    conversationId = c.id;
    expect(c).toMatchObject({
      contact_id: ana.contactId,
      identity_state: 'resolved',
      location_id: A.locationIds[0],
      window_open: true,
      last_message_direction: 'inbound',
      status: 'open',
    });
    expect(clock.now().getTime() - receivedAt.getTime()).toBe(pollMs); // visible after one poll, under a minute
    expect(new Date(c.last_message_at).getTime()).toBeGreaterThanOrEqual(receivedAt.getTime() - 1);
    const msgs = ok(await call(asA(), 'GET', `/v1/conversations/${c.id}/messages`), 200);
    expect(msgs.data).toHaveLength(1);
    expect(msgs.data[0]).toMatchObject({ direction: 'inbound', body: 'Hello, can I move my visit?' });
    // the same message again (a provider retry) adds nothing
    expect((await hook(token, first)).status).toBe(200); // the provider retries the same message id
    await drain(['b']);
    expect(ok(await call(asA(), 'GET', `/v1/conversations/${c.id}/messages`), 200).data).toHaveLength(1);
  });

  it('a staff reply goes through the one send path and its delivery status only moves forward', async () => {
    const reply = ok(
      await call(asA(), 'POST', `/v1/conversations/${conversationId}/reply`, {
        text: 'Of course, what day suits you?',
      }),
      202,
    );
    expect(reply.id).toMatch(/^[0-9a-f-]{36}$/);
    // queued, not yet sent: the provider has seen nothing
    expect(fake.messages.size).toBe(0);
    await drain(['a']);
    expect(fake.messages.size).toBe(1);
    const providerId = [...fake.messages.keys()][0] as string;
    const status = async () => {
      const m = ok(
        await call(asA(), 'GET', `/v1/conversations/${conversationId}/messages?order=oldest`),
        200,
      );
      const out = m.data.find((x: Json) => x.direction === 'outbound');
      expect(out, 'the reply is on the thread').toBeDefined();
      return out.delivery_status as string;
    };
    expect(await status()).toBe('accepted');

    const reconcile = async () => {
      clock.advance(31 * MIN); // the reconcile reads attempts that are at least 30 minutes old
      await t.db.withTenant(A.tenantId, (tx) =>
        scheduleReconcile(tx, registry.registry, clock, connId, uuidv7(), clock.now()),
      );
      await drain(['b']);
    };
    fake.applyStatus(providerId, 'sent');
    await reconcile();
    expect(await status()).toBe('sent');
    fake.applyStatus(providerId, 'delivered');
    await reconcile();
    expect(await status()).toBe('delivered');

    // `read` is applied through the send path's own function (the reconcile stops reading a delivered message)
    const send = registry.messaging.send;
    const apply = (s: 'accepted' | 'sent' | 'delivered' | 'read') =>
      t.db.withTenant(A.tenantId, (tx) =>
        (send as NonNullable<typeof send>).applyDeliveryStatus(tx, {
          providerMessageId: providerId,
          status: s,
          failureCodes: [],
          at: clock.now(),
        }),
      );
    await apply('read');
    expect(await status()).toBe('read');
    // never backwards: a late `delivered`, `sent` or `accepted` leaves it read
    for (const late of ['delivered', 'sent', 'accepted'] as const) {
      await apply(late);
      expect(await status(), `late ${late}`).toBe('read');
    }
    // a forged status webhook (valid token) is parked and moves nothing
    const parkedBefore = await parkedCount();
    const forged = await hook(token, {
      id: providerId,
      status: 'failed',
      recipient_id: ana.digits,
      timestamp: clock.now().toISOString(),
    });
    expect(forged.status).toBe(200);
    expect(await parkedCount()).toBe(parkedBefore + 1);
    expect(await status()).toBe('read');
  });
});

describe('step 3: the provider re-categorizes a template to marketing', () => {
  let p2: Patient;
  let p3: Patient;
  let p4: Patient;
  let b2: string;
  let b3: string;
  let b4: string;
  let s2 = '';
  let s3 = '';
  let s4 = '';

  it('queued sends for two bookings of patients without marketing consent, and one marketing-offer send for a patient with it', async () => {
    p2 = await patient(A, 'Bashir Testpatient');
    p3 = await patient(A, 'Chandni Testpatient');
    p4 = await patient(A, 'Dev Testpatient', true);
    b2 = await booking(p2, new Date(clock.now().getTime() + 2 * DAY));
    b3 = await booking(p3, new Date(clock.now().getTime() + 3 * DAY));
    b4 = await booking(p4, new Date(clock.now().getTime() + 3 * DAY));
    const r2 = await requestSend(p2, 'transactional', 'appointment_reminder', b2);
    const r3 = await requestSend(p3, 'transactional', 'appointment_reminder', b3);
    const r4 = await requestSend(p4, 'deferrable', 'spring_checkup_offer', b4);
    for (const r of [r2, r3, r4]) expect(r.ok, JSON.stringify(r)).toBe(true);
    s2 = (r2 as { attemptId: string }).attemptId;
    s3 = (r3 as { attemptId: string }).attemptId;
    s4 = (r4 as { attemptId: string }).attemptId;
    expect(await tasksOf('deadline')).toEqual([]);
  });

  it('the Template.Status webhook triggers the read-back: ONE deadline task per affected booking, ONE admin alert, only that template blocked', async () => {
    providerTemplates('MARKETING'); // the provider moved the reminder to MARKETING (same ids)
    clock.advance(5 * MIN);
    const res = await hook(token, {
      name: 'appointment_reminder',
      new_status: 'approved',
      language: 'en',
      id: 'tpl-2',
    });
    expect(res.status).toBe(200);
    await drain(['b']);

    const deadlines = await tasksOf('deadline');
    expect(deadlines.map((d) => d.booking_id).sort()).toEqual([b2, b3].sort());
    const alerts = await tasksOf('admin_alert');
    expect(alerts).toHaveLength(1);
    // the same change read again makes no second task (a repeat webhook and a repeat read)
    clock.advance(5 * MIN);
    expect(
      (
        await hook(token, {
          name: 'appointment_reminder',
          new_status: 'approved',
          language: 'en',
          id: 'tpl-2',
        })
      ).status,
    ).toBe(200);
    await drain(['b']);
    expect(await tasksOf('deadline')).toHaveLength(2);
    expect(await tasksOf('admin_alert')).toHaveLength(1);

    const list = ok(await call(asA(), 'GET', `${BASE}/connections/${connId}/templates`), 200);
    const by = new Map<string, Json>(list.data.map((x: Json) => [x.name, x]));
    expect(by.get('appointment_reminder')).toMatchObject({
      sendable: false,
      blocked_reason: 'recategorized_to_marketing',
      effective_category: 'marketing',
      platform_category: 'transactional',
      open_sends: 2,
      affected_bookings: 2,
    });
    expect(by.get('visit_confirmation')).toMatchObject({ sendable: true, blocked_reason: null });
    expect(by.get('spring_checkup_offer')).toMatchObject({ sendable: true });
  });

  it('a new reminder send is refused, the queued ones fail at run time and send nothing, the other template still sends', async () => {
    const fresh = await requestSend(p2, 'transactional', 'appointment_reminder', b2);
    expect(fresh).toEqual({ ok: false, code: 'template_not_sendable' });
    const sentBefore = fake.messages.size;
    await drain(['a']);
    expect(await attempt(s2)).toMatchObject({ status: 'failed', error_code: 'template_not_sendable' });
    expect(await attempt(s3)).toMatchObject({ status: 'failed', error_code: 'template_not_sendable' });
    expect((await attempt(s4))?.status).toBe('accepted'); // the other template (and a patient who opted in) still goes
    expect(fake.messages.size).toBe(sentBefore + 1);
    // the unaffected template still sends to the patient without marketing consent
    const conf = await requestSend(p2, 'transactional', 'visit_confirmation', b2);
    expect(conf.ok).toBe(true);
    await drain(['a']);
    expect((await attempt((conf as { attemptId: string }).attemptId))?.status).toBe('accepted');
    // the deadline tasks and the one alert are still exactly as the change made them
    expect(await tasksOf('deadline')).toHaveLength(2);
  });

  it('negative: a template that does not change makes no task (the control)', async () => {
    const deadlinesBefore = (await tasksOf('deadline')).length;
    clock.advance(5 * MIN);
    expect(
      (await hook(token, { name: 'visit_confirmation', new_status: 'approved', language: 'en', id: 'tpl-4' }))
        .status,
    ).toBe(200);
    await drain(['b']);
    expect(await tasksOf('deadline')).toHaveLength(deadlinesBefore);
  });
});

describe('step 4: a STOP blocks marketing only', () => {
  it('the opt-out is recorded; marketing is refused; a reminder and a reply still go', async () => {
    const eli = await patient(A, 'Elif Testpatient', true);
    expect((await hook(token, inboundBody(eli.digits, 'hello'))).status).toBe(200);
    clock.advance(10 * SECONDS);
    await drain(['b']);
    const conv = ok(await call(asA(), 'GET', '/v1/conversations'), 200).data.find(
      (c: Json) => c.contact_id === eli.contactId,
    );
    expect(conv).toBeDefined();
    expect(conv.opted_out).toBe(false);
    // before the STOP the marketing send is accepted (control: the refusal below is the STOP and nothing else)
    const before = await requestSend(eli, 'deferrable', 'spring_checkup_offer');
    expect(before.ok, JSON.stringify(before)).toBe(true);

    expect((await hook(token, inboundBody(eli.digits, 'STOP'))).status).toBe(200);
    clock.advance(10 * SECONDS);
    await drain(['b']);
    const after = ok(await call(asA(), 'GET', `/v1/conversations/${conv.id}`), 200);
    expect(after.opted_out).toBe(true);
    // the contact's consent record says opt_out for marketing on that point
    const consent = await t.db.withTenant(
      A.tenantId,
      async (tx) =>
        (
          await sql<{
            kind: string;
          }>`select kind from contact.consent where contact_point_id = ${eli.pointId} and purpose = 'marketing' order by recorded_at desc, id desc limit 1`.execute(
            tx.db,
          )
        ).rows[0]?.kind,
    );
    expect(consent).toBe('opt_out');

    expect(await requestSend(eli, 'deferrable', 'spring_checkup_offer')).toEqual({
      ok: false,
      code: 'opted_out',
    });
    const reminder = await requestSend(eli, 'transactional', 'visit_confirmation');
    expect(reminder.ok, JSON.stringify(reminder)).toBe(true);
    const sentBefore = fake.messages.size;
    // a text reply in the open window (the patient just wrote STOP)
    ok(
      await call(asA(), 'POST', `/v1/conversations/${conv.id}/reply`, {
        text: 'You are unsubscribed from offers.',
      }),
      202,
    );
    await drain(['a']);
    expect((await attempt((reminder as { attemptId: string }).attemptId))?.status).toBe('accepted');
    expect(fake.messages.size).toBe(sentBefore + 2); // the reminder and the reply; the offer queued before the STOP is not sent
    expect(await attempt((before as { attemptId: string }).attemptId)).toMatchObject({
      status: 'failed',
      error_code: 'opted_out',
    });
  });
});

describe('step 5: forged webhooks store nothing', () => {
  it('a wrong or malformed token is refused 401 and stores nothing; the right token with another account is parked, not stored', async () => {
    const inbox = () => countOf(A, 'inbound.inbox');
    const convs = () => countOf(A, 'conversation.conversation');
    const msgs = () => countOf(A, 'conversation.message_stub');
    const snapshot = async () => [await inbox(), await convs(), await msgs()];
    const before = await snapshot();
    const parkedBefore = await parkedCount();
    const body = inboundBody('971500009999', 'forged');

    const wrong = randomBytes(32).toString('base64url'); // the right shape, not ours
    expect((await hook(wrong, body)).status).toBe(401);
    expect((await hook('not-a-token', body)).status).toBe(401);
    expect(await snapshot()).toEqual(before);
    expect(await parkedCount()).toBe(parkedBefore); // refused before anything is read: not even parked

    // the right token, another account and another channel: parked with hashes only, nothing stored
    for (const forged of [
      { ...body, accountId: 'acct-someone-else' },
      { ...body, id: `wamid.forged-${randomBytes(3).toString('hex')}`, channelId: 'chan-someone-else' },
    ])
      expect((await hook(token, forged)).status).toBe(200);
    await drain(['b']);
    expect(await snapshot()).toEqual(before);
    expect(await parkedCount()).toBe(parkedBefore + 2);
    const kept = JSON.stringify(
      await t.db.withRouter((tx) => tx.db.selectFrom('inbound.parked_notification').selectAll().execute()),
    );
    expect(kept).not.toContain('acct-someone-else');
    expect(kept).not.toContain(token);
    // control: the same message with the right account IS stored
    expect(
      (await hook(token, { ...body, id: `wamid.genuine-${randomBytes(3).toString('hex')}` })).status,
    ).toBe(200);
    expect(await inbox()).toBe((before[0] ?? 0) + 1);
  });
});

describe('step 6: a second tenant sees none of it', () => {
  it("tenant B answers 404 for A's connection, thread, reply and templates, and sees its own data", async () => {
    const aConversations = ok(await call(asA(), 'GET', '/v1/conversations'), 200).data as Json[];
    expect(aConversations.length).toBeGreaterThanOrEqual(2); // A has data, so B seeing none proves isolation
    // B's own data: a Contact, a conversation and a task, made through B's own routes
    const own = ok(
      await call(asB(), 'POST', '/v1/contacts', { name: 'Farah Betapatient', location_id: B.locationIds[0] }),
      201,
    );
    const ownConv = ok(
      await call(asB(), 'POST', '/v1/conversations', {
        channel: 'whatsapp',
        contact_id: own.id,
        location_id: B.locationIds[0],
      }),
      201,
    );
    ok(
      await call(asB(), 'POST', '/v1/tasks', {
        type_code: 'follow_up',
        title: 'Call Farah',
        contact_id: own.id,
      }),
      201,
    );
    const bList = ok(await call(asB(), 'GET', '/v1/conversations'), 200).data as Json[];
    expect(bList.map((c) => c.id)).toEqual([ownConv.id]);
    expect(ok(await call(asB(), 'GET', '/v1/tasks'), 200).data.map((x: Json) => x.title)).toEqual([
      'Call Farah',
    ]);

    for (const c of aConversations) {
      notFound(await call(asB(), 'GET', `/v1/conversations/${c.id}`));
      notFound(await call(asB(), 'GET', `/v1/conversations/${c.id}/messages`));
      notFound(await call(asB(), 'POST', `/v1/conversations/${c.id}/reply`, { text: 'intrusion' }));
    }
    notFound(await call(asB(), 'GET', `${BASE}/connections/${connId}`));
    notFound(await call(asB(), 'GET', `${BASE}/connections/${connId}/templates`));
    notFound(await call(asB(), 'GET', `${BASE}/connections/${connId}/checklist`));
    notFound(
      await call(asB(), 'POST', `${BASE}/templates/${tpl.get('appointment_reminder')}/platform-category`, {
        platform_category: 'marketing',
      }),
    );
    notFound(await call(asB(), 'PUT', `${BASE}/connections/${connId}/checklist/bots`, { confirmed: false }));
    notFound(await call(asB(), 'POST', `${BASE}/connections/${connId}/remove`));
    expect(ok(await call(asB(), 'GET', `${BASE}/connections`), 200).data).toEqual([]);
    const bTasks = (ok(await call(asB(), 'GET', '/v1/tasks'), 200).data as Json[]).map((x) => x.title);
    expect(bTasks).not.toContain('whatsapp message failed');

    // A's data is untouched by B's attempts: still connected, checklist complete, the reminder still blocked, same threads
    expect(ok(await call(asA(), 'GET', `${BASE}/connections/${connId}`), 200)).toMatchObject({
      status: 'active',
      checklist_complete: true,
    });
    expect(ok(await call(asA(), 'GET', '/v1/conversations'), 200).data).toHaveLength(aConversations.length);
    expect(await tasksOf('deadline')).toHaveLength(2);
    expect(await countOf(B, 'inbound.message_attempt')).toBe(0);
  });
});

describe('step 7: a deferrable message waits for the contact-time window', () => {
  it('a patient who prefers mornings gets the offer at the next 09:00 Dubai, not at 22:00; a reminder is not delayed', async () => {
    const gita = await patient(A, 'Gita Testpatient', true);
    clock.set('2026-11-21T18:00:00Z'); // 22:00 in Dubai
    const pref = ok(
      await call(asA(), 'PUT', `/v1/contacts/${gita.contactId}/contact-time`, { preference: 'morning' }),
      200,
    );
    expect(pref).toMatchObject({ preference: 'morning', effective: 'morning' });

    const offer = await requestSend(gita, 'deferrable', 'spring_checkup_offer');
    const reminder = await requestSend(gita, 'transactional', 'visit_confirmation');
    expect(offer.ok && reminder.ok).toBe(true);
    const notBefore = (id: string) =>
      t.db.withTenant(
        A.tenantId,
        async (tx) =>
          (
            await tx.db
              .selectFrom('platform.work_item')
              .select('not_before')
              .where('ref_id', '=', id)
              .executeTakeFirstOrThrow()
          ).not_before,
      );
    const offerId = (offer as { attemptId: string }).attemptId;
    const reminderId = (reminder as { attemptId: string }).attemptId;
    expect(await notBefore(offerId)).toEqual(new Date('2026-11-22T05:00:00Z'));
    expect(await notBefore(reminderId)).toEqual(clock.now());

    const sent = fake.messages.size;
    await drain(['a']);
    expect((await attempt(reminderId))?.status).toBe('accepted'); // the reminder went now
    expect((await attempt(offerId))?.status).toBe('queued'); // the offer waits
    expect(fake.messages.size).toBe(sent + 1);

    clock.set('2026-11-22T04:59:00Z');
    await drain(['a']);
    expect((await attempt(offerId))?.status).toBe('queued'); // one minute early: still waiting
    clock.set('2026-11-22T05:00:00Z');
    await drain(['a']);
    expect((await attempt(offerId))?.status).toBe('accepted'); // in the window: sent
    expect(fake.messages.size).toBe(sent + 2);

    // negative control: a patient with no preference (tenant default) is not delayed
    const hana = await patient(A, 'Hana Testpatient', true);
    const now = await requestSend(hana, 'deferrable', 'spring_checkup_offer');
    expect(now.ok).toBe(true);
    expect(await notBefore((now as { attemptId: string }).attemptId)).toEqual(clock.now());
  });
});
