// M6-10 (send_message slice): the REAL workflow action through the real send path, the real Contact and Scheduling
// records and the simulated provider (PADR-035, 048, 051, 082 points 4 and 6, 022).
//   - one send per attendee, only approved fields in the message, the step's execution key and deadline on each send;
//   - a template that cannot be used (unknown, paused, classed as marketing, no connection) ends the run with a code;
//     for a transactional step the visit gets ONE staff Task (type deadline), once, even when the step is retried;
//   - consent: a person who opted out is skipped, the others still get theirs; nobody left ends the run `consent_missing`;
//   - publish refuses a step whose params are not valid (missing template, a field that is not approved ...);
//   - the allowance (M6-09): a transactional step still goes when the month's budget and its grace are used up, a
//     marketing step waits;
//   - the one send path: no other module imports the channel (boundary test in messaging-send-boundary.test.ts).
// Synthetic data only: reserved phone range 97150000xxxx.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  listContactPoints,
  registerContactGuards,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import {
  createWorkflowEngine,
  publishWorkflow,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { pauseWorkflow, resumeWorkflow } from '../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { cancelBooking, createBooking, rescheduleBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { lockSendersAlone } from '../src/platform/inbound/raw-messages.ts';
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
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { recordLog, recordMetrics } from './support/telemetry-capture.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = registerConversationPermissions(platformPermissions());
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
registry.register(feedSequencerKind(clock, () => registry));
const automation = new AutomationRegistry();
let planMax = 10_000;

// ---- the send path with its test-side ports (the consent port is the only fake that matters here) ----------------------
// what the send path and the engine log goes to the privacy scan (proof A11): names, numbers and values must not show
/** every log line this file writes, so a test can assert what was logged (and the privacy scan still sees it) */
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
  correlationId: 'm610-engine',
});
const staffTaskCalls: Record<string, unknown>[] = [];
let quietUntil: Date | undefined; // a deferrable send waits for this (the patient's contact window)
const sims = new Map<string, SimulatedChannel>();
const optedOut = new Set<string>(); // `${contactId}|${category}`: an explicit opt-out
const marketingConsent = new Set<string>(); // contactId with a marketing opt-in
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
  consent: {
    canSend: async (
      _tx: TenantTx,
      a: { contactId?: string; category: 'transactional' | 'marketing' | 'none' },
    ) => {
      const id = a.contactId ?? '';
      if (a.category === 'marketing') return marketingConsent.has(id);
      return !optedOut.has(`${id}|${a.category}`);
    },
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
    keep: async (_tx: TenantTx, attemptId: string, p: { to: ContactRef; content: OutboundContent }) => {
      outbox.set(attemptId, p);
    },
    load: async (_tx: TenantTx, attemptId: string) => {
      const p = outbox.get(attemptId);
      if (!p) throw new Error('payload not found');
      return p;
    },
  },
  earliestSendTime: async (_p: string | undefined, now: Date) =>
    quietUntil && quietUntil.getTime() > now.getTime() ? quietUntil : now,
  staffTask: async (_tx: TenantTx, a: Record<string, unknown>) => {
    staffTaskCalls.push(a);
  },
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
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  entityType: 'booking',
  onLateEvent: 'start',
});
automation.registerTrigger({
  name: 'contact.created',
  module: 'contacts',
  eventType: 'contact.created',
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  entityType: 'contact',
  onLateEvent: 'start',
});
// the two visit-scoped triggers the seat-state tests need: a review request starts when a seat attended, a
// cancellation notice when the visit is called off
for (const [name, eventType, seat] of [
  ['attendance.attended', 'attendance.attended', 'attended'],
  ['booking.cancelled', 'booking.cancelled', 'cancelled'],
] as const)
  automation.registerTrigger({
    name,
    module: 'scheduling',
    eventType,
    guards: ['record_state'],
    // the message is about this move: the seat must still be in the state it left behind
    seatStates: [seat],
    expiry: { dropAfterMs: 30 * DAY },
    idempotencyKey: 'run_step_anchor',
    entityType: 'booking',
    onLateEvent: 'start',
  });
registerWorkflowMessaging(automation, { clock, registry, sendPath: () => send });
registerContactGuards(automation); // contact_not_erased (M6-04)

interface World {
  tenantId: string;
  locationId: string;
  serviceId: string;
  admin: { kind: 'membership'; id: string };
  connection: string;
  sim: SimulatedChannel;
  locationName: string;
}
let t: TestDb;
let seq = 0;
let phone = 4000;
const worlds = new Map<string, World>();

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
    planFor: async () => ({ ...PLANS.plan1, automation_actions_month: planMax }),
    log: engineLog,
  });
}, 60_000);
afterAll(async () => {
  recordMetrics(sendDeps.metrics.snapshot());
  await t?.dispose();
});
afterEach(async () => {
  const pg = await t.raw('postgres');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  optedOut.clear();
  marketingConsent.clear();
  quietUntil = undefined;
  staffTaskCalls.length = 0;
  planMax = 10_000;
});

type TemplateSpec = {
  name: string;
  meta: 'UTILITY' | 'MARKETING';
  platform: 'transactional' | 'marketing';
  status?: 'APPROVED' | 'PAUSED';
};
async function world(
  label: string,
  o: { templates?: TemplateSpec[]; connect?: boolean } = {},
): Promise<World> {
  const tenant = await makeTenant(t.db, `M610 ${label}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m610-${++seq}.example@example.invalid`,
  });
  const admin = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, admin, ['workflows.publish', 'conversations.manage']);
  const sim = createSimulatedChannel({ clock });
  const connection = await t.db.withConnector(tenant.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-${label}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${label}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_${label}`.slice(0, 60),
    });
  });
  sims.set(connection, sim);
  const specs = o.templates ?? [{ name: 'appointment_reminder', meta: 'UTILITY', platform: 'transactional' }];
  const base = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select(['id', 'name']).executeTakeFirstOrThrow();
    const s = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (o.connect !== false)
      await sql`insert into inbound.connection_location (connection_id, location_id)
                values (${connection}, ${l.id})`.execute(tx.db);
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
          meta_status: sp.status ?? 'APPROVED',
          template_name: sp.name,
          language: 'en',
          meta_category: sp.meta,
          platform_category: sp.platform,
        },
        clock,
      );
    }
    return { locationId: l.id, locationName: l.name, serviceId: s.id };
  });
  const w: World = { tenantId: tenant.tenantId, admin, connection, sim, ...base };
  worlds.set(tenant.tenantId, w);
  return w;
}

const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
async function person(w: World, name: string, withPhone = true): Promise<string> {
  return t.db.withTenant(w.tenantId, async (tx) => {
    const c = await createContact(ctxOf(tx), { name, locationId: w.locationId });
    if (withPhone) await addContactPoint(ctxOf(tx), c.id, { kind: 'phone', value: `+97150000${phone++}` });
    return c.id;
  });
}
let resourceSeq = 0;
async function book(w: World, contactIds: string[], startsAt = visitTime()): Promise<string> {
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
            events: { bus, origin: 'user', correlationId: uuidv7() },
          },
          { locationId: w.locationId, serviceId: w.serviceId, startsAt, resourceIds: [resource], contactIds },
        )
      ).id,
  );
}
const visitTime = () => {
  const d = new Date(clock.now().getTime() + DAY);
  d.setUTCMinutes(0, 0, 0);
  return d;
};
const publish = (w: World, name: string, definition: WorkflowDefinition, triggerEvent = 'booking.created') =>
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
      { name, triggerEvent, definition, allowChained: false },
    ),
  );
const poolB = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'm610-b', concurrency: 4 });
const poolA = () => new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'm610-a', concurrency: 4 });
async function drain(p: () => WorkerPool): Promise<void> {
  for (let i = 0; i < 100; i++) if ((await p().runOnce()).length === 0) return;
  throw new Error('queue did not drain');
}

const REMINDER = {
  template: 'appointment_reminder',
  language: 'en',
  category: 'transactional',
  var_name: 'first_name',
  var_time: 'appointment_time',
  var_where: 'location_name',
};
const reminder = (params: Record<string, string> = REMINDER): WorkflowDefinition => ({
  steps: [
    { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * HOUR },
    { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'], params },
  ],
});
const runs = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ state: string; reason: string | null }>`
        select state, reason from platform.workflow_run order by created_at`.execute(tx.db)
      ).rows,
  );
const lines = (w: World) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    (
      await sql<{ outcome_code: string }>`select outcome_code from platform.workflow_run_step`.execute(tx.db)
    ).rows.map((r) => r.outcome_code),
  );
const tasks = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ type_code: string; booking_id: string | null; due_at: Date | null }>`
        select type_code, booking_id, due_at from task.task order by created_at`.execute(tx.db)
      ).rows,
  );
const attempts = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ status: string; idempotency_key: string; category: string }>`
        select status, idempotency_key, category from inbound.message_attempt order by created_at`.execute(
          tx.db,
        )
      ).rows,
  );
const actionLog = (w: World) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Number(
      (await sql<{ n: string }>`select count(*)::text n from platform.workflow_action_log`.execute(tx.db))
        .rows[0]?.n,
    ),
  );

/** Publish, book, let the event start the run, and return when the step is due. */
async function setup(w: World, def: WorkflowDefinition, contactIds: string[]) {
  await publish(w, `wf-${++seq}`, def);
  const startsAt = visitTime();
  const bookingId = await book(w, contactIds, startsAt);
  await drain(poolB);
  return { bookingId, startsAt, due: new Date(startsAt.getTime() - 2 * HOUR) };
}
async function runStep(w: World, due: Date) {
  clock.set(due);
  await drain(poolB);
  await drain(poolA);
}

// ====================================================================================================================
describe('M6-10 send_message: the reminder goes through the one send path', () => {
  it('one message per attendee, filled only from approved fields, with the step key and the visit as the deadline', async () => {
    const w = await world('group');
    const a = await person(w, 'Amal Test');
    const b = await person(w, 'Bilal Test');
    const { startsAt, due, bookingId } = await setup(w, reminder(), [a, b]);
    await runStep(w, due);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['completed:null']);
    expect(await lines(w)).toContain('handed_off');
    // two messages, one per attendee, each addressed by name and language to the approved template
    expect(w.sim.controls.messages).toHaveLength(2);
    const bodies = w.sim.controls.messages.map((m) => m.request.content);
    expect(bodies.map((c) => (c.kind === 'template' ? c.templateName : 'text'))).toEqual([
      'appointment_reminder',
      'appointment_reminder',
    ]);
    const values = bodies.map((c) => (c.kind === 'template' ? c.bodyValues : {}));
    expect(values.map((v) => v.name).sort()).toEqual(['Amal', 'Bilal']); // the first name only
    expect(values[0]?.where).toBe(w.locationName);
    expect(values[0]?.time).toMatch(/^\d\d:\d\d$/);
    // every attempt carries the step key plus the attendee, and one action-log row stands for the step
    const rows = await attempts(w);
    expect(rows).toHaveLength(2);
    expect(
      rows.every((r) =>
        /^[0-9a-f-]{36}\|send\|.+\|[0-9a-f-]{36}@\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(r.idempotency_key),
      ),
    ).toBe(true);
    expect(new Set(rows.map((r) => r.idempotency_key)).size).toBe(2);
    expect(rows.every((r) => r.category === 'transactional' && r.status === 'accepted')).toBe(true);
    expect(await actionLog(w)).toBe(1);
    expect(await tasks(w)).toHaveLength(0);
    void startsAt;
    void bookingId;
  });

  // M12-21: an erasure holds its person's sender lock, and a send never waits for it. Whichever of the two attendees is
  // held, the whole step rolls back and is tried again, so neither is missed and neither is messaged twice.
  it.each([0, 1])(
    'a step that meets the erasure of attendee %i is tried again: one message each',
    async (held) => {
      const w = await world(`erasure-lock-${held}`);
      const people = [await person(w, 'Amal Test'), await person(w, 'Bilal Test')];
      const { due } = await setup(w, reminder(), people);
      const number = await t.db.withTenant(
        w.tenantId,
        async (tx) => (await listContactPoints(tx, people[held] as string))[0]?.value as string,
      );
      let locked = () => {};
      let release = () => {};
      const isLocked = new Promise<void>((r) => {
        locked = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const erasure = t.db.withTenant(w.tenantId, async (tx) => {
        await lockSendersAlone(tx, [number]);
        locked();
        await gate;
      });
      try {
        await Promise.race([isLocked, erasure]);
        await runStep(w, due);
        expect(await attempts(w)).toHaveLength(0);
        expect(w.sim.controls.messages).toHaveLength(0);
        expect((await runs(w)).map((r) => r.state)).not.toContain('completed');
      } finally {
        release();
        await erasure;
      }
      await runStep(w, new Date(due.getTime() + 5 * MIN));
      await runStep(w, new Date(due.getTime() + 10 * MIN)); // nothing is left to send a second time
      expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['completed:null']);
      expect((await attempts(w)).map((r) => r.status)).toEqual(['accepted', 'accepted']);
      const names = w.sim.controls.messages.map((m) =>
        m.request.content.kind === 'template' ? m.request.content.bodyValues.name : undefined,
      );
      expect(names.sort()).toEqual(['Amal', 'Bilal']);
      expect(await tasks(w)).toHaveLength(0);
    },
  );

  it('the run history and the action log hold no name, number or template value', async () => {
    const w = await world('privacy');
    const a = await person(w, 'Zainab Privacy');
    const { due } = await setup(w, reminder(), [a]);
    await runStep(w, due);
    const dump = JSON.stringify([
      await lines(w),
      await runs(w),
      await t.db.withTenant(
        w.tenantId,
        async (tx) => (await sql`select * from platform.workflow_action_log`.execute(tx.db)).rows,
      ),
    ]);
    expect(dump).not.toMatch(/Zainab|Privacy|97150000|appointment_reminder/);
  });

  it('an attendee who opted out is skipped and the others still get theirs; nobody left ends the run consent_missing', async () => {
    const w = await world('opt-out');
    const a = await person(w, 'Chandra Test');
    const b = await person(w, 'Dina Test');
    optedOut.add(`${a}|transactional`);
    const first = await setup(w, reminder(), [a, b]);
    await runStep(w, first.due);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await runs(w)).map((r) => r.state)).toEqual(['completed']);

    const w2 = await world('opt-out-all');
    const c = await person(w2, 'Esra Test');
    optedOut.add(`${c}|transactional`);
    const second = await setup(w2, reminder(), [c]);
    await runStep(w2, second.due);
    expect(w2.sim.controls.messages).toHaveLength(0);
    expect((await runs(w2)).map((r) => `${r.state}:${r.reason}`)).toEqual(['exited:consent_missing']);
    // the visit is still owed its message: one staff Task, once
    expect((await tasks(w2)).map((x) => x.type_code)).toEqual(['deadline']);
  });

  it('an attendee with no phone gets nothing; with nobody left the run ends no_recipient', async () => {
    const w = await world('no-phone');
    const a = await person(w, 'Farid Test', false);
    const { due } = await setup(w, reminder(), [a]);
    await runStep(w, due);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['exited:no_recipient']);
  });
});

describe('M6-10 send_message: a template that cannot be used ends the run and tells staff (PADR-048)', () => {
  const cases: [string, TemplateSpec[], Record<string, string>, string][] = [
    ['an unknown template', [], { ...REMINDER, template: 'nothing_here' }, 'template_unknown'],
    [
      'a paused template',
      [{ name: 'appointment_reminder', meta: 'UTILITY', platform: 'transactional', status: 'PAUSED' }],
      REMINDER,
      'template_not_sendable',
    ],
    [
      'a template the platform calls transactional that Meta re-classed as marketing',
      [{ name: 'appointment_reminder', meta: 'MARKETING', platform: 'transactional' }],
      REMINDER,
      'template_not_sendable',
    ],
    [
      'a marketing template named by a transactional step',
      [{ name: 'spring_offer', meta: 'MARKETING', platform: 'marketing' }],
      { ...REMINDER, template: 'spring_offer' },
      'template_category_mismatch',
    ],
  ];
  it.each(cases)(
    '%s: nothing is sent, the run ends with the code, ONE deadline Task for the visit',
    async (_n, templates, params, code) => {
      const w = await world(`blocked-${++seq}`, { templates });
      const a = await person(w, 'Ghada Test');
      const { due, bookingId, startsAt } = await setup(w, reminder(params), [a]);
      await runStep(w, due);
      expect(w.sim.controls.messages).toHaveLength(0);
      expect(await attempts(w)).toHaveLength(0);
      expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual([`exited:${code}`]);
      expect(await lines(w)).toContain(code);
      expect(await actionLog(w)).toBe(0); // the step did not act: nothing logged as done, nothing counted
      const ts = await tasks(w);
      expect(ts).toHaveLength(1);
      expect(ts[0]?.type_code).toBe('deadline');
      expect(ts[0]?.booking_id).toBe(bookingId);
      // due before the visit (24 hours before it, or now when that has passed)
      expect(new Date(ts[0]?.due_at as Date).getTime()).toBeLessThanOrEqual(startsAt.getTime());
    },
  );

  it('a Location with no connection ends the run no_connection with the same one Task', async () => {
    const w = await world('no-connection', { connect: false });
    const a = await person(w, 'Hana Test');
    const { due } = await setup(w, reminder(), [a]);
    await runStep(w, due);
    expect((await runs(w)).map((r) => r.reason)).toEqual(['no_connection']);
    expect((await tasks(w)).map((x) => x.type_code)).toEqual(['deadline']);
  });

  it('a marketing step with a template of the wrong class is skipped (the run goes on) and makes no Task (nothing is owed)', async () => {
    const w = await world('marketing-wrong', {
      templates: [{ name: 'appointment_reminder', meta: 'UTILITY', platform: 'transactional' }],
    });
    const a = await person(w, 'Iman Test');
    const { due } = await setup(w, reminder({ ...REMINDER, category: 'marketing' }), [a]);
    await runStep(w, due);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['completed:null']);
    expect(await lines(w)).toContain('template_category_mismatch');
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await tasks(w)).toHaveLength(0);
  });
});

describe('M6-10 send_message: publish refuses params that could never run', () => {
  it.each<[string, Record<string, string>]>([
    ['no template', { language: 'en', category: 'transactional' }],
    ['no language', { template: 'appointment_reminder', category: 'transactional' }],
    ['no category', { template: 'appointment_reminder', language: 'en' }],
    ['an unknown category', { ...REMINDER, category: 'urgent' }],
    ['a field that is not approved', { ...REMINDER, var_name: 'date_of_birth' }],
    ['a param that is not a variable mapping', { ...REMINDER, text: 'hello_there' }],
    ['free text as a template name', { ...REMINDER, template: 'Appointment Reminder' }],
  ])('refuses %s', async (_n, params) => {
    const w = await world(`publish-${++seq}`);
    await expect(publish(w, `bad-${++seq}`, reminder(params))).rejects.toMatchObject({ code: 'bad_request' });
  });
  it('accepts a provider language tag such as en_US and the approved fields', async () => {
    const w = await world('publish-ok');
    await expect(
      publish(w, `ok-${++seq}`, reminder({ ...REMINDER, language: 'en_US' })),
    ).resolves.toMatchObject({
      id: expect.any(String),
    });
  });
  it('a publisher without conversations.manage is refused (the action declares it)', async () => {
    const w = await world('publish-perm');
    await t.db.withTenant(w.tenantId, async (tx) => {
      await sql`delete from platform.role_grant where permission = 'conversations.manage'`
        .execute(tx.db)
        .catch(() => undefined);
    });
    const bare = await addStaffMember(t.db, keys, {
      tenantId: w.tenantId,
      email: `m610-${++seq}.example@example.invalid`,
    });
    await grantPermissions(t.db, w.tenantId, { kind: 'membership', id: bare.membershipId }, [
      'workflows.publish',
    ]);
    await expect(
      t.db.withTenant(w.tenantId, (tx) =>
        publishWorkflow(
          tx,
          {
            clock,
            access: createAccess({
              tx,
              catalogue,
              actor: { kind: 'membership', id: bare.membershipId },
              clock,
            }),
            automation,
            actor: { kind: 'membership', id: bare.membershipId },
            correlationId: uuidv7(),
          },
          {
            name: `perm-${++seq}`,
            triggerEvent: 'booking.created',
            definition: reminder(),
            allowChained: false,
          },
        ),
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|permission/) });
  });
});

describe('M6-10 send_message: the allowance (M6-09) decides per step, by what the step declares', () => {
  it('after the budget and its grace are used up, a reminder still goes and a marketing follow-up waits', async () => {
    const w = await world('allowance', {
      templates: [
        { name: 'appointment_reminder', meta: 'UTILITY', platform: 'transactional' },
        { name: 'spring_offer', meta: 'MARKETING', platform: 'marketing' },
      ],
    });
    const a = await person(w, 'Jamila Test');
    marketingConsent.add(a);
    planMax = 2;
    // two reminders use the budget (the grace starts), a third inside the grace still goes
    const marketing = reminder({ template: 'spring_offer', language: 'en', category: 'marketing' });
    await publish(w, `wf-${++seq}`, reminder());
    await publish(w, `wf-${++seq}`, marketing);
    const first = visitTime();
    for (let i = 0; i < 3; i++) await book(w, [a], new Date(first.getTime() + i * HOUR));
    await drain(poolB);
    clock.set(new Date(first.getTime() - 2 * HOUR));
    await drain(poolB);
    await drain(poolA);
    const sentFirst = w.sim.controls.messages.length;
    expect(sentFirst).toBeGreaterThanOrEqual(2);

    // the grace (7 days) is over; a new visit: the reminder goes, the marketing step is held
    clock.advance(8 * DAY);
    const later = new Date(clock.now().getTime() + DAY);
    later.setUTCMinutes(0, 0, 0);
    await book(w, [a], later);
    await drain(poolB);
    clock.set(new Date(later.getTime() - 2 * HOUR));
    await drain(poolB);
    await drain(poolA);
    const names = w.sim.controls.messages
      .slice(sentFirst)
      .map((m) => (m.request.content.kind === 'template' ? m.request.content.templateName : 'text'));
    expect(names).toContain('appointment_reminder');
    expect(names).not.toContain('spring_offer');
    expect(await lines(w)).toContain('held_allowance');
  });
});

describe('M6-10 send_message: no guessing', () => {
  it('a Location with no locale ends the run no_location_locale (never a UTC time) with the one deadline Task', async () => {
    const w = await world('no-locale');
    const a = await person(w, 'Khadija Test');
    const root = await t.raw('postgres');
    await root.query('delete from platform.location_locale where location_id = $1', [w.locationId]);
    const { due } = await setup(w, reminder(), [a]);
    await runStep(w, due);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await runs(w)).map((r) => r.reason)).toEqual(['no_location_locale']);
    expect((await tasks(w)).map((x) => x.type_code)).toEqual(['deadline']);
  });

  it('a step on a trigger about another record type is refused at publish (not published to fail on every run)', async () => {
    const w = await world('wrong-record');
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
            name: `wrong-${++seq}`,
            triggerEvent: 'contact.created',
            definition: { steps: [{ id: 'send', type: 'action', action: 'send_message', params: REMINDER }] },
            allowChained: false,
          },
        ),
      ),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('M6-10 send_message: a marketing follow-up whose contact window opens after its deadline is dropped, never sent late', () => {
  it('the patient prefers mornings; the next window opens after the visit; the queue drops it', async () => {
    const w = await world('quiet', {
      templates: [{ name: 'spring_offer', meta: 'MARKETING', platform: 'marketing' }],
    });
    const a = await person(w, 'Latifa Test');
    marketingConsent.add(a);
    const def = reminder({ template: 'spring_offer', language: 'en', category: 'marketing' });
    const { due, startsAt } = await setup(w, def, [a]);
    quietUntil = new Date(startsAt.getTime() + 6 * HOUR); // the window opens after the visit
    await runStep(w, due);
    clock.set(new Date(startsAt.getTime() + 7 * HOUR));
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    const items = await t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (
          await sql<{
            state: string;
          }>`select state from platform.work_item where kind = 'messaging.send'`.execute(tx.db)
        ).rows,
    );
    expect(items.map((i) => i.state)).toEqual(['dropped']);
  });
});

describe('M6-10 send_message (audit fixes): nobody is lost silently, a moved visit is caught, a refused offer does not eat a reminder', () => {
  it('a group visit where one attendee has no phone: the other gets the reminder AND staff get one Task for the one skipped', async () => {
    const w = await world('group-partial');
    const parent = await person(w, 'Maryam Test');
    const child = await person(w, 'Nour Test', false);
    const { due } = await setup(w, reminder(), [parent, child]);
    await runStep(w, due);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await runs(w)).map((r) => r.state)).toEqual(['completed']);
    expect((await tasks(w)).map((x) => x.type_code)).toEqual(['deadline']);
  });

  it('a group visit where one attendee only opted out: their choice, no Task', async () => {
    const w = await world('group-optout');
    const a = await person(w, 'Omar Test');
    const b = await person(w, 'Pari Test');
    optedOut.add(`${b}|transactional`);
    const { due } = await setup(w, reminder(), [a, b]);
    await runStep(w, due);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect(await tasks(w)).toHaveLength(0);
  });

  it('a confirmation with NO wait step: the visit is moved before pool a sends; the words about the old time are dropped', async () => {
    const w = await world('no-wait-moved');
    const a = await person(w, 'Qasim Test');
    await publish(w, `wf-${++seq}`, {
      steps: [
        { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'], params: REMINDER },
      ],
    });
    const startsAt = visitTime();
    const bookingId = await book(w, [a], startsAt);
    await drain(poolB); // handed off at once; pool a has not run
    expect(w.sim.controls.messages).toHaveLength(0);
    await t.db.withTenant(w.tenantId, (tx) =>
      rescheduleBooking(
        tx,
        { clock, events: { bus, origin: 'user', correlationId: uuidv7() } },
        { bookingId, startsAt: new Date(startsAt.getTime() + 5 * HOUR) },
      ),
    );
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await attempts(w)).map((x) => x.status)).toEqual(['failed']);
    // the patient still comes, at a time the message did not say: staff are told, once
    expect(staffTaskCalls).toHaveLength(1);
  });

  it('a visit that is CANCELLED after the hand-off is dropped silently (no Task: nothing is owed)', async () => {
    const w = await world('cancelled-no-task');
    const a = await person(w, 'Wafa Test');
    const { due, bookingId } = await setup(w, reminder(), [a]);
    clock.set(due);
    await drain(poolB);
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(
        tx,
        { clock, events: { bus, origin: 'user', correlationId: uuidv7() } },
        { bookingId, reason: 'asked' },
      ),
    );
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await attempts(w)).map((x) => x.status)).toEqual(['failed']);
    expect(staffTaskCalls).toHaveLength(0);
  });

  it('an attendee who leaves the visit between hand-off and delivery is not messaged', async () => {
    const w = await world('left');
    const a = await person(w, 'Rania Test');
    const b = await person(w, 'Sami Test');
    const { due, bookingId } = await setup(w, reminder(), [a, b]);
    clock.set(due);
    await drain(poolB);
    const root = await t.raw('postgres');
    await root.query(
      "update platform.booking_attendee set status = 'cancelled' where booking_id = $1 and contact_id = $2",
      [bookingId, a],
    );
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await attempts(w)).map((x) => x.status).sort()).toEqual(['accepted', 'failed']);
  });

  it('a marketing offer nobody consented to is skipped and the transactional reminder after it still goes', async () => {
    const w = await world('offer-then-reminder', {
      templates: [
        { name: 'appointment_reminder', meta: 'UTILITY', platform: 'transactional' },
        { name: 'spring_offer', meta: 'MARKETING', platform: 'marketing' },
      ],
    });
    const a = await person(w, 'Tariq Test'); // no marketing consent
    const def: WorkflowDefinition = {
      steps: [
        { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * HOUR },
        {
          id: 'offer',
          type: 'action',
          action: 'send_message',
          guards: ['booking_active'],
          params: { template: 'spring_offer', language: 'en', category: 'marketing' },
        },
        { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'], params: REMINDER },
      ],
    };
    const { due } = await setup(w, def, [a]);
    await runStep(w, due);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['completed:null']);
    expect(await lines(w)).toEqual(expect.arrayContaining(['consent_missing', 'handed_off']));
    const names = w.sim.controls.messages.map((m) =>
      m.request.content.kind === 'template' ? m.request.content.templateName : '',
    );
    expect(names).toEqual(['appointment_reminder']);
    expect(await tasks(w)).toHaveLength(0);
    expect(await actionLog(w)).toBe(1); // only the reminder counted
  });
});

// ====================================================================================================================
// The other half of defect D1 (independent review of M6, 2026-12-04, finding M1). `stepStillValid` judges the seat
// against the state the run's OWN trigger event is about: a review request only for a seat that attended, a
// cancellation notice only for one that was cancelled. The positive side - that those messages are delivered at all -
// is already proved. These two are the negatives: the check must still REFUSE when the seat has moved on, or the
// widened rule would let a message go to a patient the facts no longer fit.
describe('M6-10 independent review: the seat state the run is about must still hold at delivery', () => {
  it('an attendance corrected from attended to no_show between hand-off and delivery stops the review request', async () => {
    const w = await world('attended-corrected');
    const a = await person(w, 'Tala Test');
    await publish(
      w,
      `wf-${++seq}`,
      {
        steps: [
          {
            id: 'send',
            type: 'action',
            action: 'send_message',
            guards: [],
            params: { ...REMINDER, recipients: 'attended' },
          },
        ],
      },
      'attendance.attended',
    );
    const startsAt = visitTime();
    const bookingId = await book(w, [a], startsAt);
    const root = await t.raw('postgres');
    // the visit happens: the seat attended, and the event about the visit starts the run
    await root.query(
      "update platform.booking_attendee set status = 'attended', attended_at = now() where booking_id = $1",
      [bookingId],
    );
    await t.db.withTenant(w.tenantId, (tx) =>
      bus.emit(tx, {
        type: 'attendance.attended',
        entityType: 'booking',
        entityId: bookingId,
        entityVersion: 1,
        origin: 'user',
        correlationId: uuidv7(),
      }),
    );
    await drain(poolB); // handed off at once; pool a has not run
    expect(w.sim.controls.messages).toHaveLength(0);
    // the front desk corrects the record: the patient did not come after all
    await root.query(
      "update platform.booking_attendee set status = 'no_show', attended_at = null where booking_id = $1",
      [bookingId],
    );
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await attempts(w)).map((x) => x.status)).toEqual(['failed']);
    // nothing is owed to anyone: a review request for a visit that did not happen is not a staff Task
    expect(staffTaskCalls).toHaveLength(0);
  });

  it('a cancelled seat booked again between hand-off and delivery stops the cancellation notice', async () => {
    const w = await world('cancel-rebooked-seat');
    const a = await person(w, 'Usama Test');
    await publish(
      w,
      `wf-${++seq}`,
      {
        steps: [
          {
            id: 'send',
            type: 'action',
            action: 'send_message',
            guards: [],
            params: { ...REMINDER, recipients: 'cancelled' },
          },
        ],
      },
      'booking.cancelled',
    );
    const bookingId = await book(w, [a], visitTime());
    await drain(poolB);
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(
        tx,
        { clock, events: { bus, origin: 'user', correlationId: uuidv7() } },
        { bookingId, reason: 'asked' },
      ),
    );
    await drain(poolB); // the cancellation started the run and handed the send off
    expect(w.sim.controls.messages).toHaveLength(0);
    // the front desk puts the patient back in the same visit before the notice goes out
    const root = await t.raw('postgres');
    await root.query("update platform.booking set status = 'booked', cancel_reason = null where id = $1", [
      bookingId,
    ]);
    await root.query("update platform.booking_attendee set status = 'booked' where booking_id = $1", [
      bookingId,
    ]);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await attempts(w)).map((x) => x.status)).toEqual(['failed']);
    expect(staffTaskCalls).toHaveLength(0);
  });
});

describe('M6-10 independent review: a reminder or confirmation never goes after the visit has started', () => {
  const noWait = (): WorkflowDefinition => ({
    steps: [
      { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'], params: REMINDER },
    ],
  });

  it('a confirmation with NO wait step, while the queue is held past the start of the visit: dropped by the queue, never sent', async () => {
    const w = await world('after-visit');
    const a = await person(w, 'Xenia Test');
    await publish(w, `wf-${++seq}`, noWait());
    // a visit five hours away: the action's own one-day limit alone would let the message go long after it started
    const startsAt = new Date(clock.now().getTime() + 5 * HOUR);
    startsAt.setUTCMinutes(0, 0, 0);
    await book(w, [a], startsAt);
    await drain(poolB); // handed off at once; pool a is held
    expect(w.sim.controls.messages).toHaveLength(0);
    clock.set(new Date(startsAt.getTime() + HOUR)); // an hour after the visit began
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    const items = await t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (
          await sql<{
            state: string;
            drop_after: Date;
          }>`select state, drop_after from platform.work_item where kind = 'messaging.send'`.execute(tx.db)
        ).rows,
    );
    expect(items.map((i) => i.state)).toEqual(['dropped']);
    expect(new Date(items[0]?.drop_after as Date).getTime()).toBe(startsAt.getTime()); // the visit's start, not a day or a month
  });

  it('a step that runs when the visit has already started sends nothing, makes no Task, and ends the run visit_passed', async () => {
    const w = await world('already-started');
    const a = await person(w, 'Yara Test');
    await publish(w, `wf-${++seq}`, noWait());
    const startsAt = new Date(clock.now().getTime() + 2 * HOUR);
    startsAt.setUTCMinutes(0, 0, 0);
    await book(w, [a], startsAt);
    clock.set(new Date(startsAt.getTime() + 60_000)); // the worker was down until the visit began
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['exited:visit_passed']);
    expect(await tasks(w)).toHaveLength(0);
    expect(await attempts(w)).toHaveLength(0);
  });

  // Independent review of M6-06, 2026-12-05 (medium): a sync attention item opening AFTER the send was handed to
  // pool a used to drop the message for good - no Task, no alert, and the run already `completed`, so nothing ever
  // tried again. A transient `missing` from a Unite poll, or an `operation_unknown` from one of our own writes,
  // silently cost a patient their reminder. The timer treats the same hold as a wait, and now so does pool a.
  it('an attention item opening after the hand-off HOLDS the reminder and it still goes once staff clear it', async () => {
    const w = await world('attention-hold');
    const a = await person(w, 'Zuhra Test');
    await publish(w, `wf-${++seq}`, noWait());
    const startsAt = new Date(clock.now().getTime() + 5 * HOUR);
    startsAt.setUTCMinutes(0, 0, 0);
    const bookingId = await book(w, [a], startsAt);
    await drain(poolB); // handed off to pool a
    expect(w.sim.controls.messages).toHaveLength(0);

    // a Unite poll opens a transient hold on this very booking
    const itemId = await t.db.withTenant(w.tenantId, async (tx) => {
      const conn = await tx.db
        .insertInto('platform.unite_connection')
        .values({ name: `Hold link ${++seq}`, credential_ref: 'ref' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const row = await tx.db
        .insertInto('platform.sync_attention_item')
        .values({
          unite_connection_id: conn.id,
          location_id: w.locationId,
          kind: 'missing',
          appointment_id: `appt-${++seq}`,
          booking_id: bookingId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });

    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0); // held, not sent
    // and NOT thrown away: the item waits rather than ending dropped or failed
    const held = await t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (
          await sql<{ state: string }>`
            select state from platform.work_item where kind = 'messaging.send'`.execute(tx.db)
        ).rows,
    );
    expect(held.map((i) => i.state)).toEqual(['ready']);

    // staff look and dismiss it; the visit is real and still in the future
    await t.db.withTenant(w.tenantId, (tx) =>
      tx.db
        .updateTable('platform.sync_attention_item')
        .set({ state: 'resolved', resolution: 'dismissed', resolved_at: clock.now() })
        .where('id', '=', itemId)
        .execute(),
    );
    clock.set(new Date(clock.now().getTime() + 20 * 60_000)); // past the 15-minute wait
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1); // the patient gets their reminder after all
  });
});

// ====================================================================================================================
// M6-07: the per-conversation cap on workflow message actions (PADR-051 as amended by `05e` §12.1 point 2).
// At most ONE automated message per workflow per conversation per hour, and at most 10 per conversation per day
// across every workflow; an excess send is dropped, logged and the conversation is flagged for staff. It stops a
// reply loop with an outside bot long before the circuit breaker would.
describe('M6-07 the per-conversation cap', () => {
  /** A step with no wait: the reminder is sent as soon as the run starts, which keeps these tests short. */
  const noWait = (): WorkflowDefinition => ({
    steps: [
      { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'], params: REMINDER },
    ],
  });
  /** The WhatsApp conversation of a person's own number: what the cap counts against. */
  async function conversation(w: World, contactId: string): Promise<{ id: string; digits: string }> {
    return t.db.withTenant(w.tenantId, async (tx) => {
      const point = (await listContactPoints(tx, contactId)).filter((x) => x.kind === 'phone')[0];
      const digits = (point?.value ?? '').replace(/^\+/, '');
      const row = await sql<{ id: string }>`
        insert into inbound.whatsapp_conversation
          (connection_id, contact_wa_id, last_inbound_at, window_expires_at, created_at, updated_at)
        values (${w.connection}, ${digits}, ${clock.now()}, ${new Date(clock.now().getTime() + DAY)},
                ${clock.now()}, ${clock.now()})
        returning id`.execute(tx.db);
      return { id: row.rows[0]?.id as string, digits };
    });
  }
  const flag = (w: World, conversationId: string) =>
    t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (
          await sql<{ automation_flag_code: string | null; automation_flagged_at: Date | null }>`
          select automation_flag_code, automation_flagged_at from inbound.whatsapp_conversation
          where id = ${conversationId}`.execute(tx.db)
        ).rows[0],
    );

  // PADR-088 (accepted by the owner 2026-12-03): the hourly rule does NOT apply to a transactional send. A reminder
  // is caused by a visit the clinic owns, so it cannot loop with an outside bot, and the hourly rule was refusing
  // messages a patient is owed. The daily cap of 10 still holds for every category.
  it('a second TRANSACTIONAL message from the same workflow within the hour still goes (PADR-088)', async () => {
    const w = await world('cap-hour-transactional');
    const a = await person(w, 'Nadia Test');
    const conv = await conversation(w, a);
    // ONE workflow, two visits for the same person twenty minutes apart: both reminders fall in the same hour
    await publish(w, `wf-${++seq}`, noWait());
    const first = new Date(clock.now().getTime() + 30 * MIN);
    first.setUTCSeconds(0, 0);
    await book(w, [a], first);
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1);

    const second = new Date(first.getTime() + 20 * MIN);
    await book(w, [a], second);
    await drain(poolB);
    await drain(poolA);
    // both reminders reach the patient, nothing is flagged and no staff Task is owed
    expect(w.sim.controls.messages).toHaveLength(2);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual([
      'completed:null',
      'completed:null',
    ]);
    expect((await flag(w, conv.id))?.automation_flag_code).toBeNull();
    expect(await tasks(w)).toHaveLength(0);
  });

  // The case the isolation audit of 2026-12-03 found: a parent books two children on their own number. Both children
  // are attendees of ONE visit, so the step sends twice to the SAME conversation inside one step.
  it('two children booked on one parent number both get their reminder', async () => {
    const w = await world('cap-shared-number');
    const one = await person(w, 'Layla Test');
    const two = await person(w, 'Yousef Test', false);
    const shared = await t.db.withTenant(w.tenantId, async (tx) => {
      const point = (await listContactPoints(tx, one)).filter((x) => x.kind === 'phone')[0];
      return point?.value as string;
    });
    // the second child's only number is the parent's: one conversation, two attendees
    await t.db.withTenant(w.tenantId, (tx) =>
      addContactPoint(ctxOf(tx), two, { kind: 'phone', value: shared }),
    );
    const conv = await conversation(w, one);
    await publish(w, `wf-${++seq}`, noWait());
    const startsAt = new Date(clock.now().getTime() + 30 * MIN);
    startsAt.setUTCSeconds(0, 0);
    await book(w, [one, two], startsAt);
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(2);
    expect((await flag(w, conv.id))?.automation_flag_code).toBeNull();
    expect(await tasks(w)).toHaveLength(0);
  });

  it('a second MARKETING message from the same workflow within the hour is dropped, flagged and the step is skipped', async () => {
    logLines.length = 0;
    const w = await world('cap-hour-marketing', {
      templates: [
        { name: 'appointment_reminder', meta: 'UTILITY', platform: 'transactional' },
        { name: 'spring_offer', meta: 'MARKETING', platform: 'marketing' },
      ],
    });
    const a = await person(w, 'Dalia Test');
    marketingConsent.add(a);
    const conv = await conversation(w, a);
    const offer = (): WorkflowDefinition => ({
      steps: [
        {
          id: 'send',
          type: 'action',
          action: 'send_message',
          guards: ['booking_active'],
          params: { template: 'spring_offer', language: 'en', category: 'marketing' },
        },
      ],
    });
    await publish(w, `wf-${++seq}`, offer());
    // two visits for the same person. What the hourly cap counts is when each send is REQUESTED, so both runs act on
    // the same clock; the offer itself is deferrable and goes out later (quiet hours), which is why pool a is drained
    // once at the end.
    const first = visitTime();
    await book(w, [a], first);
    await drain(poolB); // run 1 asks for its send: the attempt row is written
    await book(w, [a], new Date(first.getTime() + HOUR));
    await drain(poolB); // run 2 asks within the same hour, for the same workflow and conversation: dropped
    clock.set(new Date(first.getTime() - 2 * HOUR));
    await drain(poolA);
    // only the first offer is ever handed to the provider
    expect(w.sim.controls.messages).toHaveLength(1);
    // a marketing step that cannot send is skipped and the run goes on (owner item 26); the conversation is flagged
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual([
      'completed:null',
      'completed:null',
    ]);
    expect((await flag(w, conv.id))?.automation_flag_code).toBe('automation_cap_hour');
    expect((await flag(w, conv.id))?.automation_flagged_at).not.toBeNull();
    // and it is LOGGED: a reason code and the workflow id, nothing else (the criterion says "dropped, logged and
    // flags the conversation"; the independent review found the log half unasserted)
    const logged = logLines.filter((l) => l.includes('messaging.automation_cap')).map((l) => JSON.parse(l));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 'warn', reason_code: 'automation_cap_hour' });
    expect(logged[0].ref_id).toMatch(/^[0-9a-f-]{36}$/);
    // no name, no number, no message text ever reaches a log line
    expect(Object.keys(logged[0]).sort()).toEqual(
      ['correlation_id', 'event', 'level', 'reason_code', 'ref_id', 'tenant_id', 'time'].sort(),
    );
    // nobody is owed a Task for an offer, and the dropped send leaves no attempt row behind
    expect(await tasks(w)).toHaveLength(0);
    expect(await attempts(w)).toHaveLength(1);
  });

  it('the 11th automated message to one conversation in a day is dropped, whichever workflow asks', async () => {
    const w = await world('cap-day');
    const a = await person(w, 'Omar Test');
    const conv = await conversation(w, a);
    // ten automated sends already made today, each by a DIFFERENT workflow, so the hourly cap is not what bites
    await t.db.withTenant(w.tenantId, async (tx) => {
      for (let i = 0; i < 10; i++) {
        await sql`
          insert into inbound.message_attempt
            (id, connection_id, location_id, booking_id, category, status, recipient_hash, workflow_id, wa_conversation_id,
             created_at, updated_at)
          values (${uuidv7()}, ${w.connection}, ${w.locationId}, ${uuidv7()}, 'transactional', 'sent',
                  ${'a'.repeat(32)}, ${uuidv7()}, ${conv.id},
                  ${new Date(clock.now().getTime() - (i + 2) * HOUR)},
                  ${new Date(clock.now().getTime() - (i + 2) * HOUR)})`.execute(tx.db);
      }
    });
    await publish(w, `wf-${++seq}`, noWait());
    const startsAt = new Date(clock.now().getTime() + 30 * MIN);
    startsAt.setUTCSeconds(0, 0);
    await book(w, [a], startsAt);
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['exited:conversation_cap']);
    expect((await flag(w, conv.id))?.automation_flag_code).toBe('automation_cap_day');
  });

  // PADR-088 cites this as a mitigation, so it is proven: the exemption reads the category the SEND PATH works out
  // from the template, not the label the caller passed. The workflow action refuses a category mismatch itself
  // (M6-10), so this goes straight to the send path, the way a future automated caller could.
  it('a MARKETING template labelled transactional does not win the hourly exemption', async () => {
    const w = await world('cap-relabelled', {
      templates: [
        { name: 'appointment_reminder', meta: 'UTILITY', platform: 'transactional' },
        { name: 'spring_offer', meta: 'MARKETING', platform: 'marketing' },
      ],
    });
    const a = await person(w, 'Zain Test');
    marketingConsent.add(a);
    const conv = await conversation(w, a);
    const point = await t.db.withTenant(
      w.tenantId,
      async (tx) => (await listContactPoints(tx, a)).filter((x) => x.kind === 'phone')[0],
    );
    const digits = (point?.value ?? '').replace(/^\+/, '');
    const workflowId = uuidv7();
    const ask = (n: number) =>
      t.db.withTenant(w.tenantId, (tx) =>
        send.requestSend(tx, {
          // the caller SAYS transactional; the template is a marketing one
          category: 'transactional',
          locationId: w.locationId,
          contactId: a,
          contactPointId: point?.id as string,
          senderKey: digits,
          to: { kind: 'phone', digits },
          content: { kind: 'template', templateName: 'spring_offer', language: 'en', bodyValues: {} },
          idempotencyKey: `relabelled-${n}-${uuidv7()}`,
          correlationId: uuidv7(),
          automationWorkflowId: workflowId,
        }),
      );
    expect((await ask(1)).ok).toBe(true);
    const second = await ask(2);
    expect(second).toEqual({ ok: false, code: 'conversation_cap' });
    expect((await flag(w, conv.id))?.automation_flag_code).toBe('automation_cap_hour');
  });

  // The re-check of 2026-12-03 found that reading the effective category alone let an automated free-text REPLY past
  // the hourly rule — and a reply inside the 24-hour window is exactly the bot loop `05e` §12.1 point 2 exists for.
  // PADR-088 exempts a transactional send and nothing else, so a reply keeps the hourly rule. No automated caller
  // sends `reply` today; this holds the rule in place before one does.
  it('an automated free-text REPLY is still bound by the hourly rule (the bot-loop case)', async () => {
    const w = await world('cap-auto-reply');
    const a = await person(w, 'Maher Test');
    const conv = await conversation(w, a); // the 24-hour window is open
    const point = await t.db.withTenant(
      w.tenantId,
      async (tx) => (await listContactPoints(tx, a)).filter((x) => x.kind === 'phone')[0],
    );
    const digits = (point?.value ?? '').replace(/^\+/, '');
    const workflowId = uuidv7();
    const ask = (n: number) =>
      t.db.withTenant(w.tenantId, (tx) =>
        send.requestSend(tx, {
          category: 'reply',
          locationId: w.locationId,
          contactId: a,
          contactPointId: point?.id as string,
          senderKey: digits,
          to: { kind: 'phone', digits },
          content: { kind: 'text', body: 'thank you, we have your message' },
          idempotencyKey: `auto-reply-${n}-${uuidv7()}`,
          correlationId: uuidv7(),
          automationWorkflowId: workflowId,
        }),
      );
    expect((await ask(1)).ok).toBe(true);
    expect(await ask(2)).toEqual({ ok: false, code: 'conversation_cap' });
    expect((await flag(w, conv.id))?.automation_flag_code).toBe('automation_cap_hour');
  });

  // PADR-088: an attempt that FAILED never reached anyone, so it cannot have flooded the conversation.
  it('a send that failed does not count against the daily cap', async () => {
    const w = await world('cap-day-failed');
    const a = await person(w, 'Farah Test');
    const conv = await conversation(w, a);
    // eleven automated sends today, but two of them failed: nine reached the person, so the next one may go
    await t.db.withTenant(w.tenantId, async (tx) => {
      for (let i = 0; i < 11; i++) {
        await sql`
          insert into inbound.message_attempt
            (id, connection_id, location_id, booking_id, category, status, recipient_hash, workflow_id, wa_conversation_id,
             created_at, updated_at)
          values (${uuidv7()}, ${w.connection}, ${w.locationId}, ${uuidv7()}, 'transactional',
                  ${i < 2 ? 'failed' : 'sent'}, ${'c'.repeat(32)}, ${uuidv7()}, ${conv.id},
                  ${new Date(clock.now().getTime() - (i + 2) * HOUR)},
                  ${new Date(clock.now().getTime() - (i + 2) * HOUR)})`.execute(tx.db);
      }
    });
    await publish(w, `wf-${++seq}`, noWait());
    const startsAt = new Date(clock.now().getTime() + 30 * MIN);
    startsAt.setUTCSeconds(0, 0);
    await book(w, [a], startsAt);
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await flag(w, conv.id))?.automation_flag_code).toBeNull();
  });

  it("another tenant's automated sends to the same number never count against this conversation", async () => {
    const other = await world('cap-other-tenant');
    const b = await person(other, 'Rania Test');
    const convOther = await conversation(other, b);
    // tenant B is already far over the daily cap on its own conversation
    await t.db.withTenant(other.tenantId, async (tx) => {
      for (let i = 0; i < 12; i++) {
        await sql`
          insert into inbound.message_attempt
            (id, connection_id, location_id, booking_id, category, status, recipient_hash, workflow_id, wa_conversation_id,
             created_at, updated_at)
          values (${uuidv7()}, ${other.connection}, ${other.locationId}, ${uuidv7()}, 'transactional', 'sent',
                  ${'b'.repeat(32)}, ${uuidv7()}, ${convOther.id},
                  ${clock.now()}, ${clock.now()})`.execute(tx.db);
      }
    });
    // tenant A, its own conversation, nothing sent yet: the reminder goes
    const w = await world('cap-own-tenant');
    const a = await person(w, 'Hind Test');
    await conversation(w, a);
    await publish(w, `wf-${++seq}`, noWait());
    const startsAt = new Date(clock.now().getTime() + 30 * MIN);
    startsAt.setUTCSeconds(0, 0);
    await book(w, [a], startsAt);
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['completed:null']);
  });

  it('a send a person asks for is never capped: only an automated send carries a workflow id', async () => {
    const w = await world('cap-staff-reply');
    const a = await person(w, 'Sami Test');
    const conv = await conversation(w, a);
    const point = await t.db.withTenant(
      w.tenantId,
      async (tx) => (await listContactPoints(tx, a)).filter((x) => x.kind === 'phone')[0],
    );
    const digits = (point?.value ?? '').replace(/^\+/, '');
    // this conversation is ALREADY over the daily cap: an automated send would be dropped here (the independent
    // review found this test could not fail, because nothing had been sent to the conversation yet)
    await t.db.withTenant(w.tenantId, async (tx) => {
      for (let i = 0; i < 12; i++) {
        await sql`
          insert into inbound.message_attempt
            (id, connection_id, location_id, booking_id, category, status, recipient_hash, workflow_id, wa_conversation_id,
             created_at, updated_at)
          values (${uuidv7()}, ${w.connection}, ${w.locationId}, ${uuidv7()}, 'transactional', 'sent',
                  ${'d'.repeat(32)}, ${uuidv7()}, ${conv.id}, ${clock.now()}, ${clock.now()})`.execute(tx.db);
      }
    });
    // three sends by hand, one after another, with no workflow id: the cap does not look at them
    for (let i = 0; i < 3; i++) {
      const res = await t.db.withTenant(w.tenantId, (tx) =>
        send.requestSend(tx, {
          category: 'transactional',
          locationId: w.locationId,
          contactId: a,
          contactPointId: point?.id as string,
          senderKey: digits,
          to: { kind: 'phone', digits },
          content: { kind: 'template', templateName: 'appointment_reminder', language: 'en', bodyValues: {} },
          idempotencyKey: `by-hand-${i}-${uuidv7()}`,
          correlationId: uuidv7(),
        }),
      );
      expect(res.ok).toBe(true);
    }
    expect((await flag(w, conv.id))?.automation_flag_code).toBeNull();
  });
});

// ====================================================================================================================
// M6-04 guards: `consent`, `contact_not_erased`, `missing_in_external` and `template_usable` are catalogue guards a
// step names. Each is checked again when the step runs, before anything is sent; a failing one ends the run with its
// own code and sends nothing. The messaging guards reuse the send path's own consent and template rules (no copy).
describe('M6-04 guards: consent, contact_not_erased, missing_in_external, template_usable', () => {
  const ALL = ['booking_active', 'consent', 'contact_not_erased', 'missing_in_external', 'template_usable'];
  const guarded = (guards: string[], params: Record<string, string> = REMINDER): WorkflowDefinition => ({
    steps: [
      { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * HOUR },
      { id: 'send', type: 'action', action: 'send_message', guards, params },
    ],
  });
  const ended = async (w: World) => (await runs(w)).map((r) => `${r.state}:${r.reason}`);
  const erase = async (contactId: string) => {
    const pg = await t.raw('postgres');
    await pg.query(`update contact.contact set status = 'erased' where id = $1`, [contactId]);
  };

  it('the catalogue lists all four, publish accepts a step naming them, and with all holding the reminder goes once', async () => {
    for (const g of ALL) expect(automation.guardNames(), g).toContain(g);
    const w = await world('guards-pass');
    const a = await person(w, 'Hiba Guard');
    const { due } = await setup(w, guarded(ALL), [a]);
    await runStep(w, due);
    expect(await ended(w)).toEqual(['completed:null']);
    expect(w.sim.controls.messages).toHaveLength(1);
  });

  it('consent: the only attendee opted out of reminders - nothing is sent, the run ends consent_missing', async () => {
    const w = await world('guard-consent');
    const a = await person(w, 'Iman Guard');
    const { due } = await setup(w, guarded(['booking_active', 'consent']), [a]);
    optedOut.add(`${a}|transactional`);
    await runStep(w, due);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await attempts(w)).toHaveLength(0);
    expect(await ended(w)).toEqual(['exited:consent_missing']);
    expect(await lines(w)).toContain('consent_missing');
    expect(await actionLog(w)).toBe(0);
    // one behaviour for "everyone refused on consent": the guard makes the same one visit Task the action makes
    const ts = await tasks(w);
    expect(ts.map((x) => x.type_code)).toEqual(['deadline']);
    expect(await lines(w)).not.toContain('handed_off');
  });

  it('consent on a MARKETING step nobody consented to skips that step; the reminder after it still goes', async () => {
    const w = await world('guard-offer-then-reminder', {
      templates: [
        { name: 'appointment_reminder', meta: 'UTILITY', platform: 'transactional' },
        { name: 'spring_offer', meta: 'MARKETING', platform: 'marketing' },
      ],
    });
    const a = await person(w, 'Pari Guard'); // no marketing consent
    const def: WorkflowDefinition = {
      steps: [
        { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * HOUR },
        {
          id: 'offer',
          type: 'action',
          action: 'send_message',
          guards: ['booking_active', 'consent', 'template_usable'],
          params: { template: 'spring_offer', language: 'en', category: 'marketing' },
        },
        { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'], params: REMINDER },
      ],
    };
    const { due } = await setup(w, def, [a]);
    await runStep(w, due);
    expect(await ended(w)).toEqual(['completed:null']);
    expect(await lines(w)).toEqual(expect.arrayContaining(['consent_missing', 'handed_off']));
    const names = w.sim.controls.messages.map((m) =>
      m.request.content.kind === 'template' ? m.request.content.templateName : '',
    );
    expect(names).toEqual(['appointment_reminder']);
    expect(await tasks(w)).toHaveLength(0); // a marketing message owes nothing
  });

  it('consent with no send path wired fails loudly (a retry), never a false consent_missing', async () => {
    const w = await world('guard-no-send-path');
    const a = await person(w, 'Qamar Guard');
    const bookingId = await book(w, [a]);
    const bare = new AutomationRegistry();
    registerWorkflowMessaging(bare, { clock, registry, sendPath: () => undefined });
    const guard = bare.guard('consent');
    await expect(
      t.db.withTenant(w.tenantId, (tx) =>
        (guard as NonNullable<typeof guard>).check(
          tx,
          { type: 'booking', id: bookingId },
          { action: 'send_message', params: REMINDER },
        ),
      ),
    ).rejects.toThrow(/send path/);
  });

  it('template_usable is not re-judged at delivery: a template paused after the hand-off fails loudly with ONE staff Task, as before', async () => {
    const w = await world('guard-template-late');
    const a = await person(w, 'Rana Guard');
    const { due } = await setup(w, guarded(['booking_active', 'consent', 'template_usable']), [a]);
    clock.set(due);
    await drain(poolB); // handed off to pool a
    expect(await lines(w)).toContain('handed_off');
    const pg = await t.raw('postgres');
    await pg.query(`update inbound.whatsapp_template set meta_status = 'PAUSED' where connection_id = $1`, [
      w.connection,
    ]);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(staffTaskCalls).toHaveLength(1);
    const codes = (await attempts(w)).map((x) => x.status);
    expect(codes).toEqual(['failed']);
  });

  it('contact_not_erased: an erased attendee beside a merged one leaves nobody active - the run ends contact_erased', async () => {
    const w = await world('guard-erased-merged');
    const a = await person(w, 'Sana Guard');
    const b = await person(w, 'Tala Guard');
    const { due } = await setup(w, guarded(['booking_active', 'contact_not_erased']), [a, b]);
    await erase(a);
    const pg = await t.raw('postgres');
    await pg.query(`update contact.contact set status = 'merged', merged_into = $2 where id = $1`, [b, a]);
    await runStep(w, due);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await ended(w)).toEqual(['exited:contact_erased']);
  });

  it('consent: one of two attendees opted out - the guard holds and only the other is messaged', async () => {
    const w = await world('guard-consent-some');
    const a = await person(w, 'Jana Guard');
    const b = await person(w, 'Kamal Guard');
    const { due } = await setup(w, guarded(['booking_active', 'consent']), [a, b]);
    optedOut.add(`${a}|transactional`);
    await runStep(w, due);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect(await ended(w)).toEqual(['completed:null']);
  });

  it('template_usable: a paused template - nothing is sent, the run ends template_not_usable, the visit gets its one Task', async () => {
    const w = await world('guard-template', {
      templates: [
        { name: 'appointment_reminder', meta: 'UTILITY', platform: 'transactional', status: 'PAUSED' },
      ],
    });
    const a = await person(w, 'Lina Guard');
    const { due, bookingId } = await setup(w, guarded(['booking_active', 'template_usable']), [a]);
    await runStep(w, due);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await attempts(w)).toHaveLength(0);
    expect(await ended(w)).toEqual(['exited:template_not_usable']);
    expect(await lines(w)).toContain('template_not_usable');
    // a transactional message the visit is owed: staff are told, once, exactly as the action itself would
    const ts = await tasks(w);
    expect(ts.map((x) => `${x.type_code}:${x.booking_id}`)).toEqual([`deadline:${bookingId}`]);
  });

  it('contact_not_erased: the attendee is erased while the run waits - nothing is sent, the run ends contact_erased', async () => {
    const w = await world('guard-erased');
    const a = await person(w, 'Maha Guard');
    const { due } = await setup(w, guarded(['booking_active', 'contact_not_erased']), [a]);
    await erase(a);
    await runStep(w, due);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await attempts(w)).toHaveLength(0);
    expect(await ended(w)).toEqual(['exited:contact_erased']);
    expect(await lines(w)).toContain('contact_erased');
  });

  it('contact_not_erased is checked again before pool a calls the provider: erased after the hand-off, nothing goes', async () => {
    const w = await world('guard-erased-late');
    const a = await person(w, 'Nada Guard');
    const { due } = await setup(w, guarded(['booking_active', 'contact_not_erased']), [a]);
    clock.set(due);
    await drain(poolB); // handed off to pool a
    expect(await lines(w)).toContain('handed_off');
    await erase(a);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
  });

  it('missing_in_external: an open "missing" item from Unite holds the step (nothing sent, held_attention), as before', async () => {
    const w = await world('guard-missing');
    const a = await person(w, 'Omar Guard');
    const { due, bookingId } = await setup(w, guarded(['booking_active', 'missing_in_external']), [a]);
    await t.db.withTenant(w.tenantId, async (tx) => {
      const conn = await tx.db
        .insertInto('platform.unite_connection')
        .values({ name: `Guard link ${++seq}`, credential_ref: 'ref' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('platform.sync_attention_item')
        .values({
          unite_connection_id: conn.id,
          location_id: w.locationId,
          kind: 'missing',
          appointment_id: `appt-${++seq}`,
          booking_id: bookingId,
        })
        .execute();
    });
    await runStep(w, due);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await lines(w)).toContain('held_attention');
    expect(await ended(w)).toEqual(['waiting:null']);
  });
});

// M16-08f (05f section 47, points E and F): a message step of a booking runs only until 24 hours after it became due. An
// automation paused over the due time and resumed later never sends "your visit is in 2 days" hours before the visit.
describe('M16-08f send_message: a reminder resumed late is dropped, a reminder resumed soon after its time is sent', () => {
  const EARLY = (): WorkflowDefinition => ({
    steps: [
      { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * DAY },
      { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'], params: REMINDER },
    ],
  });
  // `05f` §47 F: a marketing message about a visit (a review request, a check-in) keeps the business's own window
  const MARKETING_OWN_WINDOW = (): WorkflowDefinition => ({
    steps: [
      { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * DAY },
      {
        id: 'send',
        type: 'action',
        action: 'send_message',
        guards: ['booking_active'],
        params: { template: 'spring_offer', language: 'en', category: 'marketing' },
        dropAfterMs: 3 * DAY,
      },
    ],
  });
  const resumeAt = async (late: number, marketing = false) => {
    const w = await world(
      `late-${late}${marketing ? '-m' : ''}`,
      marketing
        ? { templates: [{ name: 'spring_offer', meta: 'MARKETING', platform: 'marketing' }] }
        : undefined,
    );
    const a = await person(w, 'Amal Test');
    if (marketing) marketingConsent.add(a);
    const startsAt = new Date(clock.now().getTime() + 10 * DAY);
    startsAt.setUTCMinutes(0, 0, 0);
    const wf = await publish(w, `wf-${++seq}`, marketing ? MARKETING_OWN_WINDOW() : EARLY());
    const id = (wf as { id: string }).id;
    await book(w, [a], startsAt);
    await drain(poolB);
    const due = new Date(startsAt.getTime() - 2 * DAY);
    const who = (tx: TenantTx) => ({
      access: createAccess({ tx, catalogue, actor: w.admin, clock }),
      actor: w.admin,
      correlationId: uuidv7(),
    });
    clock.set(new Date(due.getTime() - HOUR));
    await t.db.withTenant(w.tenantId, (tx) => pauseWorkflow(tx, who(tx), id));
    clock.set(new Date(due.getTime() + late));
    await t.db.withTenant(w.tenantId, (tx) =>
      resumeWorkflow(tx, { ...who(tx), automation, clock, registry }, id),
    );
    await drain(poolB);
    await drain(poolA);
    return w;
  };

  it('resumed 30 hours after it was due: nothing is sent, no Task, the step is expired and the run goes on to its end', async () => {
    const w = await resumeAt(30 * HOUR);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await tasks(w)).toHaveLength(0);
    expect(await lines(w)).toContain('expired');
    expect((await runs(w)).map((r) => r.state)).toEqual(['completed']);
  });

  it('a marketing message about the visit with its own window of three days, resumed 30 hours late, is sent once (the reminder above is not)', async () => {
    const w = await resumeAt(30 * HOUR, true);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect(await lines(w)).not.toContain('expired');
    expect(await tasks(w)).toHaveLength(0);
  });

  it('resumed 2 hours after it was due: the message is sent once', async () => {
    const w = await resumeAt(2 * HOUR);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect(await lines(w)).not.toContain('expired');
    expect(await tasks(w)).toHaveLength(0);
    expect(await actionLog(w)).toBe(1);
  });
});
