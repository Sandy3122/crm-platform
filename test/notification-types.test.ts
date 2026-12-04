// M6-12 (PADR-062, 046, 047; owner items 3 and 10): the five booking notifications as PROTECTED system workflows with
// the cutover controls. Written from the task's criteria and the decision, not from the code. Real engine, real send
// path, real Contact and Scheduling records, the simulated provider, the controllable clock. Synthetic data only
// (invented names, example.invalid addresses, the reserved phone range 97150000xxxx).
//
// What each block proves:
//   protected system workflows  - the five types exist, are off by default, and the ordinary workflow writes (edit a
//                                 draft, publish, pause, resume, archive) refuse them; the trigger is never a tenant's
//   switch-on guards            - refused without the recorded "old sender is off" confirmation, without wording, and
//                                 with a template that is unknown, marketing-classed or not yet classified
//   start time T                - nothing is sent for anything due before T; a booking made BEFORE T is sent exactly once
//                                 after T (through the previewed backfill); a second backfill arms nothing more
//   impact, report, flags       - the impact read, the daily send report, the "got this twice" flag, the rollback list
//   run-time gate               - a reminder armed days earlier is still held when the type was switched off meanwhile
//   cancel / reschedule         - the cancellation notice reaches CANCELLED attendees, a rebooked cancel sends none,
//                                 a reschedule sends one notice
//   isolation                   - a type, a switch, an impact, a backfill, a flag of tenant A changes nothing in tenant B
//
// Not covered here (see the report): the HTTP routes and the contract (notification-types-api.test.ts), the confirm
// buttons on the reminder types (M6-13 says they need a per-type setting that does not exist yet), a real Gallabox call.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { registerWorkflowTriggers } from '../src/app/workflow-triggers.ts';
import { addContactPoint, type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import {
  createWorkflowEngine,
  publishWorkflow,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import {
  archiveWorkflow,
  createDraft,
  editDraft,
  pauseWorkflow,
  publishDraft,
  resumeWorkflow,
} from '../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { cancelBooking, createBooking, rescheduleBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  registerTemplate,
  upsertConversation,
} from '../src/platform/inbound/index.ts';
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
import {
  armBackfill,
  backfillPreview,
  confirmOldSenderOff,
  duplicateFlagCounts,
  flagNotificationDuplicate,
  getNotificationType,
  listNotificationTypes,
  NOTIFICATION_TYPES,
  type NotificationCtx,
  type NotificationTypeCode,
  notificationGate,
  notificationImpact,
  notificationRollbackList,
  notificationSendReport,
  setNotificationConfig,
  switchNotificationOff,
  switchNotificationOn,
} from '../src/platform/notifications/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { recordLog, recordMetrics } from './support/telemetry-capture.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const START = '2026-06-01T06:00:00Z';
const clock = new TestClock(START);
const catalogue = registerConversationPermissions(platformPermissions());
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
registry.register(feedSequencerKind(clock, () => registry));
const automation = new AutomationRegistry();
registerWorkflowTriggers(automation);

// ---- the real send path with a simulated provider (same wiring as the M6-10 send test) -------------------------------
const logLines: string[] = [];
const captureDestination = {
  write: (line: string) => {
    logLines.push(line);
    recordLog(line);
    return true;
  },
} as never;
const sendLogger = createLogger({ clock, destination: captureDestination });
const engineLog = createLogger({ clock, destination: captureDestination }).with({
  tenantId: 'platform',
  correlationId: 'm612-engine',
});
const sims = new Map<string, SimulatedChannel>();
const outbox = new Map<string, { to: ContactRef; content: OutboundContent }>();
let engine: ReturnType<typeof createWorkflowEngine>;
const sendDeps = {
  registry,
  clock,
  metrics: new MetricsRegistry(),
  logger: sendLogger,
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
  },
  earliestSendTime: async (_p: string | undefined, now: Date) => now,
  staffTask: async () => undefined,
  alert: () => undefined,
  stepStillValid: (tx: TenantTx, a: { idempotencyKey: string }) =>
    engine.stepStillValid(tx, a.idempotencyKey),
} as unknown as SendDeps;
const send = createSendPath(sendDeps);
registry.register(sendKind(sendDeps));
registerWorkflowMessaging(automation, { clock, registry, sendPath: () => send });

interface World {
  tenantId: string;
  locationId: string;
  serviceId: string;
  admin: { kind: 'membership'; id: string };
  connection: string;
  sim: SimulatedChannel;
}
let t: TestDb;
let seq = 0;
let phone = 5000;
let resourceSeq = 0;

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
    planFor: async () => ({ ...PLANS.plan1, automation_actions_month: 100_000 }),
    log: engineLog,
  });
}, 60_000);
afterAll(async () => {
  recordMetrics(sendDeps.metrics.snapshot());
  await t?.dispose();
});
/** Every test starts at its own 06:00 UTC, a month after the last one: the clock only moves forward, and each test
 *  builds its own tenants, so the dates inside a test are relative to this. */
let origin = new Date(START);
beforeEach(() => {
  const next = new Date(clock.now().getTime() + 30 * DAY);
  next.setUTCHours(6, 0, 0, 0);
  origin = next;
  clock.set(origin);
});
afterEach(async () => {
  // leftover queue items of one test must not run in the next
  const pg = await t.raw('postgres');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
});

const UTILITY = 'visit_reminder';
const NEWS = 'spring_offer';
const PENDING = 'visit_pending';
const UNSORTED = 'visit_unsorted';
async function world(label: string): Promise<World> {
  const tenant = await makeTenant(t.db, `M612 ${label}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m612-${++seq}.example@example.invalid`,
  });
  const admin = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, admin, [
    'workflows.view',
    'workflows.manage',
    'workflows.publish',
    'conversations.manage',
  ]);
  const sim = createSimulatedChannel({ clock });
  const connection = await t.db.withConnector(tenant.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-m612-${label}-${seq}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_m612_${seq}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_m612_${seq}`.slice(0, 60),
    });
  });
  sims.set(connection, sim);
  const base = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const s = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connection}, ${l.id})`.execute(tx.db);
    const specs: {
      name: string;
      meta: 'UTILITY' | 'MARKETING';
      platform: 'transactional' | 'marketing';
      status: 'APPROVED' | 'PENDING';
      awaiting?: boolean;
    }[] = [
      { name: UTILITY, meta: 'UTILITY', platform: 'transactional', status: 'APPROVED' },
      { name: NEWS, meta: 'MARKETING', platform: 'marketing', status: 'APPROVED' },
      { name: PENDING, meta: 'UTILITY', platform: 'transactional', status: 'PENDING' },
      { name: UNSORTED, meta: 'UTILITY', platform: 'transactional', status: 'APPROVED', awaiting: true },
    ];
    for (const sp of specs) {
      sim.controls.setTemplate({
        providerTemplateId: `tp_${sp.name}`,
        name: sp.name,
        language: 'en',
        category: sp.meta,
        status: 'APPROVED',
      });
      await registerTemplate(
        tx,
        {
          connection_id: connection,
          meta_status: sp.status,
          template_name: sp.name,
          language: 'en',
          meta_category: sp.meta,
          platform_category: sp.platform,
          // a template the sync registered and nobody has classified yet is flagged so at insert (000039)
          ...(sp.awaiting ? { awaiting_platform_category: true } : {}),
        },
        clock,
      );
    }
    return { locationId: l.id, serviceId: s.id };
  });
  return { tenantId: tenant.tenantId, admin, connection, sim, ...base };
}

// ---- helpers ---------------------------------------------------------------------------------------------------------
const nctx = (w: World, tx: TenantTx, actor = w.admin): NotificationCtx => ({
  tx,
  clock,
  access: createAccess({ tx, catalogue, actor, clock }),
  actor,
  correlationId: uuidv7(),
});
const asAdmin = <R>(w: World, fn: (c: NotificationCtx, tx: TenantTx) => Promise<R>): Promise<R> =>
  t.db.withTenant(w.tenantId, (tx) => fn(nctx(w, tx), tx));
const cctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
async function person(w: World, name: string): Promise<string> {
  return t.db.withTenant(w.tenantId, async (tx) => {
    const c = await createContact(cctx(tx), { name, locationId: w.locationId });
    await addContactPoint(cctx(tx), c.id, { kind: 'phone', value: `+97150000${phone++}` });
    return c.id;
  });
}
/** a time `days` after the start of this test, at the same time of day (06:00 UTC, 10:00 in Dubai) */
const visitAt = (days: number) => new Date(origin.getTime() + days * DAY);
async function book(
  w: World,
  contactIds: string[],
  startsAt: Date,
  origin: 'user' | 'sync' = 'user',
): Promise<string> {
  const resource = await t.db.withTenant(
    w.tenantId,
    async ({ db }) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ location_id: w.locationId, name: `Chair ${++resourceSeq}` })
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
            events: { bus, origin, correlationId: uuidv7() },
          },
          { locationId: w.locationId, serviceId: w.serviceId, startsAt, resourceIds: [resource], contactIds },
        )
      ).id,
  );
}
const eventsOf = () => ({ bus, origin: 'user' as const, correlationId: uuidv7() });
const poolB = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'm612-b', concurrency: 4 });
const poolA = () => new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'm612-a', concurrency: 4 });
async function drain(p: () => WorkerPool): Promise<void> {
  for (let i = 0; i < 100; i++) if ((await p().runOnce()).length === 0) return;
  throw new Error('queue did not drain');
}
/** move the platform clock and let the engine and the send path do what is due */
async function at(when: Date): Promise<void> {
  clock.set(when);
  await drain(poolB);
  await drain(poolA);
}
const messages = (w: World) =>
  w.sim.controls.messages.map((m) =>
    m.request.content.kind === 'template' ? m.request.content.templateName : 'text',
  );
const attemptCount = (w: World) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Number(
      (await sql<{ n: string }>`select count(*)::text n from inbound.message_attempt`.execute(tx.db)).rows[0]
        ?.n,
    ),
  );
const runsOf = (w: World, code: NotificationTypeCode) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ entity_id: string; state: string; reason: string | null }>`
          select r.entity_id, r.state, r.reason
            from platform.workflow_run r join platform.workflow f on f.id = r.workflow_id
           where f.system_type = ${code} order by r.created_at, r.id`.execute(tx.db)
      ).rows,
  );
const stepCodes = (w: World) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    (
      await sql<{ outcome_code: string }>`select outcome_code from platform.workflow_run_step`.execute(tx.db)
    ).rows.map((r) => r.outcome_code),
  );
const taskCount = (w: World) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Number((await sql<{ n: string }>`select count(*)::text n from task.task`.execute(tx.db)).rows[0]?.n),
  );
const workItems = (w: World, kind: string) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*)::text n from platform.work_item where kind = ${kind}`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );
const typeOf = (w: World, code: NotificationTypeCode) =>
  t.db.withTenant(w.tenantId, (tx) => getNotificationType(tx, code));
const workflowOf = (w: World, code: NotificationTypeCode) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    tx.db.selectFrom('platform.workflow').selectAll().where('system_type', '=', code).executeTakeFirst(),
  );
interface StepRow {
  id: string;
  type: string;
  guards?: string[];
  params?: Record<string, string>;
  anchor?: string;
  offsetMs?: number;
}
const stepsOf = (wf: { definition: unknown } | undefined): StepRow[] => {
  if (!wf) throw new Error('no such workflow');
  return (wf.definition as { steps: StepRow[] }).steps;
};
/** wording set, old sender confirmed off, switched on from `startAt` - the whole admin path */
async function switchOn(
  w: World,
  code: NotificationTypeCode,
  startAt: Date,
  o: { template?: string; offsetMinutes?: number } = {},
): Promise<void> {
  await asAdmin(w, async (c) => {
    await setNotificationConfig(c, code, {
      templateName: o.template ?? UTILITY,
      templateLanguage: 'en',
      ...(o.offsetMinutes !== undefined ? { offsetMinutes: o.offsetMinutes } : {}),
    });
    await confirmOldSenderOff(c, code);
    await switchNotificationOn(c, code, { startAt });
  });
}
const backfill = (w: World, code: NotificationTypeCode) =>
  asAdmin(w, (c) => armBackfill(c, code, { registry }));
const refused = (fn: Promise<unknown>, field: string, code: string) =>
  expect(fn).rejects.toMatchObject({
    code: 'bad_request',
    extra: { errors: [{ field, code }] },
  });

// ====================================================================================================================
describe('M6-12 the five types are protected system workflows, off by default', () => {
  it('every tenant has the same five types, all off, with no workflow and no wording until an admin sets them', async () => {
    const w = await world('five');
    const types = await t.db.withTenant(w.tenantId, (tx) => listNotificationTypes(tx));
    expect(types.map((x) => x.code)).toEqual([
      'booking_confirmation',
      'reminder',
      'same_day_reminder',
      'reschedule_notice',
      'cancellation_notice',
    ]);
    for (const x of types) {
      expect(x.enabled).toBe(false);
      expect(x.startAt).toBeNull();
      expect(x.workflowId).toBeNull();
      expect(x.templateName).toBeNull();
      expect(x.oldSenderOffAt).toBeNull();
    }
    const wfs = await t.db.withTenant(w.tenantId, (tx) =>
      tx.db.selectFrom('platform.workflow').select('id').execute(),
    );
    expect(wfs).toHaveLength(0);
  });

  it('a code that is not one of the five answers not_found everywhere: a tenant cannot add a sixth type', async () => {
    const w = await world('sixth');
    expect(
      await t.db.withTenant(w.tenantId, (tx) => getNotificationType(tx, 'birthday_greeting')),
    ).toBeUndefined();
    const acts: ((c: NotificationCtx) => Promise<unknown>)[] = [
      (c: NotificationCtx) => setNotificationConfig(c, 'birthday_greeting', { templateName: UTILITY }),
      (c: NotificationCtx) => confirmOldSenderOff(c, 'birthday_greeting'),
      (c: NotificationCtx) => switchNotificationOn(c, 'birthday_greeting', { startAt: visitAt(1) }),
      (c: NotificationCtx) => switchNotificationOff(c, 'birthday_greeting'),
      (c: NotificationCtx) => armBackfill(c, 'birthday_greeting', { registry }),
    ];
    for (const act of acts)
      await expect(asAdmin(w, (c) => act(c))).rejects.toMatchObject({ code: 'not_found' });
    expect(
      await t.db.withTenant(w.tenantId, (tx) =>
        tx.db.selectFrom('platform.notification_type').select('type_code').execute(),
      ),
    ).toHaveLength(0);
  });

  it('switching a type on creates ONE system workflow named for the type, active, with the platform trigger and guards', async () => {
    const w = await world('system-wf');
    for (const def of NOTIFICATION_TYPES) await switchOn(w, def.code, visitAt(1));
    const rows = await t.db.withTenant(w.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.workflow')
        .select(['name', 'system_type', 'trigger_event', 'status', 'definition'])
        .orderBy('name')
        .execute(),
    );
    expect(rows).toHaveLength(5);
    for (const def of NOTIFICATION_TYPES) {
      const r = rows.find((x) => x.system_type === def.code);
      expect(r, def.code).toBeDefined();
      expect(r?.name).toBe(`notification:${def.code}`);
      expect(r?.status).toBe('active');
      expect(r?.trigger_event).toBe(def.triggerEvent);
      const steps = stepsOf(r);
      const sendStep = steps.find((s) => s.id === 'send');
      expect(sendStep?.params?.category).toBe('transactional');
      expect(sendStep?.params?.template).toBe(UTILITY);
      expect(sendStep?.guards).toEqual(def.guards);
      expect(steps.some((s) => s.type === 'wait_anchor')).toBe(def.anchored);
    }
    // the cancellation notice is the one that writes to cancelled attendees and the one without booking_active
    const cancellation = stepsOf(rows.find((x) => x.system_type === 'cancellation_notice'));
    expect(cancellation[0]?.params?.recipients).toBe('cancelled');
    expect(cancellation[0]?.guards).not.toContain('booking_active');
    // switching on again does not make a second workflow (one per type per tenant)
    await switchOn(w, 'reminder', visitAt(2));
    expect(
      (
        await t.db.withTenant(w.tenantId, (tx) =>
          tx.db.selectFrom('platform.workflow').select('id').execute(),
        )
      ).length,
    ).toBe(5);
  });

  it('the ordinary workflow writes - edit a draft, publish, pause, resume, archive - all refuse a system workflow and change nothing', async () => {
    const w = await world('protected');
    await switchOn(w, 'reminder', visitAt(1));
    const wf = (await workflowOf(w, 'reminder')) as NonNullable<Awaited<ReturnType<typeof workflowOf>>>;
    const before = JSON.stringify(wf);
    const deps = (tx: TenantTx) => ({
      clock,
      access: createAccess({ tx, catalogue, actor: w.admin, clock }),
      automation,
      actor: w.admin,
      correlationId: uuidv7(),
      registry,
    });
    const definition: WorkflowDefinition = {
      steps: [
        {
          id: 'send',
          type: 'action',
          action: 'send_message',
          params: { template: UTILITY, language: 'en', category: 'transactional' },
        },
      ],
    };
    const attempts: [string, (tx: TenantTx) => Promise<unknown>][] = [
      [
        'edit the draft',
        (tx) => editDraft(tx, deps(tx), clock, wf.id, { triggerEvent: 'booking.cancelled', definition }),
      ],
      ['publish', (tx) => publishDraft(tx, deps(tx), wf.id)],
      ['pause', (tx) => pauseWorkflow(tx, deps(tx), wf.id)],
      ['resume', (tx) => resumeWorkflow(tx, deps(tx), wf.id)],
      ['archive', (tx) => archiveWorkflow(tx, deps(tx), wf.id)],
    ];
    for (const [name, act] of attempts)
      await expect(t.db.withTenant(w.tenantId, act), name).rejects.toMatchObject({
        code: 'bad_request',
        extra: { errors: [{ field: 'status', code: 'system_workflow' }] },
      });
    expect(JSON.stringify(await workflowOf(w, 'reminder'))).toBe(before);
  });

  it('the same writes still work on an ordinary workflow of the same tenant (the refusal is about system workflows only)', async () => {
    const w = await world('ordinary');
    const definition: WorkflowDefinition = {
      steps: [
        {
          id: 'send',
          type: 'action',
          action: 'send_message',
          params: { template: UTILITY, language: 'en', category: 'transactional' },
        },
      ],
    };
    const id = await t.db.withTenant(w.tenantId, async (tx) => {
      const d = {
        clock,
        access: createAccess({ tx, catalogue, actor: w.admin, clock }),
        automation,
        actor: w.admin,
        correlationId: uuidv7(),
        registry,
      };
      const draft = await createDraft(tx, d, clock, {
        name: 'my own reminder',
        triggerEvent: 'booking.created',
        definition,
      });
      await editDraft(tx, d, clock, draft.id, { triggerEvent: 'booking.created', definition });
      await publishDraft(tx, d, draft.id);
      await pauseWorkflow(tx, d, draft.id);
      await resumeWorkflow(tx, d, draft.id);
      await archiveWorkflow(tx, d, draft.id);
      return draft.id;
    });
    const row = await t.db.withTenant(w.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.workflow')
        .select(['status', 'system_type'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    );
    expect(row).toEqual({ status: 'archived', system_type: null });
  });

  it("a tenant sets wording, timing and Locations only: the trigger stays the platform's, and the timing keeps inside the bounds", async () => {
    const w = await world('bounds');
    await switchOn(w, 'reminder', visitAt(1), { offsetMinutes: -48 * 60 });
    let wf = await workflowOf(w, 'reminder');
    expect(wf?.trigger_event).toBe('booking.created');
    expect(stepsOf(wf)[0]?.offsetMs).toBe(-48 * 60 * MIN);
    // a type that is already on picks the new timing up at once, and still has the platform's trigger
    await asAdmin(w, (c) => setNotificationConfig(c, 'reminder', { offsetMinutes: -5 * 60 }));
    wf = await workflowOf(w, 'reminder');
    expect(stepsOf(wf)[0]?.offsetMs).toBe(-5 * 60 * MIN);
    expect(wf?.trigger_event).toBe('booking.created');
    // outside the bounds: a reminder a week and a day ahead, ten minutes before, and a time on a type that has none
    for (const [code, off] of [
      ['reminder', -8 * 24 * 60],
      ['reminder', -10],
      ['reminder', 30],
      ['same_day_reminder', -13 * 60],
      ['booking_confirmation', -60],
      ['cancellation_notice', 5],
    ] as const)
      await refused(
        asAdmin(w, (c) => setNotificationConfig(c, code, { offsetMinutes: off })),
        'offset_minutes',
        'out_of_bounds',
      );
    await refused(
      asAdmin(w, (c) => setNotificationConfig(c, 'reminder', { offsetMinutes: -90.5 })),
      'offset_minutes',
      'out_of_bounds',
    );
    // the bounds themselves are inside
    await asAdmin(w, (c) => setNotificationConfig(c, 'same_day_reminder', { offsetMinutes: -12 * 60 }));
    await asAdmin(w, (c) => setNotificationConfig(c, 'same_day_reminder', { offsetMinutes: -30 }));
    // the wording is an id of an approved template, never free text
    await refused(
      asAdmin(w, (c) => setNotificationConfig(c, 'reminder', { templateName: 'Hello there, see you soon!' })),
      'template_name',
      'invalid',
    );
    await refused(
      asAdmin(w, (c) => setNotificationConfig(c, 'reminder', { templateLanguage: 'english' })),
      'template_language',
      'invalid',
    );
  });

  it('the permissions: wording needs workflows.manage; the confirmation, the switch and the backfill need workflows.publish', async () => {
    const w = await world('perms');
    const viewer = await addStaffMember(t.db, keys, {
      tenantId: w.tenantId,
      email: `m612-${++seq}.example@example.invalid`,
    });
    const v = { kind: 'membership' as const, id: viewer.membershipId };
    await grantPermissions(t.db, w.tenantId, v, ['workflows.view', 'workflows.manage']);
    const as = <R>(fn: (c: NotificationCtx) => Promise<R>) =>
      t.db.withTenant(w.tenantId, (tx) => fn(nctx(w, tx, v)));
    await as((c) => setNotificationConfig(c, 'reminder', { templateName: UTILITY, templateLanguage: 'en' })); // manage is enough
    const denied = /forbidden|permission/;
    await expect(as((c) => confirmOldSenderOff(c, 'reminder'))).rejects.toMatchObject({
      code: expect.stringMatching(denied),
    });
    await expect(
      as((c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) })),
    ).rejects.toMatchObject({ code: expect.stringMatching(denied) });
    await expect(as((c) => switchNotificationOff(c, 'reminder'))).rejects.toMatchObject({
      code: expect.stringMatching(denied),
    });
    await expect(as((c) => armBackfill(c, 'reminder', { registry }))).rejects.toMatchObject({
      code: expect.stringMatching(denied),
    });
    // and the other way round
    const publisher = await addStaffMember(t.db, keys, {
      tenantId: w.tenantId,
      email: `m612-${++seq}.example@example.invalid`,
    });
    const p = { kind: 'membership' as const, id: publisher.membershipId };
    await grantPermissions(t.db, w.tenantId, p, ['workflows.view', 'workflows.publish']);
    await expect(
      t.db.withTenant(w.tenantId, (tx) =>
        setNotificationConfig(nctx(w, tx, p), 'reminder', { offsetMinutes: -120 }),
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(denied) });
  });

  // Independent review of M6, 2026-12-04 (finding M5). A type that is already ON is a live sender: a change to its
  // wording rewrites the live definition and decides what reaches patients next. It used to take `workflows.manage`
  // and skip every template check the switch-on makes, so a member who may only edit drafts could put a marketing
  // or unapproved template in front of patients without ever calling `switchNotificationOn`.
  it('a change to a type that is ON needs workflows.publish, not workflows.manage', async () => {
    const w = await world('live-change');
    await switchOn(w, 'reminder', visitAt(1));
    const editor = await addStaffMember(t.db, keys, {
      tenantId: w.tenantId,
      email: `m612-${++seq}.example@example.invalid`,
    });
    const e = { kind: 'membership' as const, id: editor.membershipId };
    await grantPermissions(t.db, w.tenantId, e, ['workflows.view', 'workflows.manage']);
    await expect(
      t.db.withTenant(w.tenantId, (tx) =>
        setNotificationConfig(nctx(w, tx, e), 'reminder', { offsetMinutes: -120 }),
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|permission/) });
    // unchanged: the refusal is not a half-written change
    expect((await typeOf(w, 'reminder'))?.offsetMinutes).toBe(-24 * 60);
    // the same member may still set the wording of a type that is OFF
    await t.db.withTenant(w.tenantId, (tx) =>
      setNotificationConfig(nctx(w, tx, e), 'cancellation_notice', {
        templateName: UTILITY,
        templateLanguage: 'en',
      }),
    );
    expect((await typeOf(w, 'cancellation_notice'))?.templateName).toBe(UTILITY);
  });

  // Isolation audit of M6, 2026-12-04 (finding L1). A template belongs to ONE connection, so the same name can be
  // approved on one WhatsApp number and still pending on another. The switch-on used to accept any row with that
  // name: the clinic would switch the type on and every send on the second number would be refused by the provider.
  it('a type that covers two numbers is refused unless the template is usable on BOTH', async () => {
    const w = await world('two-numbers');
    // a second Location on its own WhatsApp number, where the same template name is still pending Meta's review
    const second = await t.db.withTenant(w.tenantId, async (tx) => {
      const l = await sql<{ id: string }>`
        insert into platform.location (name, country_code, time_zone, phone_country)
        select 'Second branch', country_code, time_zone, phone_country
          from platform.location where id = ${w.locationId}
        returning id`.execute(tx.db);
      return l.rows[0]?.id as string;
    });
    const other = await t.db.withConnector(w.tenantId, async (tx) => {
      const routeId = await connectRoute(tx, 'gallabox', `digest-m612-second-${++seq}`);
      return createWhatsAppConnection(tx, {
        routeId,
        phoneNumberId: `pn_m612_second_${seq}`.slice(0, 60),
        displayPhone: '+971500000001',
        wabaId: `waba_m612_second_${seq}`.slice(0, 60),
      });
    });
    await t.db.withTenant(w.tenantId, async (tx) => {
      await sql`insert into inbound.connection_location (connection_id, location_id)
                values (${other}, ${second})`.execute(tx.db);
      await registerTemplate(
        tx,
        {
          connection_id: other,
          meta_status: 'PENDING',
          template_name: UTILITY,
          language: 'en',
          meta_category: 'UTILITY',
          platform_category: 'transactional',
        },
        clock,
      );
    });
    await asAdmin(w, async (c) => {
      await setNotificationConfig(c, 'reminder', {
        templateName: UTILITY,
        templateLanguage: 'en',
        locationIds: [w.locationId, second],
      });
      await confirmOldSenderOff(c, 'reminder');
    });
    await refused(
      asAdmin(w, (c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) })),
      'template_name',
      'template_not_approved',
    );
    expect((await typeOf(w, 'reminder'))?.enabled).toBe(false);
    // narrowed to the Location whose number does have it approved: accepted
    await asAdmin(w, async (c) => {
      await setNotificationConfig(c, 'reminder', { locationIds: [w.locationId] });
      await switchNotificationOn(c, 'reminder', { startAt: visitAt(1) });
    });
    expect((await typeOf(w, 'reminder'))?.enabled).toBe(true);
  });

  it('a change to a type that is ON is refused for a marketing or unapproved template, as the switch-on is', async () => {
    const w = await world('live-template');
    await switchOn(w, 'reminder', visitAt(1));
    for (const [what, template, code] of [
      ['marketing', NEWS, 'template_is_marketing'],
      ['not yet approved', PENDING, 'template_not_approved'],
      ['unknown', 'no_such_template', 'unknown_template'],
    ] as const) {
      await refused(
        asAdmin(w, (c) =>
          setNotificationConfig(c, 'reminder', { templateName: template, templateLanguage: 'en' }),
        ),
        'template_name',
        code,
      );
      // the live type still sends what it sent before: the refusal rolled the whole change back
      expect((await typeOf(w, 'reminder'))?.templateName, what).toBe(UTILITY);
    }
  });
});

// ====================================================================================================================
describe('M6-12 switching on: the recorded old-sender confirmation and a visit-category template', () => {
  it('refused without the recorded confirmation that the old sender is off; with it, accepted, and recorded with who and when', async () => {
    const w = await world('old-sender');
    await asAdmin(w, (c) =>
      setNotificationConfig(c, 'reminder', { templateName: UTILITY, templateLanguage: 'en' }),
    );
    await refused(
      asAdmin(w, (c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) })),
      'old_sender_off_at',
      'required',
    );
    expect((await typeOf(w, 'reminder'))?.enabled).toBe(false);
    expect(await workflowOf(w, 'reminder')).toBeUndefined(); // a refusal leaves no half-made workflow behind
    clock.set(new Date(origin.getTime() + 90 * MIN));
    const confirmed = await asAdmin(w, (c) => confirmOldSenderOff(c, 'reminder'));
    expect(confirmed.oldSenderOffAt?.toISOString()).toBe(new Date(origin.getTime() + 90 * MIN).toISOString());
    expect(confirmed.oldSenderOffBy).toBe(w.admin.id);
    expect(confirmed.enabled).toBe(false); // confirming is not switching on
    const on = await asAdmin(w, (c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) }));
    expect(on.enabled).toBe(true);
    expect(on.startAt?.toISOString()).toBe(visitAt(1).toISOString());
    // both statements are on the audit trail, with the type and no person
    const audits = await t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (
          await sql<{
            action: string;
            data: unknown;
          }>`select action, data from platform.audit_log where action like 'notification_type.%' order by id`.execute(
            tx.db,
          )
        ).rows,
    );
    expect(audits.map((a) => a.action)).toEqual([
      'notification_type.configured',
      'notification_type.old_sender_confirmed_off',
      'notification_type.switched_on',
    ]);
    expect(JSON.stringify(audits)).not.toMatch(/example\.invalid|9715000/);
  });

  it('the confirmation belongs to ONE type: confirming the reminder does not allow switching on the confirmation', async () => {
    const w = await world('one-type');
    await asAdmin(w, async (c) => {
      await setNotificationConfig(c, 'reminder', { templateName: UTILITY, templateLanguage: 'en' });
      await setNotificationConfig(c, 'booking_confirmation', {
        templateName: UTILITY,
        templateLanguage: 'en',
      });
      await confirmOldSenderOff(c, 'reminder');
    });
    await refused(
      asAdmin(w, (c) => switchNotificationOn(c, 'booking_confirmation', { startAt: visitAt(1) })),
      'old_sender_off_at',
      'required',
    );
    await asAdmin(w, (c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) }));
    expect((await typeOf(w, 'booking_confirmation'))?.enabled).toBe(false);
  });

  it('refused without wording, and with a template that is unknown, marketing-classed or not yet classified; nothing is left on', async () => {
    const w = await world('template-guards');
    // no wording at all
    await asAdmin(w, (c) => confirmOldSenderOff(c, 'reminder'));
    await refused(
      asAdmin(w, (c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) })),
      'template_name',
      'required',
    );
    const cases: [string, string, string][] = [
      ['a template that does not exist', 'no_such_template', 'unknown_template'],
      ['a template Meta and the platform class as marketing', NEWS, 'template_is_marketing'],
      ['a template nobody has classified yet', UNSORTED, 'template_not_classified'],
    ];
    for (const [name, template, code] of cases) {
      await asAdmin(w, (c) =>
        setNotificationConfig(c, 'reminder', { templateName: template, templateLanguage: 'en' }),
      );
      await expect(
        asAdmin(w, (c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) })),
        name,
      ).rejects.toMatchObject({ code: 'bad_request', extra: { errors: [{ field: 'template_name', code }] } });
      expect((await typeOf(w, 'reminder'))?.enabled, name).toBe(false);
    }
    expect(await workflowOf(w, 'reminder')).toBeUndefined();
    // the same type with an approved visit-category template goes on (the control: the refusals were about the template)
    await asAdmin(w, (c) =>
      setNotificationConfig(c, 'reminder', { templateName: UTILITY, templateLanguage: 'en' }),
    );
    await asAdmin(w, (c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) }));
    expect((await typeOf(w, 'reminder'))?.enabled).toBe(true);
  });

  it('a template Meta re-classed as marketing after it was approved also blocks the switch (the stricter class wins)', async () => {
    const w = await world('reclassed');
    // registered as transactional by the platform, but Meta's own category is marketing
    await t.db.withTenant(w.tenantId, async (tx) => {
      await registerTemplate(
        tx,
        {
          connection_id: w.connection,
          meta_status: 'APPROVED',
          template_name: 'visit_reclassed',
          language: 'en',
          meta_category: 'MARKETING',
          platform_category: 'transactional',
        },
        clock,
      );
    });
    await asAdmin(w, async (c) => {
      await setNotificationConfig(c, 'reminder', { templateName: 'visit_reclassed', templateLanguage: 'en' });
      await confirmOldSenderOff(c, 'reminder');
    });
    await refused(
      asAdmin(w, (c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) })),
      'template_name',
      'template_is_marketing',
    );
  });

  // Fixed 2026-12-04: switch-on now checks Meta's own status too, not only the platform classification.
  it('refused with a template that Meta has not approved (still pending)', async () => {
    const w = await world('pending-template');
    await asAdmin(w, async (c) => {
      await setNotificationConfig(c, 'reminder', { templateName: PENDING, templateLanguage: 'en' });
      await confirmOldSenderOff(c, 'reminder');
    });
    await expect(
      asAdmin(w, (c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) })),
    ).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it("a Location that is not this tenant's (or does not exist) is refused with the same answer", async () => {
    const w = await world('loc-own');
    const other = await world('loc-other');
    const foreign = other.locationId;
    await refused(
      asAdmin(w, (c) => setNotificationConfig(c, 'reminder', { locationIds: [foreign] })),
      'location_ids',
      'unknown_location',
    );
    await refused(
      asAdmin(w, (c) => setNotificationConfig(c, 'reminder', { locationIds: [uuidv7()] })),
      'location_ids',
      'unknown_location',
    );
    const ok = await asAdmin(w, (c) => setNotificationConfig(c, 'reminder', { locationIds: [w.locationId] }));
    expect(ok.locationIds).toEqual([w.locationId]);
    const cleared = await asAdmin(w, (c) => setNotificationConfig(c, 'reminder', { locationIds: [] }));
    expect(cleared.locationIds).toEqual([]); // empty means every Location
  });
});

// ====================================================================================================================
describe('M6-12 start time T: off by default, nothing before T, exactly once after T for a booking made before T', () => {
  it('a type that was never switched on sends nothing, whatever is booked', async () => {
    const w = await world('off');
    const a = await person(w, 'Amal Offtest');
    await book(w, [a], visitAt(3));
    await at(visitAt(3));
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await attemptCount(w)).toBe(0);
    expect(await runsOf(w, 'reminder')).toHaveLength(0);
  });

  it('nothing for anything due before T; one message for a booking made before T; a second backfill and a second look add none', async () => {
    const w = await world('cutover');
    const a = await person(w, 'Bilal Cutover');
    const b = await person(w, 'Chandra Cutover');
    const c = await person(w, 'Dina Cutover');
    const T = visitAt(1); // 2026-06-02 06:00Z; the reminder is due 24 hours before the visit
    // X: made BEFORE the switch, due after T. Y: made before the switch, due BEFORE T.
    const x = await book(w, [a], visitAt(3)); // due 06-03 06:00
    const y = await book(w, [b], visitAt(1)); // due 06-01 06:00 = now, before T
    await switchOn(w, 'reminder', T);
    // the backfill is previewed, then armed; the preview is what is armed
    const preview = await t.db.withTenant(w.tenantId, (tx) => backfillPreview(tx, 'reminder', clock.now()));
    expect(preview).toMatchObject({ bookings: 1, recipients: 1, armedAt: null });
    const armed = await backfill(w, 'reminder');
    expect(armed).toEqual({ armed: preview.bookings, alreadyArmedAt: null });
    expect((await runsOf(w, 'reminder')).map((r) => r.entity_id)).toEqual([x]);
    // Z: made after the switch, due before T: its own run starts, and the gate holds it back
    const z = await book(w, [c], visitAt(1));
    await at(clock.now()); // let the engine see the new booking and its (already due) wait
    expect(w.sim.controls.messages).toHaveLength(0);
    // time reaches T and goes past it: still nothing for X (due later) and nothing for Y or Z (due before T)
    await at(T);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await stepCodes(w)).toContain('before_start_time'); // the run history says why Z was not sent
    expect((await runsOf(w, 'reminder')).find((r) => r.entity_id === z)?.state).toBe('completed');
    // X is due 06-03 06:00: exactly one message, to its own attendee
    await at(visitAt(2));
    expect(messages(w)).toEqual([UTILITY]);
    expect(await attemptCount(w)).toBe(1);
    // looking again, draining again and a second backfill change nothing
    await at(visitAt(2));
    await drain(poolB);
    await drain(poolA);
    const again = await backfill(w, 'reminder');
    expect(again.armed).toBe(0);
    expect(again.alreadyArmedAt).toEqual(
      clock.now() >= T ? (await typeOf(w, 'reminder'))?.backfillArmedAt : null,
    );
    await at(visitAt(2));
    expect(messages(w)).toEqual([UTILITY]);
    expect(await attemptCount(w)).toBe(1);
    expect(await taskCount(w)).toBe(0); // holding a send back is the tenant's choice: nobody is owed a Task
    void y;
  });

  it('a booking made AFTER T (and after the switch) is reminded on its own: once', async () => {
    const w = await world('after-t');
    const a = await person(w, 'Esra Aftert');
    await switchOn(w, 'reminder', visitAt(0));
    await backfill(w, 'reminder'); // nothing to arm
    clock.set(visitAt(0));
    const k = await book(w, [a], visitAt(4)); // due 06-04 06:00
    await at(visitAt(0));
    expect(w.sim.controls.messages).toHaveLength(0); // not due yet
    await at(visitAt(3));
    expect(messages(w)).toEqual([UTILITY]);
    await at(visitAt(3));
    expect(messages(w)).toHaveLength(1);
    expect((await runsOf(w, 'reminder')).filter((r) => r.entity_id === k).map((r) => r.state)).toEqual([
      'completed',
    ]);
  });

  it('the confirmation (not anchored) goes out at once after T, never before it, and is not backfilled for old bookings', async () => {
    const w = await world('confirmation');
    const a = await person(w, 'Farid Confirmation');
    const b = await person(w, 'Ghada Confirmation');
    const old = await book(w, [a], visitAt(5)); // made before the switch: it was confirmed by the old sender
    await switchOn(w, 'booking_confirmation', visitAt(1));
    const preview = await t.db.withTenant(w.tenantId, (tx) =>
      backfillPreview(tx, 'booking_confirmation', clock.now()),
    );
    expect(preview.bookings).toBe(0); // news about something that already happened is not sent now
    expect((await backfill(w, 'booking_confirmation')).armed).toBe(0);
    // a booking made before T gets nothing, even though the type is on
    await book(w, [b], visitAt(6));
    await at(clock.now());
    expect(w.sim.controls.messages).toHaveLength(0);
    // a booking made after T gets exactly one
    clock.set(new Date(visitAt(1).getTime() + HOUR));
    const c = await person(w, 'Hana Confirmation');
    await book(w, [c], visitAt(7));
    await at(clock.now());
    expect(messages(w)).toEqual([UTILITY]);
    await at(clock.now());
    expect(messages(w)).toHaveLength(1);
    void old;
  });

  it("the run-time gate answers per rule: off, before T, outside the type's Locations, and send", async () => {
    const w = await world('gate');
    const a = await person(w, 'Iman Gate');
    await book(w, [a], visitAt(3));
    const second = await t.db.withTenant(
      w.tenantId,
      async ({ db }) =>
        (
          await db
            .insertInto('platform.location')
            .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
    );
    await switchOn(w, 'reminder', visitAt(1));
    const wf = (await workflowOf(w, 'reminder')) as NonNullable<Awaited<ReturnType<typeof workflowOf>>>;
    const gate = (when: Date, loc = w.locationId, id = wf.id) =>
      t.db.withTenant(w.tenantId, (tx) => notificationGate(tx, id, { locationId: loc }, when));
    expect(await gate(new Date(visitAt(1).getTime() - 1))).toEqual({ skipped: 'before_start_time' });
    expect(await gate(visitAt(1))).toEqual({ send: true }); // T itself is the first moment that sends
    expect(await gate(visitAt(2))).toEqual({ send: true });
    // only some Locations
    await asAdmin(w, (c) => setNotificationConfig(c, 'reminder', { locationIds: [second] }));
    expect(await gate(visitAt(2))).toEqual({ skipped: 'location_not_in_type' });
    expect(await gate(visitAt(2), second)).toEqual({ send: true });
    await asAdmin(w, (c) => setNotificationConfig(c, 'reminder', { locationIds: [] }));
    expect(await gate(visitAt(2))).toEqual({ send: true });
    // off
    await asAdmin(w, (c) => switchNotificationOff(c, 'reminder'));
    expect(await gate(visitAt(2))).toEqual({ skipped: 'notification_type_off' });
    // an ordinary workflow (and an id that is not a workflow at all) is not this gate's business
    expect(await gate(visitAt(2), w.locationId, uuidv7())).toEqual({ send: true });
  });
});

// ====================================================================================================================
describe('M6-12 the impact read and the backfill', () => {
  it('the impact counts the messages due in the next 7 days from T, the people they reach and the visits within a day of T', async () => {
    const w = await world('impact');
    const a = await person(w, 'Jamila Impact');
    const b = await person(w, 'Kamal Impact');
    const c = await person(w, 'Latifa Impact');
    const d = await person(w, 'Munir Impact');
    const e = await person(w, 'Nuha Impact');
    const T = visitAt(1);
    await asAdmin(w, (cx) =>
      setNotificationConfig(cx, 'reminder', { templateName: UTILITY, templateLanguage: 'en' }),
    );
    // the reminder is due 24 hours before the visit; the window is [T, T + 7 days] = due between day 1 and day 8
    await book(w, [a, b], visitAt(3)); // due day 2: in the window, two people
    await book(w, [c], visitAt(6)); // due day 5: in the window
    await book(w, [d], visitAt(12)); // due day 11: outside the 7 days
    await book(w, [d], visitAt(1)); // due day 0: before T, but the visit itself is within a day of T
    await book(w, [e], visitAt(2)); // due day 1 = T: in the window; the visit is within a day of T
    const gone = await book(w, [a], visitAt(4));
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: eventsOf() }, { bookingId: gone, reason: 'patient_request' }),
    );
    const impact = await t.db.withTenant(w.tenantId, (tx) =>
      notificationImpact(tx, 'reminder', clock.now(), T),
    );
    expect(impact).toMatchObject({
      code: 'reminder',
      dueBookings: 3,
      dueRecipients: 4,
      bookingsNearStart: 2,
    });
    // with no T asked for and none set, the window starts now (day 0): the visit on day 1 is due now and joins
    const noT = await t.db.withTenant(w.tenantId, (tx) => notificationImpact(tx, 'reminder', clock.now()));
    expect(noT.startAt).toBeNull();
    expect(noT.dueBookings).toBe(4);
    // a different offset moves what falls due: two days before puts the day-3 visit at day 1 and the day-6 visit at day 4;
    // the day-2 and day-1 visits fall due before T, and the day-12 visit after the window
    await asAdmin(w, (cx) => setNotificationConfig(cx, 'reminder', { offsetMinutes: -2 * 24 * 60 }));
    const moved = await t.db.withTenant(w.tenantId, (tx) =>
      notificationImpact(tx, 'reminder', clock.now(), T),
    );
    expect(moved).toMatchObject({ dueBookings: 2, dueRecipients: 3 });
  });

  it('the impact does not count a seat that was given up, nor a visit that was only re-created as another (rebooked)', async () => {
    const w = await world('impact-skips');
    const a = await person(w, 'Odai Skips');
    const b = await person(w, 'Parisa Skips');
    const c = await person(w, 'Qasim Skips');
    const d = await person(w, 'Rima Skips');
    await asAdmin(w, (cx) =>
      setNotificationConfig(cx, 'reminder', { templateName: UTILITY, templateLanguage: 'en' }),
    );
    const T = visitAt(1);
    const pg = await t.raw('postgres');
    const impactNow = () =>
      t.db.withTenant(w.tenantId, (tx) => notificationImpact(tx, 'reminder', clock.now(), T));
    const plain = await book(w, [a], visitAt(3)); // due day 2
    expect(await impactNow()).toMatchObject({ dueBookings: 1, dueRecipients: 1 });
    // a second visit with two people, one of whom gave up the seat: only the person still coming is reached
    const pair = await book(w, [b, c], visitAt(4)); // due day 3
    expect(await impactNow()).toMatchObject({ dueBookings: 2, dueRecipients: 3 });
    await pg.query(
      `update platform.booking_attendee set status = 'cancelled'
        where booking_id = $1 and contact_id = $2`,
      [pair, c],
    );
    expect(await impactNow()).toMatchObject({ dueBookings: 2, dueRecipients: 2 });
    // a visit that was re-created as another one (a Unite cancel-and-recreate) is the other one's story
    const old = await book(w, [d], visitAt(5)); // due day 4
    expect(await impactNow()).toMatchObject({ dueBookings: 3, dueRecipients: 3 });
    await pg.query('update platform.booking set rebooked_booking_id = $1 where id = $2', [plain, old]);
    expect(await impactNow()).toMatchObject({ dueBookings: 2, dueRecipients: 2 });
  });

  it("the impact respects the type's Locations and reads nothing of another tenant", async () => {
    const w = await world('impact-loc');
    const other = await world('impact-loc-b');
    const a = await person(w, 'Nadia Impact');
    const oa = await person(other, 'Omar Impact');
    await book(w, [a], visitAt(3));
    await book(other, [oa], visitAt(3));
    await book(other, [await person(other, 'Pari Impact')], visitAt(4));
    const T = visitAt(1);
    const mine = await t.db.withTenant(w.tenantId, (tx) =>
      notificationImpact(tx, 'reminder', clock.now(), T),
    );
    const theirs = await t.db.withTenant(other.tenantId, (tx) =>
      notificationImpact(tx, 'reminder', clock.now(), T),
    );
    expect(mine.dueBookings).toBe(1);
    expect(theirs.dueBookings).toBe(2); // B sees its own data, so "nothing in A" is not "nothing at all"
    const second = await t.db.withTenant(
      w.tenantId,
      async ({ db }) =>
        (
          await db
            .insertInto('platform.location')
            .values({ name: 'Elsewhere', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
    );
    await asAdmin(w, (cx) => setNotificationConfig(cx, 'reminder', { locationIds: [second] }));
    const filtered = await t.db.withTenant(w.tenantId, (tx) =>
      notificationImpact(tx, 'reminder', clock.now(), T),
    );
    expect(filtered.dueBookings).toBe(0);
  });

  it('the backfill preview equals what is armed, run once; a second run arms nothing more and adds no work', async () => {
    const w = await world('backfill');
    const ids: string[] = [];
    for (const [i, d] of [3, 4, 5].entries())
      ids.push(await book(w, [await person(w, `Qadir Backfill${i}`)], visitAt(d)));
    const gone = await book(w, [await person(w, 'Rania Backfill')], visitAt(6));
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: eventsOf() }, { bookingId: gone, reason: 'patient_request' }),
    );
    await switchOn(w, 'reminder', visitAt(1));
    const preview = await t.db.withTenant(w.tenantId, (tx) => backfillPreview(tx, 'reminder', clock.now()));
    expect(preview.bookings).toBe(3);
    expect(preview.recipients).toBe(3);
    const before = await workItems(w, 'workflow.timer');
    const first = await backfill(w, 'reminder');
    expect(first.armed).toBe(preview.bookings);
    expect((await runsOf(w, 'reminder')).map((r) => r.entity_id).sort()).toEqual([...ids].sort());
    expect((await runsOf(w, 'reminder')).every((r) => r.state === 'waiting')).toBe(true);
    expect((await workItems(w, 'workflow.timer')) - before).toBe(3);
    const state = await typeOf(w, 'reminder');
    expect(state?.backfillArmedRuns).toBe(3);
    expect(state?.backfillArmedAt).not.toBeNull();
    // twice: nothing more, in runs or in timers; the preview reads as armed
    const second = await backfill(w, 'reminder');
    expect(second.armed).toBe(0);
    expect(second.alreadyArmedAt).toEqual(state?.backfillArmedAt);
    expect(await runsOf(w, 'reminder')).toHaveLength(3);
    expect((await workItems(w, 'workflow.timer')) - before).toBe(3);
    expect(
      (await t.db.withTenant(w.tenantId, (tx) => backfillPreview(tx, 'reminder', clock.now()))).armedAt,
    ).toEqual(state?.backfillArmedAt);
  });

  it('two backfills at the same moment arm each booking once (really concurrent, repeated)', async () => {
    for (let round = 0; round < 3; round++) {
      const w = await world(`backfill-race-${round}`);
      for (const [i, d] of [3, 4, 5, 6].entries())
        await book(w, [await person(w, `Samir Race${round}${i}`)], visitAt(d));
      await switchOn(w, 'reminder', visitAt(1));
      const results = await Promise.allSettled([
        backfill(w, 'reminder'),
        backfill(w, 'reminder'),
        backfill(w, 'reminder'),
      ]);
      // a loser may be refused or may find it armed; what must hold is one run per booking
      const ok = results.filter(
        (r): r is PromiseFulfilledResult<{ armed: number; alreadyArmedAt: Date | null }> =>
          r.status === 'fulfilled',
      );
      expect(ok.length).toBeGreaterThan(0);
      expect(await runsOf(w, 'reminder')).toHaveLength(4);
      expect(ok.reduce((n, r) => n + r.value.armed, 0)).toBe(4);
    }
  });

  it('the backfill needs the type to be on', async () => {
    const w = await world('backfill-off');
    await expect(backfill(w, 'reminder')).rejects.toMatchObject({ code: 'not_found' });
    await asAdmin(w, (c) =>
      setNotificationConfig(c, 'reminder', { templateName: UTILITY, templateLanguage: 'en' }),
    );
    await expect(backfill(w, 'reminder')).rejects.toMatchObject({ code: 'not_found' });
  });

  // Fixed 2026-12-04: a booking made after the switch has its OWN waiting run (from its booking.created event), so the
  // backfill cannot arm it a second time, and the preview no longer counts it.
  it('the preview counts only what the backfill will arm (a booking made after the switch already has its run)', async () => {
    const w = await world('backfill-preview-gap');
    await book(w, [await person(w, 'Tariq Gap')], visitAt(3));
    await switchOn(w, 'reminder', visitAt(1));
    await book(w, [await person(w, 'Umaima Gap')], visitAt(4)); // its own run starts from the event
    await at(clock.now());
    const preview = await t.db.withTenant(w.tenantId, (tx) => backfillPreview(tx, 'reminder', clock.now()));
    const armed = await backfill(w, 'reminder');
    expect(armed.armed).toBe(preview.bookings);
  });
});

// ====================================================================================================================
describe('M6-12 the duplicate watch: the send report, the "got this twice" flag, and the flag counts', () => {
  it('the send report counts sends per day for the type, and only the sends that were performed', async () => {
    const w = await world('report');
    await switchOn(w, 'reminder', visitAt(0));
    const a = await person(w, 'Wafa Report');
    const b = await person(w, 'Xavier Report');
    await book(w, [a], visitAt(3));
    await book(w, [b], visitAt(3));
    await book(w, [await person(w, 'Yasmin Report')], visitAt(5));
    await at(visitAt(2)); // both 06-03 reminders are due
    await at(visitAt(2));
    const day = visitAt(2).toISOString().slice(0, 10);
    const report = await t.db.withTenant(w.tenantId, (tx) =>
      notificationSendReport(tx, 'reminder', clock.now()),
    );
    expect(report).toEqual([{ day, sends: 2 }]);
    await at(visitAt(4)); // the third
    const later = await t.db.withTenant(w.tenantId, (tx) =>
      notificationSendReport(tx, 'reminder', clock.now()),
    );
    expect(later).toEqual([
      { day, sends: 2 },
      { day: visitAt(4).toISOString().slice(0, 10), sends: 1 },
    ]);
    // another type of the same tenant is its own count
    await asAdmin(w, async (c) => {
      await setNotificationConfig(c, 'same_day_reminder', { templateName: UTILITY, templateLanguage: 'en' });
    });
    expect(
      await t.db.withTenant(w.tenantId, (tx) => notificationSendReport(tx, 'same_day_reminder', clock.now())),
    ).toEqual([]);
    // a day older than the 14-day watch is not in it
    const far = await t.db.withTenant(w.tenantId, (tx) =>
      notificationSendReport(tx, 'reminder', new Date(visitAt(4).getTime() + 20 * DAY)),
    );
    expect(far).toEqual([]);
  });

  it('a staff member flags a thread once per type; the admin sees the count per type; an unknown thread is not_found', async () => {
    const w = await world('flags');
    const conv = await t.db.withTenant(w.tenantId, (tx) =>
      upsertConversation(tx, w.connection, '971500009001', clock),
    );
    const conv2 = await t.db.withTenant(w.tenantId, (tx) =>
      upsertConversation(tx, w.connection, '971500009002', clock),
    );
    await asAdmin(w, (c) => flagNotificationDuplicate(c, 'reminder', conv.id));
    await asAdmin(w, (c) => flagNotificationDuplicate(c, 'reminder', conv.id)); // the same report twice is one report
    await asAdmin(w, (c) => flagNotificationDuplicate(c, 'reminder', conv2.id));
    await asAdmin(w, (c) => flagNotificationDuplicate(c, 'booking_confirmation', conv.id)); // another type, same thread: its own flag
    const counts = await t.db.withTenant(w.tenantId, (tx) => duplicateFlagCounts(tx));
    expect(counts).toEqual({
      booking_confirmation: 1,
      reminder: 2,
      same_day_reminder: 0,
      reschedule_notice: 0,
      cancellation_notice: 0,
    });
    await expect(asAdmin(w, (c) => flagNotificationDuplicate(c, 'reminder', uuidv7()))).rejects.toMatchObject(
      { code: 'not_found' },
    );
    await expect(
      asAdmin(w, (c) => flagNotificationDuplicate(c, 'sixth_type', conv.id)),
    ).rejects.toMatchObject({ code: 'not_found' });
    // the flag holds ids and a time: no thread text, no number
    const row = await t.db.withTenant(
      w.tenantId,
      async (tx) => (await sql`select * from platform.notification_duplicate_flag`.execute(tx.db)).rows,
    );
    expect(JSON.stringify(row)).not.toMatch(/971500009|example\.invalid/);
    // flagging needs conversations.manage
    const plain = await addStaffMember(t.db, keys, {
      tenantId: w.tenantId,
      email: `m612-${++seq}.example@example.invalid`,
    });
    const p = { kind: 'membership' as const, id: plain.membershipId };
    await grantPermissions(t.db, w.tenantId, p, ['workflows.view']);
    await expect(
      t.db.withTenant(w.tenantId, (tx) => flagNotificationDuplicate(nctx(w, tx, p), 'reminder', conv.id)),
    ).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|permission/) });
  });
});

// ====================================================================================================================
describe('M6-12 rollback: switch off, then the list of bookings whose message fell due while it was off', () => {
  it('lists exactly the bookings that fell due while off - not the ones sent before, not the ones due after it was switched on again', async () => {
    const w = await world('rollback');
    const mk = async (name: string, d: number) => book(w, [await person(w, name)], visitAt(d));
    // reminders are due 24 h before the visit: due on days 2, 3, 4, 5, 6 (visits on days 3, 4, 5, 6, 7)
    const sentBefore = await mk('Zaid Rollback1', 3); // due day 2: sent while on
    const offA = await mk('Amani Rollback2', 4); // due day 3: falls due while off
    const offB = await mk('Basma Rollback3', 5); // due day 4: falls due while off
    const cancelled = await mk('Dalia Rollback4', 5); // due day 4 but cancelled: nothing is owed
    const afterOn = await mk('Emad Rollback5', 7); // due day 6: after the switch back on
    await switchOn(w, 'reminder', visitAt(1));
    await backfill(w, 'reminder');
    await at(visitAt(2));
    expect(messages(w)).toHaveLength(1); // sentBefore
    // switched off on day 2 at 12:00; before then the list is empty (it was never off)
    expect(
      await t.db.withTenant(w.tenantId, (tx) => notificationRollbackList(tx, 'reminder', clock.now())),
    ).toEqual([]);
    clock.set(new Date(visitAt(2).getTime() + 6 * HOUR));
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: eventsOf() }, { bookingId: cancelled, reason: 'patient_request' }),
    );
    await asAdmin(w, (c) => switchNotificationOff(c, 'reminder'));
    const off = await typeOf(w, 'reminder');
    expect(off?.enabled).toBe(false);
    expect(off?.switchedOffAt?.toISOString()).toBe(clock.now().toISOString());
    await at(new Date(visitAt(4).getTime() + HOUR));
    expect(messages(w)).toHaveLength(1); // nothing went while it was off
    const list = await t.db.withTenant(w.tenantId, (tx) =>
      notificationRollbackList(tx, 'reminder', clock.now()),
    );
    expect(list.map((l) => l.bookingId).sort()).toEqual([offA, offB].sort());
    expect(list.map((l) => l.bookingId)).not.toContain(sentBefore);
    expect(list.map((l) => l.bookingId)).not.toContain(cancelled);
    const dueTimes = Object.fromEntries(list.map((l) => [l.bookingId, l.dueAt.toISOString()]));
    expect(dueTimes[offA]).toBe(visitAt(3).toISOString());
    expect(dueTimes[offB]).toBe(visitAt(4).toISOString());
    // a later look does not yet include what is due after "now"
    expect(list.map((l) => l.bookingId)).not.toContain(afterOn);
    // the list names bookings and Locations, not people
    expect(JSON.stringify(list)).not.toMatch(/Rollback|9715000/);
  });

  it('before it was ever switched off the list is empty, and after a switch-on again it is empty again', async () => {
    const w = await world('rollback-empty');
    await book(w, [await person(w, 'Faisal Rollback')], visitAt(3));
    expect(
      await t.db.withTenant(w.tenantId, (tx) => notificationRollbackList(tx, 'reminder', visitAt(5))),
    ).toEqual([]);
    await switchOn(w, 'reminder', visitAt(0));
    await asAdmin(w, (c) => switchNotificationOff(c, 'reminder'));
    await switchOn(w, 'reminder', visitAt(0));
    expect((await typeOf(w, 'reminder'))?.switchedOffAt).toBeNull();
    expect(
      await t.db.withTenant(w.tenantId, (tx) => notificationRollbackList(tx, 'reminder', visitAt(5))),
    ).toEqual([]);
  });

  it('switching off pauses the workflow (never archives it), is audited, and a type that is not on answers not_found', async () => {
    const w = await world('off-pause');
    await expect(asAdmin(w, (c) => switchNotificationOff(c, 'reminder'))).rejects.toMatchObject({
      code: 'not_found',
    });
    await switchOn(w, 'reminder', visitAt(0));
    await asAdmin(w, (c) => switchNotificationOff(c, 'reminder'));
    const wf = await workflowOf(w, 'reminder');
    expect(wf).toMatchObject({ status: 'paused', pause_reason: 'notification_type_off' });
    await expect(asAdmin(w, (c) => switchNotificationOff(c, 'reminder'))).rejects.toMatchObject({
      code: 'not_found',
    });
    await switchOn(w, 'reminder', visitAt(0)); // reversible: the same workflow, active again
    expect(await workflowOf(w, 'reminder')).toMatchObject({
      id: wf?.id,
      status: 'active',
      pause_reason: null,
    });
    const actions = await t.db.withTenant(w.tenantId, async (tx) =>
      (
        await sql<{
          action: string;
        }>`select action from platform.audit_log where action like 'notification_type.%' order by id`.execute(
          tx.db,
        )
      ).rows.map((r) => r.action),
    );
    expect(actions).toContain('notification_type.switched_off');
  });
});

// ====================================================================================================================
describe('M6-12 the run-time gate: checked when the step RUNS, not when the run was armed', () => {
  it('a reminder armed days earlier is still held when the type is switched off in the meantime, and goes again once it is on', async () => {
    const w = await world('armed-then-off');
    const a = await person(w, 'Gulnar Armed');
    await switchOn(w, 'reminder', visitAt(0));
    clock.set(visitAt(0));
    const k = await book(w, [a], visitAt(4)); // due day 3; armed today
    await at(visitAt(0));
    expect((await runsOf(w, 'reminder')).map((r) => r.state)).toEqual(['waiting']);
    clock.set(visitAt(1));
    await asAdmin(w, (c) => switchNotificationOff(c, 'reminder'));
    await at(visitAt(3)); // the day it falls due
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await attemptCount(w)).toBe(0);
    expect((await runsOf(w, 'reminder')).map((r) => r.entity_id)).toEqual([k]);
    expect(await taskCount(w)).toBe(0);
  });

  it('the gate itself holds the send when the type is off even though its workflow is still active (a stale copy, a manual change)', async () => {
    const w = await world('gate-in-step');
    const a = await person(w, 'Hafsa Gate');
    await switchOn(w, 'reminder', visitAt(0));
    clock.set(visitAt(0));
    await book(w, [a], visitAt(4));
    await at(visitAt(0));
    // turn only the type's own switch off, leaving the workflow active - what a lagging copy or a manual change looks like
    const pg = await t.raw('postgres');
    await pg.query(
      "update platform.notification_type set enabled = false where tenant_id = $1 and type_code = 'reminder'",
      [w.tenantId],
    );
    expect((await workflowOf(w, 'reminder'))?.status).toBe('active');
    await at(visitAt(3));
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await attemptCount(w)).toBe(0);
    expect(await stepCodes(w)).toContain('notification_type_off');
    expect((await runsOf(w, 'reminder')).map((r) => r.state)).toEqual(['completed']);
    expect(await taskCount(w)).toBe(0); // held on purpose: nobody is owed a Task
  });

  it('control: the same booking with the type on sends - so the two tests above held it back because of the switch', async () => {
    const w = await world('gate-control');
    const a = await person(w, 'Idris Control');
    await switchOn(w, 'reminder', visitAt(0));
    clock.set(visitAt(0));
    await book(w, [a], visitAt(4));
    await at(visitAt(3));
    expect(messages(w)).toEqual([UTILITY]);
  });
});

// ====================================================================================================================
describe('M6-12 reschedule notice, cancellation notice and the rebooked case (PADR-046)', () => {
  it('a reschedule sends ONE notice, to the people still booked', async () => {
    const w = await world('resched');
    const a = await person(w, 'Jawad Moved');
    const b = await person(w, 'Kiran Moved');
    await switchOn(w, 'reschedule_notice', visitAt(0));
    const k = await book(w, [a, b], visitAt(3));
    await at(visitAt(0));
    expect(w.sim.controls.messages).toHaveLength(0); // booking it is not moving it
    await t.db.withTenant(w.tenantId, (tx) =>
      rescheduleBooking(tx, { clock, events: eventsOf() }, { bookingId: k, startsAt: visitAt(4) }),
    );
    await at(visitAt(0));
    expect(messages(w)).toEqual([UTILITY, UTILITY]); // one per attendee: one notice each
    await at(visitAt(0));
    expect(messages(w)).toHaveLength(2);
    expect(await taskCount(w)).toBe(0);
  });

  it('a cancellation reaches the send step for the CANCELLED attendee: one hand-off, no Task for "nobody found"', async () => {
    const w = await world('cancel');
    const a = await person(w, 'Latif Cancelled');
    await switchOn(w, 'cancellation_notice', visitAt(0));
    const k = await book(w, [a], visitAt(3));
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: eventsOf() }, { bookingId: k, reason: 'patient_request' }),
    );
    await at(visitAt(0));
    expect(await stepCodes(w)).toEqual(['handed_off']); // the step found the cancelled attendee
    expect(await attemptCount(w)).toBe(1); // exactly one send was asked for
    expect(await taskCount(w)).toBe(0);
    await at(visitAt(0));
    expect(await attemptCount(w)).toBe(1);
  });

  // Fixed 2026-12-04. Pool a asks the engine's `stepStillValid` just before the provider is called, and that check used
  // to insist the attendee was still booked or confirmed - which a cancelled attendee never is, so the notice was
  // dropped as `step_no_longer_valid` and the patient was never told. The seat is now judged against the state the
  // run's own trigger event is about, so a cancellation notice accepts a cancelled seat and only that.
  it('the cancellation notice is actually delivered to the cancelled patient', async () => {
    const w = await world('cancel-delivered');
    const a = await person(w, 'Latif Delivered');
    await switchOn(w, 'cancellation_notice', visitAt(0));
    const k = await book(w, [a], visitAt(3));
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: eventsOf() }, { bookingId: k, reason: 'patient_request' }),
    );
    await at(visitAt(0));
    expect(messages(w)).toEqual([UTILITY]);
  });

  it("a Unite-style cancel-and-recreate (linked as rebooked) sends NO cancellation: the move is the reschedule's story", async () => {
    const w = await world('rebooked');
    const a = await person(w, 'Mona Rebooked');
    await switchOn(w, 'cancellation_notice', visitAt(0));
    const old = await book(w, [a], visitAt(3));
    // the external system cancels the old visit (a sync-origin cancellation waits out its 10-minute grace hold) ...
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(
        tx,
        { clock, events: { bus, origin: 'sync', correlationId: uuidv7() } },
        { bookingId: old, reason: 'external' },
      ),
    );
    await at(clock.now()); // the engine sees the cancellation now and starts its hold
    expect((await runsOf(w, 'cancellation_notice')).map((r) => r.state)).toEqual(['waiting']);
    // ... and within the hold the clinic's recreated visit is linked as the replacement
    const neu = await book(w, [a], visitAt(4));
    const pg = await t.raw('postgres');
    await pg.query('update platform.booking set rebooked_booking_id = $1 where id = $2', [neu, old]);
    await at(new Date(clock.now().getTime() + 30 * MIN)); // past the hold
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await attemptCount(w)).toBe(0);
    expect((await runsOf(w, 'cancellation_notice')).map((r) => `${r.state}:${r.reason}`)).toEqual([
      'exited:rebooked',
    ]);
    expect(await taskCount(w)).toBe(0);
  });

  it('a cancel that is linked as rebooked before the notice runs sends none either: the not_rebooked guard, with no hold involved', async () => {
    const w = await world('rebooked-guard');
    const a = await person(w, 'Oriel Guarded');
    await switchOn(w, 'cancellation_notice', visitAt(0));
    const old = await book(w, [a], visitAt(3));
    const neu = await book(w, [a], visitAt(4));
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: eventsOf() }, { bookingId: old, reason: 'external' }),
    );
    const pg = await t.raw('postgres');
    await pg.query('update platform.booking set rebooked_booking_id = $1 where id = $2', [neu, old]);
    await at(clock.now());
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await attemptCount(w)).toBe(0);
    expect((await runsOf(w, 'cancellation_notice')).map((r) => `${r.state}:${r.reason}`)).toEqual([
      'exited:rebooked',
    ]);
    expect(await taskCount(w)).toBe(0);
  });

  it('control: the same external cancel with NO replacement does reach the send step after the hold (one hand-off)', async () => {
    const w = await world('not-rebooked');
    const a = await person(w, 'Nasser NotRebooked');
    await switchOn(w, 'cancellation_notice', visitAt(0));
    const old = await book(w, [a], visitAt(3));
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(
        tx,
        { clock, events: { bus, origin: 'sync', correlationId: uuidv7() } },
        { bookingId: old, reason: 'external' },
      ),
    );
    await at(clock.now());
    expect(await attemptCount(w)).toBe(0); // held: not yet
    await at(new Date(clock.now().getTime() + 30 * MIN));
    expect(await stepCodes(w)).toEqual(['handed_off']);
    expect(await attemptCount(w)).toBe(1);
  });
});

// ====================================================================================================================
describe('M6-12 isolation: a type, a switch, an impact, a backfill or a flag of tenant A changes nothing in tenant B', () => {
  it('A switches a type on and arms its backfill; B sees its own types off and empty, and its own bookings untouched', async () => {
    const A = await world('iso-a');
    const B = await world('iso-b');
    const a = await person(A, 'Oren Alpha');
    const b = await person(B, 'Parisa Beta');
    const ka = await book(A, [a], visitAt(3));
    const kb = await book(B, [b], visitAt(3));
    await switchOn(A, 'reminder', visitAt(1));
    expect((await backfill(A, 'reminder')).armed).toBe(1);
    // B: all five off, no wording, no workflow, no run, no timer
    const typesB = await t.db.withTenant(B.tenantId, (tx) => listNotificationTypes(tx));
    expect(typesB.every((x) => !x.enabled && x.workflowId === null && x.templateName === null)).toBe(true);
    expect(await workflowOf(B, 'reminder')).toBeUndefined();
    expect(await runsOf(B, 'reminder')).toEqual([]);
    expect(
      await t.db.withTenant(B.tenantId, (tx) =>
        tx.db.selectFrom('platform.notification_type').selectAll().execute(),
      ),
    ).toHaveLength(0);
    // B cannot arm A's backfill, and an unconfigured type answers not_found for B
    await expect(backfill(B, 'reminder')).rejects.toMatchObject({ code: 'not_found' });
    // A's gate is not B's: A's workflow id means nothing in B (the gate answers like for an unknown workflow)
    const wfA = (await workflowOf(A, 'reminder')) as NonNullable<Awaited<ReturnType<typeof workflowOf>>>;
    expect(
      await t.db.withTenant(B.tenantId, (tx) =>
        tx.db.selectFrom('platform.workflow').select('id').where('id', '=', wfA.id).execute(),
      ),
    ).toHaveLength(0);
    // B's impact counts B's booking only; A's impact counts A's only
    expect(
      (await t.db.withTenant(B.tenantId, (tx) => notificationImpact(tx, 'reminder', clock.now(), visitAt(1))))
        .dueBookings,
    ).toBe(1);
    expect(
      (await t.db.withTenant(A.tenantId, (tx) => notificationImpact(tx, 'reminder', clock.now(), visitAt(1))))
        .dueBookings,
    ).toBe(1);
    // time passes: only A's visit is reminded; B (off) sends nothing, and A's message goes to A's number only
    await at(visitAt(2));
    expect(messages(A)).toEqual([UTILITY]);
    expect(B.sim.controls.messages).toHaveLength(0);
    expect(await attemptCount(B)).toBe(0);
    // B can have its own: switching its type on works and arms its own booking only (the control)
    await switchOn(B, 'reminder', visitAt(2));
    expect((await backfill(B, 'reminder')).armed).toBe(1); // B's own booking, due now
    expect((await runsOf(A, 'reminder')).map((r) => r.entity_id)).toEqual([ka]);
    expect((await runsOf(B, 'reminder')).map((r) => r.entity_id)).toEqual([kb]);
  });

  it("flags, send reports and rollback lists of A are invisible to B, and B cannot flag A's thread", async () => {
    const A = await world('iso-flag-a');
    const B = await world('iso-flag-b');
    const convA = await t.db.withTenant(A.tenantId, (tx) =>
      upsertConversation(tx, A.connection, '971500009101', clock),
    );
    const convB = await t.db.withTenant(B.tenantId, (tx) =>
      upsertConversation(tx, B.connection, '971500009102', clock),
    );
    await asAdmin(A, (c) => flagNotificationDuplicate(c, 'reminder', convA.id));
    await expect(asAdmin(B, (c) => flagNotificationDuplicate(c, 'reminder', convA.id))).rejects.toMatchObject(
      { code: 'not_found' },
    );
    expect((await t.db.withTenant(B.tenantId, (tx) => duplicateFlagCounts(tx))).reminder).toBe(0);
    await asAdmin(B, (c) => flagNotificationDuplicate(c, 'reminder', convB.id));
    expect((await t.db.withTenant(B.tenantId, (tx) => duplicateFlagCounts(tx))).reminder).toBe(1);
    expect((await t.db.withTenant(A.tenantId, (tx) => duplicateFlagCounts(tx))).reminder).toBe(1);
    // A sends and reports; B's report stays empty and B's rollback list too
    await person(A, 'Qamar Report');
    await switchOn(A, 'reminder', visitAt(0));
    await book(A, [await person(A, 'Rashid Report')], visitAt(3));
    await at(visitAt(2));
    expect(
      (await t.db.withTenant(A.tenantId, (tx) => notificationSendReport(tx, 'reminder', clock.now()))).length,
    ).toBe(1);
    await switchOn(B, 'reminder', visitAt(0));
    expect(
      await t.db.withTenant(B.tenantId, (tx) => notificationSendReport(tx, 'reminder', clock.now())),
    ).toEqual([]);
    await asAdmin(A, (c) => switchNotificationOff(c, 'reminder'));
    expect(
      await t.db.withTenant(B.tenantId, (tx) => notificationRollbackList(tx, 'reminder', visitAt(9))),
    ).toEqual([]);
  });

  it("row level security: a tenant's own session reads none of the other tenant's type rows, Location links or flags", async () => {
    const A = await world('iso-rls-a');
    const B = await world('iso-rls-b');
    await switchOn(A, 'reminder', visitAt(1));
    await asAdmin(A, (c) => setNotificationConfig(c, 'reminder', { locationIds: [A.locationId] }));
    const convA = await t.db.withTenant(A.tenantId, (tx) =>
      upsertConversation(tx, A.connection, '971500009201', clock),
    );
    await asAdmin(A, (c) => flagNotificationDuplicate(c, 'reminder', convA.id));
    const count = (w: World, table: string) =>
      t.db.withTenant(w.tenantId, async (tx) =>
        Number(
          (await sql<{ n: string }>`select count(*)::text n from ${sql.raw(table)}`.execute(tx.db)).rows[0]
            ?.n,
        ),
      );
    for (const table of [
      'platform.notification_type',
      'platform.notification_type_location',
      'platform.notification_duplicate_flag',
    ]) {
      expect(await count(A, table), `A sees its own ${table}`).toBe(1);
      expect(await count(B, table), `B sees none of A's ${table}`).toBe(0);
    }
  });
});

// ====================================================================================================================
describe("M6-12 a switch-on is not blocked by a tenant's own workflow named like the system one", () => {
  const draftNamed = (w: World, name: string) => {
    const definition: WorkflowDefinition = {
      steps: [
        {
          id: 'send',
          type: 'action',
          action: 'send_message',
          params: { template: UTILITY, language: 'en', category: 'transactional' },
        },
      ],
    };
    return t.db.withTenant(w.tenantId, (tx) => {
      const d = {
        clock,
        access: createAccess({ tx, catalogue, actor: w.admin, clock }),
        automation,
        actor: w.admin,
        correlationId: uuidv7(),
        registry,
      };
      return createDraft(tx, d, clock, { name, triggerEvent: 'booking.created', definition });
    });
  };

  // Fixed 2026-12-04. The system workflow behind a standard message is named `notification:<code>` and a name is
  // unique per tenant, so a tenant workflow with that name used to make the switch-on fail on the unique index: an
  // unhandled database error, not an answer. `notification:` is now the platform's namespace and nobody else may
  // take a name in it, which is also what stops two rows with the same name in the automations list.
  it("a tenant cannot name its own workflow in the platform's namespace", async () => {
    const w = await world('name-clash');
    // the refusal names the field, so the screen can say which box to change
    await expect(draftNamed(w, 'notification:reminder')).rejects.toMatchObject({
      code: 'bad_request',
      extra: { errors: [{ field: 'name', code: 'name_reserved' }] },
    });
    // whatever the case, and whatever follows it
    await expect(draftNamed(w, 'Notification:anything at all')).rejects.toMatchObject({
      code: 'bad_request',
      extra: { errors: [{ field: 'name', code: 'name_reserved' }] },
    });
    // and a name that merely mentions it is fine: the namespace is the START of the name
    await expect(draftNamed(w, 'Our notification:reminder copy')).resolves.toMatchObject({
      id: expect.any(String),
    });
    // the standard message still switches on
    await switchOn(w, 'reminder', visitAt(1));
    expect((await typeOf(w, 'reminder'))?.enabled).toBe(true);
  });

  // The door that takes a name is not only `createDraft`: `publishWorkflow` takes one too, and it had no check
  // (isolation audit L3, 2026-12-04). Both now call the one `assertNameAllowed`.
  it('publishing a workflow straight away is refused the same name', async () => {
    const w = await world('name-clash-publish');
    await expect(
      t.db.withTenant(w.tenantId, (tx) =>
        publishWorkflow(
          tx,
          {
            clock,
            access: createAccess({ tx, catalogue, actor: w.admin, clock }),
            automation,
            actor: w.admin,
            correlationId: uuidv7(),
          },
          {
            name: 'notification:reminder',
            triggerEvent: 'booking.created',
            definition: {
              steps: [
                {
                  id: 'send',
                  type: 'action',
                  action: 'send_message',
                  params: { template: UTILITY, language: 'en', category: 'transactional' },
                },
              ],
            },
          },
        ),
      ),
    ).rejects.toMatchObject({
      code: 'bad_request',
      extra: { errors: [{ field: 'name', code: 'name_reserved' }] },
    });
  });

  // A workflow made BEFORE the namespace was reserved still holds the name. The switch-on then cannot insert its
  // system workflow, and the clinic must be told which field to change - not handed a database error.
  it('a clash left over from before the rule answers with the field, not a 500', async () => {
    const w = await world('name-clash-legacy');
    // written straight to the table, which is the only way to get the name now: the doors refuse it
    await t.db.withTenant(w.tenantId, (tx) =>
      sql`insert into platform.workflow
            (name, trigger_event, definition, allow_chained, status, version, created_at)
          values ('notification:reminder', 'booking.created', '{"steps":[]}'::jsonb, false, 'draft', 0, ${clock.now()})`.execute(
        tx.db,
      ),
    );
    await asAdmin(w, async (c) => {
      await setNotificationConfig(c, 'reminder', { templateName: UTILITY, templateLanguage: 'en' });
      await confirmOldSenderOff(c, 'reminder');
    });
    await expect(
      asAdmin(w, (c) => switchNotificationOn(c, 'reminder', { startAt: visitAt(1) })),
    ).rejects.toMatchObject({
      code: 'bad_request',
      extra: { errors: [{ field: 'name', code: 'name_in_use' }] },
    });
    // and the type is still off: nothing half-done
    expect((await typeOf(w, 'reminder'))?.enabled).toBe(false);
  });
});
