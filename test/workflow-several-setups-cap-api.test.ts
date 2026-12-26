// M16-08d B4, the part that needs a visit and the real send path: a second marketing Setup of one automation, published over
// HTTP, is held by the messages-per-hour rule. The reason must be in the run history staff read (over HTTP, ids and codes only),
// and the next Setup must go on. The harness is the one of test/workflow-setups-run-visits.test.ts (real Contacts and
// Scheduling, the real send path, the simulated provider); only the PUBLISH is different: it goes through the real routes.
//
// Not covered: the other publish checks (workflow-several-setups-api.test.ts), the words for the code on the screen.
// Synthetic data only: reserved phone range 97150000xxxx.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  listContactPoints,
  registerContactGuards,
} from '../src/modules/contact/index.ts';
import { createWorkflowEngine } from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { PLANS } from '../src/platform/limits/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ContactRef,
  createSimulatedChannel,
  type MessagingChannel,
  type OutboundContent,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { createAccess } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { recordLog, recordMetrics } from './support/telemetry-capture.ts';
import { call, type Http, type Json } from './support/workflow-http.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = buildPermissionCatalogue();
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
registry.register(feedSequencerKind(clock, () => registry));
registry.register(idempotencyExpireKind(clock, () => registry)); // the routes keep their idempotency keys through it
const automation = new AutomationRegistry();

const logLines: string[] = [];
const destination = {
  write: (line: string) => {
    logLines.push(line);
    recordLog(line);
    return true;
  },
} as never;
const sims = new Map<string, SimulatedChannel>();
const marketingConsent = new Set<string>();
const outbox = new Map<string, { to: ContactRef; content: OutboundContent }>();
let engine: ReturnType<typeof createWorkflowEngine>;
const sendDeps = {
  registry,
  clock,
  metrics: new MetricsRegistry(),
  logger: createLogger({ clock, destination }),
  channelFor: (connectionId: string): MessagingChannel => {
    const s = sims.get(connectionId);
    if (!s) throw new Error('unknown connection');
    return s.channel;
  },
  consent: {
    canSend: async (
      _tx: TenantTx,
      a: { contactId?: string; category: 'transactional' | 'marketing' | 'none' },
    ) => (a.category === 'marketing' ? marketingConsent.has(a.contactId ?? '') : true),
  },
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
    keep: async (_tx: TenantTx, id: string, p: { to: ContactRef; content: OutboundContent }) => {
      outbox.set(id, p);
    },
    load: async (_tx: TenantTx, id: string) => {
      const p = outbox.get(id);
      if (!p) throw new Error('payload not found');
      return p;
    },
  },
  earliestSendTime: async (_p: string | undefined, now: Date) => now,
  staffTask: async () => undefined,
  alert: () => undefined,
  stepStillValid: (tx: TenantTx, a: { idempotencyKey: string }) =>
    engine.stepStillValid(tx, a.idempotencyKey),
} as unknown as SendDeps;
const send = createSendPath(sendDeps);
registry.register(sendKind(sendDeps));
automation.registerTrigger({
  name: 'booking.created',
  module: 'scheduling',
  eventType: 'booking.created',
  guards: ['booking_active', 'not_rebooked'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  entityType: 'booking',
  onLateEvent: 'start',
});
registerWorkflowMessaging(automation, { clock, registry, sendPath: () => send });
registerContactGuards(automation);

let t: TestDb;
let api: ApiHarness;
let h: Http;
let seq = 0;
let phone = 6000;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  engine = createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor: async () => {
      throw new Error('no executor');
    },
    planFor: async () => ({ ...PLANS.plan1, automation_actions_month: 10_000 }),
    log: createLogger({ clock, destination }).with({ tenantId: 'platform', correlationId: 'b4-engine' }),
  });
  // the real workflow routes over HTTP, on this file's registry, automation and send path
  api = await startApi(t.db, clock, {
    registry,
    permissions: catalogue,
    configure: (server) =>
      registerWorkflowRoutes(server.app, server.pipeline, {
        clock,
        registry,
        automation,
        identityKeys: keys,
      }),
  });
  h = { http: api } as unknown as Http;
}, 120_000);
afterAll(async () => {
  recordMetrics(sendDeps.metrics.snapshot());
  await api?.stop();
  await t?.dispose();
});
afterEach(async () => {
  const pg = await t.raw('postgres');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  marketingConsent.clear();
});

interface World {
  tenantId: string;
  locationId: string;
  serviceId: string;
  admin: { kind: 'membership'; id: string };
  cookie: string;
  connection: string;
  sim: SimulatedChannel;
}
async function world(label: string): Promise<World> {
  const tenant = await makeTenant(t.db, `B4 ${label}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `b4-${++seq}.example@example.invalid`,
  });
  const admin = { kind: 'membership' as const, id: m.membershipId };
  const cookie = await makeSession(t.db, tenant.tenantId, admin.id, clock.now(), [
    'workflows.view',
    'workflows.manage',
    'workflows.publish',
    'conversations.manage',
  ]);
  const sim = createSimulatedChannel({ clock });
  const connection = await t.db.withConnector(tenant.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-b4-${label}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_b4_${label}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_b4_${label}`.slice(0, 60),
    });
  });
  sims.set(connection, sim);
  const base = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select(['id']).executeTakeFirstOrThrow();
    const s = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connection}, ${l.id})`.execute(tx.db);
    for (const [name, meta, platform] of [
      ['appointment_reminder', 'UTILITY', 'transactional'],
      ['spring_offer', 'MARKETING', 'marketing'],
    ] as const) {
      sim.controls.setTemplate({
        providerTemplateId: `tp_${name}`,
        name,
        language: 'en',
        category: meta,
        status: 'APPROVED',
      });
      await registerTemplate(
        tx,
        {
          connection_id: connection,
          meta_status: 'APPROVED',
          template_name: name,
          language: 'en',
          meta_category: meta,
          platform_category: platform,
        },
        clock,
      );
    }
    return { locationId: l.id, serviceId: s.id };
  });
  return { tenantId: tenant.tenantId, admin, cookie, connection, sim, ...base };
}
const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
async function person(w: World, name: string): Promise<string> {
  return t.db.withTenant(w.tenantId, async (tx) => {
    const c = await createContact(ctxOf(tx), { name, locationId: w.locationId });
    await addContactPoint(ctxOf(tx), c.id, { kind: 'phone', value: `+97150000${phone++}` });
    return c.id;
  });
}
async function conversationOf(w: World, contactId: string): Promise<string> {
  return t.db.withTenant(w.tenantId, async (tx) => {
    const point = (await listContactPoints(tx, contactId)).filter((x) => x.kind === 'phone')[0];
    const digits = (point?.value ?? '').replace(/^\+/, '');
    return (
      await sql<{ id: string }>`
        insert into inbound.whatsapp_conversation
          (connection_id, contact_wa_id, last_inbound_at, window_expires_at, created_at, updated_at)
        values (${w.connection}, ${digits}, ${clock.now()}, ${new Date(clock.now().getTime() + DAY)},
                ${clock.now()}, ${clock.now()})
        returning id`.execute(tx.db)
    ).rows[0]?.id as string;
  });
}
async function book(w: World, contactIds: string[], startsAt: Date): Promise<string> {
  const resource = await t.db.withTenant(
    w.tenantId,
    async ({ db }) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ location_id: w.locationId, name: `Chair ${++seq}` })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  return t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await createBooking(
          tx,
          {
            clock,
            access: createAccess({ tx, catalogue, actor: w.admin, clock }),
            events: { bus, origin: 'user', correlationId: uuidv7() },
          },
          { locationId: w.locationId, serviceId: w.serviceId, startsAt, resourceIds: [resource], contactIds },
        )
      ).id,
  );
}
const poolB = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'b4-b', concurrency: 4 });
const poolA = () => new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'b4-a', concurrency: 4 });
async function drain(p: () => WorkerPool): Promise<void> {
  for (let i = 0; i < 100; i++) if ((await p().runOnce()).length === 0) return;
  throw new Error('queue did not drain');
}

const send1 = (id: string, template: string, category: string): Json => ({
  id,
  type: 'action',
  action: 'send_message',
  guards: ['booking_active'],
  params: { template, language: 'en', category, var_name: 'first_name' },
});
const mkSetup = (id: string, steps: Json[]): Json => ({ id, title: '', mode: 'none', conditions: [], steps });

describe('a second marketing Setup in the same hour, published over HTTP', () => {
  it('the first offer is sent; the second Setup is held by the hourly rule and says so in the run history; the third Setup (a reminder) still goes', async () => {
    logLines.length = 0;
    const w = await world('cap');
    const a = await person(w, 'Maryam Test');
    marketingConsent.add(a);
    const conv = await conversationOf(w, a);
    // the whole definition goes through the real create and publish routes
    const made = await call(h, w.cookie, 'POST', '/v1/workflows', {
      name: `offers ${uuidv7().slice(-6)}`,
      trigger_event: 'booking.created',
      definition: {
        setups: [
          mkSetup('s1', [send1('offer1', 'spring_offer', 'marketing')]),
          mkSetup('s2', [send1('offer2', 'spring_offer', 'marketing')]),
          mkSetup('s3', [send1('remind', 'appointment_reminder', 'transactional')]),
        ],
      },
    });
    expect(made.status, made.text).toBe(201);
    const wf = made.body.id as string;
    const published = await call(h, w.cookie, 'POST', `/v1/workflows/${wf}/publish`, {});
    expect(published.status, published.text).toBe(200);

    const first = new Date(clock.now().getTime() + DAY);
    first.setUTCMinutes(0, 0, 0);
    await book(w, [a], first);
    await drain(poolB);
    clock.set(new Date(first.getTime() - 2 * HOUR));
    await drain(poolA);

    // what reached the provider: the first offer and the reminder, not the second offer
    const templates = w.sim.controls.messages.map((m) =>
      m.request.content.kind === 'template' ? m.request.content.templateName : 'text',
    );
    expect(templates.sort()).toEqual(['appointment_reminder', 'spring_offer']);

    // a day has passed on the test clock: staff sign in again (the first session is idle by now)
    const staff = await makeSession(t.db, w.tenantId, w.admin.id, clock.now(), []);
    // what staff read: one run per Setup, the third Setup went on, and the second says WHY in the history
    const runs = await call(h, staff, 'GET', `/v1/workflows/${wf}/runs?limit=50`);
    expect(runs.status, runs.text).toBe(200);
    const rows = runs.body.data as { id: string; setup_id: string; state: string; reason: string | null }[];
    expect(rows.map((r) => r.setup_id).sort()).toEqual(['s1', 's2', 's3']);
    const detail = async (id: string) =>
      (await call(h, staff, 'GET', `/v1/workflows/${wf}/runs/${id}`)).body as {
        reason: string | null;
        steps: { step_id: string; outcome_code: string }[];
      };
    const words = async (setup: string) => {
      const row = rows.find((r) => r.setup_id === setup);
      const d = await detail(row?.id as string);
      return [row?.reason, d.reason, ...d.steps.map((s) => s.outcome_code)].filter(Boolean).join(' ');
    };
    expect(await words('s2'), 'the reason is in the history of the Setup that was held').toContain(
      'conversation_cap',
    );
    expect(await words('s1'), 'the Setup that was sent says nothing of it').not.toContain('conversation_cap');
    expect(await words('s3'), 'nor does the next Setup').not.toContain('conversation_cap');
    expect(rows.find((r) => r.setup_id === 's3')?.state, 'the next Setup went on').toBe('completed');

    // the conversation is flagged for staff, and the log has the reason code and the workflow id only
    const flag = await t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (
          await sql<{ automation_flag_code: string | null }>`
            select automation_flag_code from inbound.whatsapp_conversation where id = ${conv}`.execute(tx.db)
        ).rows[0],
    );
    expect(flag?.automation_flag_code).toBe('automation_cap_hour');
    const logged = logLines.filter((l) => l.includes('messaging.automation_cap')).map((l) => JSON.parse(l));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ reason_code: 'automation_cap_hour', ref_id: wf });
  });
});
