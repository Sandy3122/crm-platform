// M11-09 (PADR-021, 031, 098): what a tenant in MAINTENANCE still does, and what it holds back.
// Written from the task's criteria (docs/build/TASKS-M11.md, M11-09) and the approved plan
// (.orchestration/M11-09/03-plan.md), not from the code. Real PostgreSQL 18, the real HTTP server, the real work pools,
// the real send path, the real inbound processor and the real feed sequencer; synthetic data only (reserved phone range
// 97150000xxxx, .invalid addresses); time from the TestClock. A tenant is put into maintenance and taken out of it ONLY
// through the M11-08 commands (startMaintenance / endMaintenance: the tenant stays state `active`, its `mode` column
// is `maintenance`).
//
// Criteria (one or more tests each):
//   1. a write answers 503 `tenant_maintenance` with an integer Retry-After (a membership's POST and DELETE, a service
//      client's write); a read answers 200; sign-out still works; a refused write stores nothing, and its Idempotency-Key
//      is not burnt (the same key works after reopening). A webhook is still accepted (stored, held), never a 503.
//   2. an inbound message received in maintenance is stored, NOT processed while it lasts, and processed exactly once
//      after it ends (two messages: two events; concurrent claims, repeated).
//   3. a reminder held in maintenance is sent once on reopening when still due; one whose drop time passed is dropped
//      (work item `dropped`/`expired`, attempt `failed`/`expired`) and reported with ids only.
//   4. the feed keeps numbering entries in maintenance (it is `run`), while a `hold` kind of the same tenant waits.
//   5. isolation: tenant B in maintenance changes nothing for tenant A (A's writes answer 200/201, A's work runs; B
//      reads its own data and its writes still answer 503, so a pass is never "saw nothing").
//
// Interfaces assumed beyond what exists today (the plan names them, not their signatures):
//   - the Problem code `tenant_maintenance` (status 503) and a `Retry-After` header with whole seconds;
//   - maintenance is read from `platform.tenant.mode` by the request gate (state stays `active`).
// Not covered here: the length of Retry-After (only "a positive whole number"), HEAD/OPTIONS, the M11-08 notices, the
// screens, a real Gallabox call (the Gallabox-shaped inbox row is what its route stores; the route itself is M4-03's).
// HTTP: `tenant_maintenance` is a NEW Problem code: the oasdiff gate in GitHub CI must be expected to flag it.
import { createHmac } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  registerContactGuards,
  registerContactSearchRoutes,
} from '../src/modules/contact/index.ts';
import { registerFormSubmissionRoute } from '../src/modules/integration/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { FEED_SEQUENCE_KIND, readFeed, recordChange } from '../src/platform/feed/index.ts';
import { addStaffMember as addMember, createEmailCodeProvider } from '../src/platform/identity/index.ts';
import { createInviteService } from '../src/platform/identity/invite.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createHostedForm,
  createWhatsAppConnection,
  registerTemplate,
  storeInboxEntry,
} from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing, INBOUND_PROCESS_KIND } from '../src/platform/inbound/process.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ContactRef,
  createSimulatedChannel,
  type MessagingChannel,
  type OutboundContent,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import {
  createSendPath,
  SEND_KIND,
  type SendAlert,
  type SendDeps,
  sendKind,
  sendSweepKind,
} from '../src/platform/messaging/send.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { endMaintenance, lifecycleKinds, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool, type WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, csrfOf, grantPermissions, makeServiceClient, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { cookieFrom, OutboxMailer, post, testKeys } from './support/identity.ts';
import {
  codeAt,
  enrol,
  enrollBegin,
  removeCredential,
  STEP_SECONDS,
  verifyFactor,
} from './support/second-factor.ts';
import { recordLog } from './support/telemetry-capture.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const OPERATOR = 'ops.handle';
const clock = new TestClock('2026-12-22T06:00:00Z');
const httpClock = new TestClock('2026-12-22T06:00:00Z');

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

// ---- the runtime with the send path's test-side ports (the same ports the suspension tests use) ---------------------
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const logLines: string[] = [];
const alerts: SendAlert[] = [];
const sink = {
  write: (line: string) => {
    logLines.push(line);
    recordLog(line);
    return true;
  },
} as never;
const sims = new Map<string, SimulatedChannel>();
const outbox = new Map<string, { to: ContactRef; content: OutboundContent }>();
const sendDeps = {
  registry,
  clock,
  metrics: new MetricsRegistry(),
  logger: createLogger({ clock, destination: sink }),
  channelFor: (connectionId: string): MessagingChannel => {
    const s = sims.get(connectionId);
    if (!s) throw new Error('unknown connection');
    return s.channel;
  },
  consent: { canSend: async () => true },
  locations: {
    connectionForLocation: async (tx: TenantTx, locationId: string) =>
      (
        await sql<{ connection_id: string }>`
          select connection_id from inbound.connection_location where location_id = ${locationId}`.execute(
          tx.db,
        )
      ).rows[0]?.connection_id,
  },
  outbox: {
    keep: async (_tx: TenantTx, attemptId: string, p: { to: ContactRef; content: OutboundContent }) => {
      outbox.set(attemptId, p);
    },
    load: async (_tx: TenantTx, attemptId: string) => {
      const p = outbox.get(attemptId);
      if (!p) throw new Error('payload not found');
      return p;
    },
    discard: async (_tx: TenantTx, attemptId: string) => {
      outbox.delete(attemptId);
    },
  },
  earliestSendTime: async (_p: string | undefined, now: Date) => now,
  staffTask: async () => undefined,
  alert: (a: SendAlert) => {
    alerts.push(a);
  },
  stepStillValid: (tx: TenantTx, a: { idempotencyKey: string }) =>
    runtime.workflow.stepStillValid(tx, a.idempotencyKey),
} as unknown as SendDeps;
const send = createSendPath(sendDeps);
runtime.messaging.send = send;
registry.register(sendKind(sendDeps));
registry.register(sendSweepKind(sendDeps));
registerContactGuards(runtime.automation);

/** the notice kind of the lifecycle commands, with a no-op Task writer (this file does not test the notices) */
function registerNotices(reg: WorkRegistry, c: TestClock, mailer: OutboxMailer): void {
  for (const kind of lifecycleKinds({
    clock: c,
    registry: () => reg,
    mailer,
    keys: testKeys(),
    appOrigin: 'https://app.example.invalid',
    notifyAdmins: async () => undefined,
  }))
    reg.register(kind);
}

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;
let ticketSeq = 0;
let phone = 7000;
let msgSeq = 0;

const nextTicket = () => `OPS-5009-${++ticketSeq}`;
const maintain = (tenantId: string, on: boolean, c: TestClock = clock, reg: WorkRegistry = registry) =>
  (on ? startMaintenance : endMaintenance)(t.db, {
    tenantId,
    reason: on ? 'upgrade' : 'upgrade_done',
    operator: OPERATOR,
    ticket: nextTicket(),
    clock: c,
    registry: reg,
  });

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  runtime.inbound.port = createInboundIdentity({ clock });
  registerNotices(registry, clock, new OutboxMailer());
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});
afterEach(async () => {
  // a test starts clean: nothing left ready from an earlier one can be claimed by the next
  await root.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  alerts.length = 0;
});

// ---- worlds (a tenant with a simulated WhatsApp connection, as the suspension tests build it) -----------------------------
interface World {
  tenantId: string;
  locationId: string;
  connection: string;
  routeId: string;
  channel: SimulatedChannel;
}
interface Patient {
  contactId: string;
  pointId: string;
  digits: string;
}
async function world(label: string): Promise<World> {
  const tenant = await makeTenant(t.db, `Maintenance ${label} ${++seq}`);
  const channel = createSimulatedChannel({ clock });
  const { connection, routeId } = await t.db.withConnector(tenant.tenantId, async (tx) => {
    const rid = await connectRoute(tx, 'gallabox', `digest-maint-${seq}-${uuidv7()}`);
    const id = await createWhatsAppConnection(tx, {
      routeId: rid,
      phoneNumberId: `pn_maint_${seq}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_maint_${seq}`.slice(0, 60),
    });
    return { connection: id, routeId: rid };
  });
  sims.set(connection, channel);
  const locationId = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select(['id']).executeTakeFirstOrThrow();
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connection}, ${l.id})`.execute(tx.db);
    channel.controls.setTemplate({
      providerTemplateId: 'tp_appointment_reminder',
      name: 'appointment_reminder',
      language: 'en',
      category: 'UTILITY',
      status: 'APPROVED',
    });
    await registerTemplate(
      tx,
      {
        connection_id: connection,
        meta_status: 'APPROVED',
        template_name: 'appointment_reminder',
        language: 'en',
        meta_category: 'UTILITY',
        platform_category: 'transactional',
      },
      clock,
    );
    return l.id;
  });
  return { tenantId: tenant.tenantId, locationId, connection, routeId, channel };
}

const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
async function patient(w: World, name: string): Promise<Patient> {
  const digits = `97150000${phone++}`;
  return t.db.withTenant(w.tenantId, async (tx) => {
    const c = await createContact(ctxOf(tx), { name, locationId: w.locationId });
    const pt = await addContactPoint(ctxOf(tx), c.id, { kind: 'phone', value: `+${digits}` });
    return { contactId: c.id, pointId: pt.id, digits };
  });
}
/** a reminder through the runtime's ONE send path, as the reminder code calls it */
function remind(w: World, p: Patient, dropAfter: Date) {
  return t.db.withTenant(w.tenantId, (tx) =>
    send.requestSend(tx, {
      category: 'transactional',
      locationId: w.locationId,
      contactId: p.contactId,
      contactPointId: p.pointId,
      senderKey: p.digits,
      to: { kind: 'phone', digits: p.digits },
      content: {
        kind: 'template',
        templateName: 'appointment_reminder',
        language: 'en',
        bodyValues: { name: 'Synthetic' },
      },
      dropAfter,
    } as never),
  );
}

const poolOf = (which: 'a' | 'b', reg: WorkRegistry = registry) =>
  new WorkerPool(t.db, reg, clock, { pool: which, workerId: `maint-${which}`, concurrency: 4 });
/** the pools until nothing more is claimable (held items are not claimed, so this ends) */
async function drain(reg: WorkRegistry = registry): Promise<number> {
  let total = 0;
  for (let i = 0; i < 100; i++) {
    const n = (await poolOf('b', reg).runOnce()).length + (await poolOf('a', reg).runOnce()).length;
    total += n;
    if (n === 0) return total;
  }
  throw new Error('queue did not drain');
}
/** several workers claiming at the same moment, as a fleet does */
const together = async (workers = 4) =>
  Promise.all(Array.from({ length: workers }, (_, i) => poolOf(i % 2 === 0 ? 'b' : 'a').runOnce()));

const templatesSent = (w: World) =>
  w.channel.controls.messages
    .map((m) => m.request.content)
    .filter((c) => c.kind === 'template')
    .map((c) => (c.kind === 'template' ? c.templateName : ''));
const attemptsOf = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ id: string; status: string; error_code: string | null }>`
          select id, status, error_code from inbound.message_attempt order by created_at`.execute(tx.db)
      ).rows,
  );
const itemOf = async (w: World, kind: string, refId?: string) =>
  (
    await root.query<{ state: string; last_error_code: string | null }>(
      `select state, last_error_code from platform.work_item
        where tenant_id = $1 and kind = $2 ${refId ? 'and ref_id = $3' : ''} order by created_at desc limit 1`,
      refId ? [w.tenantId, kind, refId] : [w.tenantId, kind],
    )
  ).rows[0];
const eventCount = (w: World, type: string) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*)::text n from platform.business_event where type = ${type}`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );
const processed = (w: World, inboxId: string) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Boolean(
      (
        await tx.db
          .selectFrom('inbound.inbox')
          .select('processed')
          .where('id', '=', inboxId)
          .executeTakeFirstOrThrow()
      ).processed,
    ),
  );
/** the inbound message, as the Gallabox webhook stores it (the route's own tests are M4-03's) */
async function storeInbound(w: World, digits: string, text = 'hello there'): Promise<string> {
  const body = {
    id: `wamid.synthetic-maint-${++msgSeq}-${uuidv7()}`,
    accountId: 'acct-synthetic',
    channelId: 'chan-synthetic',
    whatsapp: { from: digits, type: 'text', text: { body: text }, time: clock.now().toISOString() },
  };
  return t.db.withTenant(w.tenantId, async (tx) => {
    const r = await storeInboxEntry(tx, {
      routeId: w.routeId,
      system: 'gallabox',
      vendorEventId: body.id,
      eventType: 'message',
      payload: body,
    });
    await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
    return r.id;
  });
}

// ====================================================================================================================
describe('criterion 2: an inbound message received in maintenance is processed exactly once after it ends', () => {
  it.each([1, 2, 3])(
    'round %i: stored and untouched during maintenance, then one event per message however many workers claim at once',
    async (round) => {
      const w = await world(`inbound-${round}`);
      const from = `97150000${phone++}`;
      await maintain(w.tenantId, true);
      const ids = [
        await storeInbound(w, from, 'Hello, are you open?'),
        await storeInbound(w, from, 'And on Friday?'),
      ];
      await drain();
      await together();
      await drain();
      // held: stored, not processed, no event, the work items still waiting (not lost, not claimed)
      for (const id of ids) expect(await processed(w, id)).toBe(false);
      expect(await eventCount(w, 'message.received')).toBe(0);
      expect((await itemOf(w, INBOUND_PROCESS_KIND))?.state).toBe('ready');
      clock.advance(30 * MIN); // a long maintenance changes nothing

      await maintain(w.tenantId, false);
      await together(6); // workers claiming at the same moment
      await together(6);
      await drain();
      for (const id of ids) expect(await processed(w, id)).toBe(true);
      expect(await eventCount(w, 'message.received')).toBe(2); // each message exactly once

      await drain(); // and again, and again: nothing more happens
      await together(6);
      clock.advance(DAY);
      await drain();
      expect(await eventCount(w, 'message.received')).toBe(2);
    },
  );
});

// ====================================================================================================================
describe('criterion 3: a reminder held in maintenance', () => {
  it('is sent once on reopening when still due, and dropped (expired, ids only) when its drop time passed; repeated and concurrent runs send nothing more', async () => {
    const w = await world('reminders');
    const due = await patient(w, 'Amal Test');
    const late = await patient(w, 'Bilal Test');
    await maintain(w.tenantId, true);
    const dueAttempt = (
      (await remind(w, due, new Date(clock.now().getTime() + 10 * DAY))) as { attemptId: string }
    ).attemptId;
    const lateAttempt = (
      (await remind(w, late, new Date(clock.now().getTime() + HOUR))) as { attemptId: string }
    ).attemptId;
    await drain();
    await together();
    expect(templatesSent(w)).toEqual([]); // held, nothing sent in maintenance
    expect((await itemOf(w, SEND_KIND, dueAttempt))?.state).toBe('ready');

    clock.advance(3 * HOUR); // the second reminder's drop time has passed; the first one's has not
    await maintain(w.tenantId, false);
    await together(6);
    await together(6);
    await drain();
    clock.advance(HOUR + MIN); // the hourly send sweep that ends the attempt of a dropped item
    await drain();

    expect(templatesSent(w)).toEqual(['appointment_reminder']); // the still-due one, once
    const rows = await attemptsOf(w);
    expect(rows.find((a) => a.id === dueAttempt)?.status).toBe('accepted');
    expect(rows.find((a) => a.id === lateAttempt)).toMatchObject({ status: 'failed', error_code: 'expired' });
    expect(await itemOf(w, SEND_KIND, lateAttempt)).toMatchObject({
      state: 'dropped',
      last_error_code: 'expired',
    });
    expect(w.channel.controls.messages).toHaveLength(1);
    // reported with ids and the code, never the person, the phone or the text
    const report = alerts.find((a) => (a as { attemptId?: string }).attemptId === lateAttempt);
    expect(report, 'the drop is reported').toBeDefined();
    expect(JSON.stringify(report)).toContain('expired');
    expect(JSON.stringify(report)).not.toMatch(/Bilal|97150000|Synthetic|appointment_reminder/);
    expect(alerts.find((a) => (a as { attemptId?: string }).attemptId === dueAttempt)).toBeUndefined();
    expect(logLines.filter((l) => l.includes(lateAttempt)).join('\n')).not.toMatch(
      /Bilal|97150000|Synthetic/,
    );

    await drain();
    clock.advance(DAY);
    await drain();
    expect(templatesSent(w)).toEqual(['appointment_reminder']); // still once
  });

  it('the same reminders, without maintenance, are sent at once (so the hold above is the maintenance and nothing else)', async () => {
    const w = await world('control');
    const p = await patient(w, 'Chandra Test');
    await remind(w, p, new Date(clock.now().getTime() + 10 * DAY));
    await drain();
    expect(templatesSent(w)).toEqual(['appointment_reminder']);
  });
});

// ====================================================================================================================
describe('criterion 4: the feed keeps running in maintenance', () => {
  it('a change recorded during maintenance is numbered and readable at once, while a held kind of the same tenant waits', async () => {
    const w = await world('feed');
    const p = await patient(w, 'Dina Test');
    await maintain(w.tenantId, true);
    const entityId = uuidv7();
    await t.db.withTenant(w.tenantId, (tx) =>
      recordChange(tx, registry, clock, {
        entityType: 'contact',
        entityId,
        entityVersion: 1,
        op: 'created',
        origin: 'user',
        correlationId: uuidv7(),
      }),
    );
    // a held kind in the same tenant, to show maintenance really is on while the feed runs
    const held = ((await remind(w, p, new Date(clock.now().getTime() + DAY))) as { attemptId: string })
      .attemptId;
    await drain();
    // the sequencer numbers an entry only once no older transaction is open anywhere on the server (other test files
    // run in parallel); otherwise it queues itself again one second later, and the TestClock never moves by itself
    let entries = await t.db.withTenant(w.tenantId, (tx) => readFeed(tx, 0n));
    // those other transactions end in real time, so each retry also waits a little real time (up to ~15 s in all)
    for (let i = 0; i < 60 && !entries.some((e) => e.entity_id === entityId); i++) {
      await new Promise((r) => setTimeout(r, 250));
      clock.advance(2_000);
      await drain();
      entries = await t.db.withTenant(w.tenantId, (tx) => readFeed(tx, 0n));
    }
    expect(entries.map((e) => e.entity_id)).toContain(entityId);
    // under load the sequencer may have queued itself again (an older transaction elsewhere): give it the same retries
    for (let i = 0; i < 60 && (await itemOf(w, FEED_SEQUENCE_KIND))?.state !== 'done'; i++) {
      await new Promise((r) => setTimeout(r, 250));
      clock.advance(2_000);
      await drain();
    }
    expect((await itemOf(w, FEED_SEQUENCE_KIND))?.state).toBe('done');
    expect(templatesSent(w)).toEqual([]);
    expect((await itemOf(w, SEND_KIND, held))?.state).toBe('ready');
  }, 60_000);
});

// ====================================================================================================================
describe('criterion 5: isolation of the work side', () => {
  it("tenant B in maintenance: tenant A's reminder is sent, its inbound message is processed and its feed is numbered; B's wait, and go after B reopens", async () => {
    const A = await world('iso-a');
    const B = await world('iso-b');
    const pa = await patient(A, 'Esra Test');
    const pb = await patient(B, 'Farid Test');
    await maintain(B.tenantId, true);
    await remind(A, pa, new Date(clock.now().getTime() + DAY));
    await remind(B, pb, new Date(clock.now().getTime() + DAY));
    const idA = await storeInbound(A, `97150000${phone++}`, 'Hello from A');
    const idB = await storeInbound(B, `97150000${phone++}`, 'Hello from B');
    await drain();
    await together();

    // A is a normal tenant: its reminder went, its message was processed and made its event
    expect(templatesSent(A)).toEqual(['appointment_reminder']);
    expect(await processed(A, idA)).toBe(true);
    expect(await eventCount(A, 'message.received')).toBe(1);
    // B is held: nothing sent, nothing processed, nothing of A in it
    expect(templatesSent(B)).toEqual([]);
    expect(await processed(B, idB)).toBe(false);
    expect(await eventCount(B, 'message.received')).toBe(0);

    await maintain(B.tenantId, false);
    await drain();
    expect(templatesSent(B)).toEqual(['appointment_reminder']);
    expect(await processed(B, idB)).toBe(true);
    expect(await eventCount(B, 'message.received')).toBe(1);
    expect(templatesSent(A)).toHaveLength(1); // A's was not sent a second time by B's reopening
    expect(await eventCount(A, 'message.received')).toBe(1);
  });
});

// ====================================================================================================================
describe('criterion 1: requests while a tenant is in maintenance', () => {
  let api: ApiHarness;
  let httpRegistry: WorkRegistry;
  let pool: WorkerPool;
  let mail: OutboxMailer;
  let invites: ReturnType<typeof createInviteService>;
  const keys = testKeys();
  const ADMIN = ['roles.manage', 'security.manage', 'locations.view'];
  const SECRET = 'test-app-secret-not-real';
  const add = { cidr: '127.0.0.0/8', label: 'office', acknowledge_lockout: true };

  beforeAll(async () => {
    mail = new OutboxMailer();
    const httpRuntime = composeRuntime(t.db, httpClock);
    httpRegistry = httpRuntime.registry;
    pool = new WorkerPool(t.db, httpRegistry, httpClock, {
      pool: 'b',
      workerId: 'maint-http',
      concurrency: 2,
    });
    const identity = createEmailCodeProvider({ db: t.db, clock: httpClock, mailer: mail, keys });
    invites = createInviteService({
      db: t.db,
      clock: httpClock,
      mailer: mail,
      keys,
      appOrigin: 'https://app.example.invalid',
    });
    api = await startApi(t.db, httpClock, {
      identity,
      invites,
      registry: httpRegistry,
      permissions: buildPermissionCatalogue(),
      webhooks: { appSecret: SECRET },
      rateLimit: { partnerPerMinute: 100_000, uiPerMinute: 100_000, preAuthPerMinute: 100_000 },
      configure: (s) => {
        registerFormSubmissionRoute(s.app, s.pipeline, { clock: httpClock, registry: httpRegistry });
        registerContactSearchRoutes(s.app, s.pipeline, { clock: httpClock });
      },
    });
  }, 60_000);
  afterAll(async () => {
    await api?.stop();
  });

  const httpMaintain = (tenantId: string, on: boolean) => maintain(tenantId, on, httpClock, httpRegistry);

  async function member(tn: Tenant, label: string, perms: string[]): Promise<string> {
    const email = `${label}-${++seq}@example.invalid`;
    const m = await addMember(t.db, keys, { tenantId: tn.tenantId, email });
    await grantPermissions(t.db, tn.tenantId, { kind: 'membership', id: m.membershipId }, perms);
    return email;
  }
  async function signIn(email: string): Promise<string> {
    expect((await post(api.base, '/v1/auth/code', { email })).status).toBe(202);
    const res = await post(api.base, '/v1/auth/session', { email, code: mail.codeFor(email) });
    expect(res.status).toBe(201);
    return cookieFrom(res);
  }
  const get = (cookie: string, path: string) => fetch(`${api.base}${path}`, { headers: { cookie } });
  const write = (cookie: string, path: string, body: unknown = add, key: string = uuidv7()) =>
    post(api.base, path, body, { cookie, 'idempotency-key': key });
  const remove = (cookie: string, path: string) =>
    fetch(`${api.base}${path}`, {
      method: 'DELETE',
      headers: { cookie, 'x-csrf-token': csrfOf(cookie), 'idempotency-key': uuidv7() },
    });
  const listAllow = async (cookie: string): Promise<Json[]> => {
    const res = await get(cookie, '/v1/security/ip-allowlist');
    expect(res.status).toBe(200);
    const b = (await res.json()) as Json;
    return Array.isArray(b) ? b : (b.items ?? b.data ?? []);
  };
  /** the 503 of a refused write: the code, the status and a positive whole-second Retry-After */
  async function expectMaintenance(res: Response): Promise<void> {
    expect(res.status).toBe(503);
    const retry = res.headers.get('retry-after');
    expect(retry, 'Retry-After header').toMatch(/^[1-9][0-9]*$/);
    expect(Number.isSafeInteger(Number(retry))).toBe(true);
    expect(await res.json()).toMatchObject({ code: 'tenant_maintenance', status: 503 });
  }

  it('a membership write answers 503 tenant_maintenance with Retry-After, a read answers 200, nothing is stored, and the same Idempotency-Key works after reopening', async () => {
    const tn = await makeTenant(t.db, `Maintenance http ${++seq}`);
    const cookie = await signIn(await member(tn, 'admin', ADMIN));
    const first = await write(cookie, '/v1/security/ip-allowlist'); // control: a normal tenant accepts it
    expect(first.status).toBe(201);
    const entry = (await first.json()) as { id: string };

    await httpMaintain(tn.tenantId, true);
    const key = uuidv7();
    await expectMaintenance(
      await write(cookie, '/v1/security/ip-allowlist', { ...add, cidr: '10.0.0.0/8', label: 'branch' }, key),
    );
    // DELETE is a write too
    const del = await remove(cookie, `/v1/security/ip-allowlist/${entry.id}?acknowledge_lockout=true`);
    await expectMaintenance(del);
    // reads work, and show that nothing was written or removed while the tenant was in maintenance
    expect((await get(cookie, '/v1/locations')).status).toBe(200);
    expect((await get(cookie, '/v1/auth/session')).status).toBe(200);
    expect(await listAllow(cookie)).toHaveLength(1);

    await httpMaintain(tn.tenantId, false);
    // the refused write did not burn its Idempotency-Key and was not replayed as a 503: the same key now creates it
    const again = await write(
      cookie,
      '/v1/security/ip-allowlist',
      { ...add, cidr: '10.0.0.0/8', label: 'branch' },
      key,
    );
    expect(again.status).toBe(201);
    expect(await listAllow(cookie)).toHaveLength(2);
    expect(
      (await remove(cookie, `/v1/security/ip-allowlist/${entry.id}?acknowledge_lockout=true`)).status,
    ).toBe(204);
  });

  it('sign-out still works in maintenance, and the session is really ended', async () => {
    const tn = await makeTenant(t.db, `Maintenance logout ${++seq}`);
    const cookie = await signIn(await member(tn, 'reception', ['locations.view']));
    await httpMaintain(tn.tenantId, true);
    expect((await get(cookie, '/v1/locations')).status).toBe(200);
    const out = await write(cookie, '/v1/auth/logout', {});
    expect([200, 204]).toContain(out.status);
    expect((await get(cookie, '/v1/auth/session')).status).toBe(401);
  });

  it('a service client write answers 503 with Retry-After, its read answers 200, and its write is accepted again after reopening', async () => {
    const tn = await makeTenant(t.db, `Maintenance client ${++seq}`);
    const formKey = `site-maint-${uuidv7()}`;
    await t.db.withTenant(tn.tenantId, (tx) =>
      createHostedForm(tx, { formKey, allowedOrigins: ['https://clinic.example.com'] }),
    );
    const clientId = `svc-maint-${seq}`;
    await makeServiceClient(t.db, tn.tenantId, clientId, ['forms.submit', 'locations.view']);
    const auth = async () => ({
      authorization: `Bearer ${await api.token({ tenantId: tn.tenantId, clientId })}`,
    });
    const submit = async (id: string) =>
      fetch(`${api.base}/v1/form-submissions`, {
        method: 'POST',
        headers: { ...(await auth()), 'content-type': 'application/json', 'idempotency-key': uuidv7() },
        body: JSON.stringify({
          form_key: formKey,
          submission_id: id,
          fields: { full_name: 'Synthetic Website Person', phone: '+971500000811' },
          consents: {},
        }),
      });
    expect((await submit('sub-maint-0001')).status).toBe(202); // control: it works while normal

    await httpMaintain(tn.tenantId, true);
    await expectMaintenance(await submit('sub-maint-0002'));
    expect((await fetch(`${api.base}/v1/locations`, { headers: await auth() })).status).toBe(200);
    const stored = async () =>
      t.db.withTenant(
        tn.tenantId,
        async (tx) => (await tx.db.selectFrom('inbound.inbox').select('vendor_event_id').execute()).length,
      );
    expect(await stored()).toBe(1); // only the one accepted before

    await httpMaintain(tn.tenantId, false);
    expect((await submit('sub-maint-0002')).status).toBe(202);
    expect(await stored()).toBe(2);
  });

  it('a webhook delivery in maintenance is accepted (200) and stored with its processing held, never refused', async () => {
    const tn = await makeTenant(t.db, `Maintenance webhook ${++seq}`);
    const phoneId = `phone-maint-${seq}`;
    await t.db.withConnector(tn.tenantId, (tx) => connectRoute(tx, 'whatsapp', phoneId));
    const messageId = `wamid.maint-${uuidv7()}`;
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-maint',
          changes: [
            {
              field: 'messages',
              value: { metadata: { phone_number_id: phoneId }, messages: [{ id: messageId, type: 'text' }] },
            },
          ],
        },
      ],
    });
    const deliver = () =>
      fetch(`${api.base}/webhooks/meta`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
        },
        body,
      });
    await httpMaintain(tn.tenantId, true);
    expect((await deliver()).status).toBe(200);
    const rows = await t.db.withTenant(tn.tenantId, (tx) =>
      tx.db.selectFrom('inbound.inbox').select(['id', 'vendor_event_id', 'processed']).execute(),
    );
    expect(rows.filter((r) => r.vendor_event_id === messageId)).toHaveLength(1);
    expect(rows.find((r) => r.vendor_event_id === messageId)?.processed).toBe(false);
    // the processing item is held: a pool run in maintenance does not claim it
    const waiting = await root.query<{ state: string }>(
      'select state from platform.work_item where tenant_id = $1 and kind = $2',
      [tn.tenantId, INBOUND_PROCESS_KIND],
    );
    expect(waiting.rows.map((r) => r.state)).toEqual(['ready']);
    await pool.runOnce();
    const still = await root.query<{ state: string }>(
      'select state from platform.work_item where tenant_id = $1 and kind = $2',
      [tn.tenantId, INBOUND_PROCESS_KIND],
    );
    expect(still.rows.map((r) => r.state)).toEqual(['ready']);
  });

  it("isolation: tenant B in maintenance changes nothing for tenant A (A writes 201 and reads its own, B's writes stay 503 and it reads its own)", async () => {
    const A = await makeTenant(t.db, `Maintenance iso A ${++seq}`);
    const B = await makeTenant(t.db, `Maintenance iso B ${++seq}`);
    const a = await signIn(await member(A, 'admin-a', ADMIN));
    const b = await signIn(await member(B, 'admin-b', ADMIN));
    await httpMaintain(B.tenantId, true);

    expect((await write(a, '/v1/security/ip-allowlist')).status).toBe(201);
    const aLocations = (await (await get(a, '/v1/locations')).json()) as Json;
    expect(JSON.stringify(aLocations)).toContain('Maintenance iso A');
    await expectMaintenance(await write(b, '/v1/security/ip-allowlist'));
    const bRes = await get(b, '/v1/locations');
    expect(bRes.status).toBe(200);
    const bText = JSON.stringify(await bRes.json());
    expect(bText).toContain('Maintenance iso B');
    expect(bText).not.toContain('Maintenance iso A');
    expect(await listAllow(a)).toHaveLength(1); // A's write is there
    expect(await listAllow(b)).toHaveLength(0); // B's was refused
    // a second administrator of A still signs in and writes
    expect(
      (
        await write(await signIn(await member(A, 'second-a', ADMIN)), '/v1/security/ip-allowlist', {
          ...add,
          cidr: '10.1.0.0/16',
        })
      ).status,
    ).toBe(201);
  });

  // ---- gaps found in review -------------------------------------------------------------------------------------------
  const rawOf = (cookie: string) => cookie.replace('__Host-crm_session=', '');
  const countsOf = (tenantId: string) =>
    t.db.withTenant(tenantId, async (tx) => {
      const n = async (table: string) =>
        Number(
          (await sql<{ n: string }>`select count(*)::text n from ${sql.table(table)}`.execute(tx.db)).rows[0]
            ?.n,
        );
      return {
        audit: await n('platform.audit_log'),
        feed: await n('platform.change_entry'),
        events: await n('platform.business_event'),
        idempotency: await n('platform.idempotency_record'),
      };
    });

  it('a refused write leaves no audit row, no change-feed entry, no event and no idempotency record; the same write after reopening leaves its audit row (so the count can move)', async () => {
    const tn = await makeTenant(t.db, `Maintenance traces ${++seq}`);
    const cookie = await signIn(await member(tn, 'admin', ADMIN));
    await httpMaintain(tn.tenantId, true);
    const before = await countsOf(tn.tenantId);
    await expectMaintenance(await write(cookie, '/v1/security/ip-allowlist'));
    await expectMaintenance(
      await write(cookie, '/v1/security/ip-allowlist', { ...add, cidr: '10.2.0.0/16' }),
    );
    expect(await countsOf(tn.tenantId)).toEqual(before);

    await httpMaintain(tn.tenantId, false);
    const reopened = await countsOf(tn.tenantId);
    expect((await write(cookie, '/v1/security/ip-allowlist')).status).toBe(201);
    const after = await countsOf(tn.tenantId);
    expect(after.audit).toBeGreaterThan(reopened.audit);
  });

  it('a search (a read sent as POST) works in maintenance and finds the tenant its own Contact; another tenant sees nothing of it', async () => {
    const A = await makeTenant(t.db, `Maintenance search A ${++seq}`);
    const B = await makeTenant(t.db, `Maintenance search B ${++seq}`);
    const locA = A.locationIds[0] as string;
    const locB = B.locationIds[0] as string;
    for (const [tn, loc, name] of [
      [A, locA, 'Maintsearch Alpha'],
      [B, locB, 'Maintsearch Beta'],
    ] as const)
      await t.db.withTenant(tn.tenantId, (tx) =>
        createContact(
          {
            tx,
            clock: httpClock,
            registry: httpRegistry,
            actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
            origin: 'user',
          },
          { name, locationId: loc },
        ),
      );
    const a = await signIn(await member(A, 'admin-a', [...ADMIN, 'contacts.view']));
    const b = await signIn(await member(B, 'admin-b', [...ADMIN, 'contacts.view']));
    const search = (cookie: string) =>
      write(cookie, '/v1/search', { entity_type: 'contact', name: 'Maintsearch' });
    // control: the search finds exactly its own tenant's Contact while normal
    const normal = (await (await search(a)).json()) as Json;
    expect(normal.data).toHaveLength(1);

    await httpMaintain(A.tenantId, true);
    const res = await search(a);
    expect(res.status).toBe(200);
    expect(JSON.stringify(((await res.json()) as Json).data)).toContain('Maintsearch Alpha');
    await expectMaintenance(await write(a, '/v1/security/ip-allowlist')); // while a real write is still refused
    const other = (await (await search(b)).json()) as Json;
    expect(JSON.stringify(other.data)).toContain('Maintsearch Beta');
    expect(JSON.stringify(other.data)).not.toContain('Alpha');
  });

  it('second factor in maintenance: enrolling and removing a factor answer 503, verifying with an enrolled one still works', async () => {
    const tn = await makeTenant(t.db, `Maintenance factor ${++seq}`);
    const cookie = rawOf(await signIn(await member(tn, 'admin', ADMIN)));
    const factor = await enrol(api, cookie); // while normal
    await httpMaintain(tn.tenantId, true);
    await expectMaintenance(await enrollBegin(api, cookie));
    await expectMaintenance(await removeCredential(api, cookie, factor.id));
    httpClock.advance(STEP_SECONDS * 1000); // a new code step, so the enrolment's code is not reused
    const ok = await verifyFactor(api, cookie, codeAt(factor.secret, httpClock.now()));
    expect(ok.ok, `verify answered ${ok.status}`).toBe(true);
    // the factor is still there: removing it after reopening works
    await httpMaintain(tn.tenantId, false);
    expect((await removeCredential(api, cookie, factor.id)).status).toBe(204);
  });

  it('redeeming an invite into a tenant in maintenance answers 503 tenant_maintenance, makes no session, and does not spend the link', async () => {
    const tn = await makeTenant(t.db, `Maintenance invite ${++seq}`);
    const email = `invitee-${++seq}@example.invalid`;
    await invites.invite({
      tenantId: tn.tenantId,
      email,
      invitedBy: tn.adminMembershipId as string,
      correlationId: uuidv7(),
    });
    const link = [...mail.invites].reverse().find((m) => m.to === email)?.link as string;
    const token = new URL(link).hash.slice(1);
    const sessions = async () =>
      Number(
        (await root.query('select count(*)::int n from iam.session where tenant_id = $1', [tn.tenantId]))
          .rows[0].n,
      );
    const used = async () =>
      (
        await root.query(
          'select used_at from iam.membership_invite where tenant_id = $1 order by created_at desc',
          [tn.tenantId],
        )
      ).rows.map((r) => r.used_at);
    const memberships = async () =>
      Number(
        (await root.query('select count(*)::int n from iam.membership where tenant_id = $1', [tn.tenantId]))
          .rows[0].n,
      );
    const [sessionsBefore, membershipsBefore] = [await sessions(), await memberships()];

    await httpMaintain(tn.tenantId, true);
    const refused = await post(api.base, '/v1/auth/invite', { token });
    await expectMaintenance(refused);
    expect(refused.headers.get('set-cookie')).toBeNull();
    expect(await sessions()).toBe(sessionsBefore);
    expect(await memberships()).toBe(membershipsBefore);
    expect((await used()).every((u) => u === null)).toBe(true);

    await httpMaintain(tn.tenantId, false);
    const ok = await post(api.base, '/v1/auth/invite', { token }); // the same link still works: it was not spent
    expect(ok.status).toBe(201);
    expect(await sessions()).toBe(sessionsBefore + 1);
  });
});
