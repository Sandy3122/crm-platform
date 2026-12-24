// M16-08a2 part 1 (PADR-051, PADR-101 amendment 2), the parts that need visits and the real send path: the engine runs an
// automation Setup by Setup, and the Setups of one visit stay in step with it. Written before the code, from the plan's test
// list (13 narrowed, 14, and the marketing cap). The harness is the one of test/workflow-send-message.test.ts: real Contact and
// Scheduling records, the real send path, the simulated provider. Definitions with several Setups are stored below the
// application (root SQL): the publish gate stays closed in this part.
//
//   plan 13 (narrowed) a moved visit re-anchors the waiting runs of Setups 1 and 2; `stepStillValid` judges a send of Setup 2 by
//           Setup 2's own wait and by Setup 2's own steps                                    -> `a moved visit`
//   plan 14 sync cancellation: a rebooking within the grace hold stops every Setup            -> `sync cancellation`
//   extra   a second MARKETING Setup in one hour is dropped and logged, the first is sent;
//           two transactional Setups both go (the hourly cap is for marketing only, PADR-088) -> `the hourly marketing cap`
//   extra   a visit that is gone before its event is seen: one run, no pass over the Setups    -> `a visit that is gone`
//
// NOT covered here: reminders set up again and reports (part 2), the publish gate (part 3), the conditions of a Setup on a
// visit (`visit` conditions), the HTTP contract. Synthetic data only: reserved phone range 97150000xxxx.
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
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import {
  cancelBooking,
  createBooking,
  linkRebooking,
  rescheduleBooking,
} from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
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
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testEvents } from './support/events.ts';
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
  // the production guards: the engine's fast path for a visit that is gone judges these two
  guards: ['booking_active', 'not_rebooked'],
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

async function runStep(_w: World, due: Date) {
  clock.set(due);
  await drain(poolB);
  await drain(poolA);
}

// ---- what this file adds to that harness ----------------------------------------------------------------------------------
type Json = Record<string, unknown>;
const mkSetup = (id: string, steps: Json[]): Json => ({ id, title: '', mode: 'none', conditions: [], steps });
const sendStep = (id: string, params: Record<string, string> = REMINDER, extra: Json = {}): Json => ({
  id,
  type: 'action',
  action: 'send_message',
  guards: ['booking_active'],
  params,
  ...extra,
});
// the cancellation notice goes to the people whose seat was cancelled
const NOTICE = { ...REMINDER, recipients: 'cancelled' };
const waitAnchor = (id: string, anchor: string, offsetMs: number): Json => ({
  id,
  type: 'wait_anchor',
  anchor,
  offsetMs,
});
const MARKETING = {
  template: 'spring_offer',
  language: 'en',
  category: 'marketing',
  var_name: 'first_name',
};
async function storeBelow(workflowId: string, definition: unknown) {
  const root = await t.raw('postgres');
  const json = JSON.stringify(definition);
  await root.query('update platform.workflow set definition = $2::jsonb where id = $1', [workflowId, json]);
  await root.query('update platform.workflow_version set definition = $2::jsonb where workflow_id = $1', [
    workflowId,
    json,
  ]);
}
const runRows = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ id: string; setup_id: string | null; state: string; reason: string | null }>`
        select id, setup_id, state, reason from platform.workflow_run order by id`.execute(tx.db)
      ).rows,
  );
const states = async (w: World) => (await runRows(w)).map((r) => `${r.setup_id}:${r.state}:${r.reason}`);
const reschedule = (w: World, bookingId: string, startsAt: Date) =>
  t.db.withTenant(w.tenantId, (tx) =>
    rescheduleBooking(
      tx,
      { clock, events: { bus, origin: 'user', correlationId: uuidv7() } },
      { bookingId, startsAt },
    ),
  );
const stillValid = (w: World, key: string) =>
  t.db.withTenant(w.tenantId, (tx) => engine.stepStillValid(tx, key));

// ====================================================================================================================
describe('a moved visit follows the waiting runs of every Setup (plan 13, narrowed)', () => {
  const twoReminders = {
    setups: [
      mkSetup('s1', [waitAnchor('w1', 'booking.starts_at', -2 * HOUR), sendStep('send1')]),
      mkSetup('s2', [waitAnchor('w2', 'booking.starts_at', -HOUR), sendStep('send2')]),
    ],
  };

  it.each([
    ['later', 3 * HOUR],
    ['earlier', -3 * HOUR],
  ])(
    'moved %s: both reminders go once, for the new time only; the old times send nothing',
    async (_dir, shift) => {
      const w = await world(`moved-${_dir}`);
      const a = await person(w, 'Hana Test');
      const wf = (await publish(w, `wf-${++seq}`, reminder())).id;
      await storeBelow(wf, twoReminders);
      const startsAt = visitTime();
      const bookingId = await book(w, [a], startsAt);
      await drain(poolB);
      expect(await states(w), 'both Setups wait for the visit').toEqual([
        's1:waiting:null',
        's2:waiting:null',
      ]);

      const moved = new Date(startsAt.getTime() + shift);
      await reschedule(w, bookingId, moved);
      await drain(poolB);
      expect(await states(w), 'following the move started no run and ended none').toEqual([
        's1:waiting:null',
        's2:waiting:null',
      ]);
      const due = (offset: number, at: Date) => new Date(at.getTime() + offset + MIN);
      const stamps =
        shift > 0
          ? // later: the old times pass first and send nothing
            [due(-HOUR, startsAt), due(-2 * HOUR, moved), due(-HOUR, moved)]
          : // earlier: the new times come first; the old times pass last and send nothing more
            [due(-2 * HOUR, moved), due(-HOUR, moved), due(-HOUR, startsAt)];
      const expectedAfter = shift > 0 ? [0, 1, 2] : [1, 2, 2];
      for (const [i, stamp] of stamps.entries()) {
        await runStep(w, stamp);
        expect(w.sim.controls.messages, `${_dir}: after look ${i + 1}`).toHaveLength(
          expectedAfter[i] as number,
        );
      }
      expect(await states(w)).toEqual(['s1:completed:null', 's2:completed:null']);
      const keys = (await attempts(w)).map((r) => r.idempotency_key);
      expect(keys).toHaveLength(2);
      for (const key of keys) expect(key, 'the key names the NEW visit time').toContain(moved.toISOString());
      expect(new Set(keys.map((k) => k.split('|')[0])).size, 'one send for each Setup run').toBe(2);
      expect(await actionLog(w)).toBe(2);
    },
  );

  it("stepStillValid judges a send of Setup 2 by Setup 2 only: its own steps and its own wait; a key naming another Setup's step is not valid", async () => {
    const w = await world('valid');
    const a = await person(w, 'Iman Test');
    const wf = (await publish(w, `wf-${++seq}`, reminder())).id;
    // Setup 1 counts from the END of the visit (an hour before it), Setup 2 from its START: two different anchors in one definition
    await storeBelow(wf, {
      setups: [
        mkSetup('s1', [waitAnchor('w1', 'booking.ends_at', -HOUR), sendStep('send1')]),
        mkSetup('s2', [waitAnchor('w2', 'booking.starts_at', -2 * HOUR), sendStep('send2')]),
      ],
    });
    const startsAt = visitTime();
    const bookingId = await book(w, [a], startsAt);
    await drain(poolB);
    await runStep(w, new Date(startsAt.getTime() - 2 * HOUR + MIN)); // Setup 2's reminder
    await runStep(w, new Date(startsAt.getTime() - 30 * MIN + MIN)); // Setup 1's message (visit end less an hour)
    expect(w.sim.controls.messages).toHaveLength(2);
    const rows = await runRows(w);
    const run2 = rows.find((r) => r.setup_id === 's2');
    const keys = (await attempts(w)).map((r) => r.idempotency_key);
    const key1 = keys.find((k) => k.split('|')[1] === 'send1') as string;
    const key2 = keys.find((k) => k.split('|')[1] === 'send2') as string;
    expect(key2.startsWith(`${run2?.id}|send2|`)).toBe(true);
    // both are valid while the visit stays as it was
    expect(await stillValid(w, key1)).toBe(true);
    expect(await stillValid(w, key2)).toBe(true);
    // a key of run 2 that names Setup 1's step: that step is not in Setup 2, so it is not a send of this run: refused
    expect(await stillValid(w, key2.replace('|send2|', '|send1|'))).toBe(false);
    // and the other way round
    expect(await stillValid(w, key1.replace('|send1|', '|send2|'))).toBe(false);
    // the visit moves after the messages went: each is "visit moved" by ITS OWN anchor (ends_at and starts_at both moved)
    await reschedule(w, bookingId, new Date(startsAt.getTime() + 3 * HOUR));
    expect(await stillValid(w, key1)).toBe('visit_moved');
    expect(await stillValid(w, key2)).toBe('visit_moved');
  });

  it("a send of a Setup with NO wait of its own is not judged by another Setup's wait (here an `ends_at` wait in Setup 1)", async () => {
    const w = await world('valid-nowait');
    const a = await person(w, 'Jana Test');
    const wf = (await publish(w, `wf-${++seq}`, reminder())).id;
    await storeBelow(wf, {
      setups: [
        mkSetup('s1', [waitAnchor('w1', 'booking.ends_at', HOUR), sendStep('send1')]),
        mkSetup('s2', [sendStep('send2')]), // no wait: counts from the start of its run
      ],
    });
    const startsAt = visitTime();
    await book(w, [a], startsAt);
    await drain(poolB);
    await drain(poolA);
    const run2 = (await runRows(w)).find((r) => r.setup_id === 's2');
    expect(run2?.state, 'Setup 2 did not wait for Setup 1').toBe('completed');
    expect(w.sim.controls.messages).toHaveLength(1);
    // a key of Setup 2's send that carries the visit start as its anchor: right for a step that follows no wait of its own,
    // and "moved" only if Setup 1's `ends_at` wait were taken for its wait
    expect(await stillValid(w, `${run2?.id}|send2|${startsAt.toISOString()}`)).toBe(true);
  });
});

// ====================================================================================================================
const DAYS_AFTER = 24 * HOUR;
describe('sync cancellation (plan 14): a rebooking within the grace hold stops every Setup', () => {
  const GRACE = 15 * MIN;
  const cancelNotices = {
    syncGraceMs: GRACE,
    setups: [
      mkSetup('s1', [sendStep('notice1', NOTICE, { guards: [] })]),
      mkSetup('s2', [sendStep('notice2', NOTICE, { guards: [] })]),
    ],
  };
  async function cancelledBySync(w: World, a: string) {
    const wf = (
      await publish(
        w,
        `wf-${++seq}`,
        { steps: [sendStep('placeholder', NOTICE, { guards: [] })] } as unknown as WorkflowDefinition,
        'booking.cancelled',
      )
    ).id;
    await storeBelow(wf, cancelNotices);
    const old = await book(w, [a], visitTime());
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(
        tx,
        { clock, events: { bus, origin: 'sync', correlationId: uuidv7() } },
        { bookingId: old, reason: 'removed in external system' },
      ),
    );
    await drain(poolB);
    return old;
  }

  it('rebooked inside the hold: nothing is sent, no Setup is left running, every run there is ends `rebooked`', async () => {
    const w = await world('grace-rebooked');
    const a = await person(w, 'Kamal Test');
    const old = await cancelledBySync(w, a);
    expect(w.sim.controls.messages, 'held: nothing sent yet').toHaveLength(0);
    expect(
      (await runRows(w)).some((r) => r.state === 'completed' || r.state === 'exited'),
      'and nothing ended yet',
    ).toBe(false);
    const moved = await book(w, [a], new Date(visitTime().getTime() + HOUR));
    await t.db.withTenant(w.tenantId, (tx) =>
      linkRebooking(tx, { events: testEvents(), clock }, { cancelledBookingId: old, newBookingId: moved }),
    );
    clock.advance(GRACE + MIN);
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    // "stops every Setup": whether the pass writes a row for Setup 2 is the engine's choice (the plan asks only that no Setup
    // of this event acts), so what is asked is: every run that exists ended `rebooked`, none waits, none acted
    const after = await states(w);
    expect(after.length).toBeGreaterThanOrEqual(1);
    for (const x of after) expect(x).toMatch(/^s\d:exited:rebooked$/);
    expect(await actionLog(w)).toBe(0);
    clock.advance(DAYS_AFTER);
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages, 'and a day later still nothing').toHaveLength(0);
    expect((await runRows(w)).filter((r) => r.state === 'waiting')).toEqual([]);
  });

  it('control: cancelled for good, nobody rebooked: after the hold each Setup sends its notice once', async () => {
    const w = await world('grace-control');
    const a = await person(w, 'Latif Test');
    await cancelledBySync(w, a);
    clock.advance(GRACE - 2 * MIN);
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages, 'still held').toHaveLength(0);
    clock.advance(4 * MIN);
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(2);
    expect(await states(w)).toEqual(['s1:completed:null', 's2:completed:null']);
    expect(await actionLog(w)).toBe(2);
  });
});

// ====================================================================================================================
describe('the hourly marketing cap holds between Setups of one automation', () => {
  const templates: TemplateSpec[] = [
    { name: 'appointment_reminder', meta: 'UTILITY', platform: 'transactional' },
    { name: 'spring_offer', meta: 'MARKETING', platform: 'marketing' },
  ];
  async function conversationOf(w: World, contactId: string): Promise<string> {
    return t.db.withTenant(w.tenantId, async (tx) => {
      const point = (await listContactPoints(tx, contactId)).filter((x) => x.kind === 'phone')[0];
      const digits = (point?.value ?? '').replace(/^\+/, '');
      const row = await sql<{ id: string }>`
        insert into inbound.whatsapp_conversation
          (connection_id, contact_wa_id, last_inbound_at, window_expires_at, created_at, updated_at)
        values (${w.connection}, ${digits}, ${clock.now()}, ${new Date(clock.now().getTime() + DAY)},
                ${clock.now()}, ${clock.now()})
        returning id`.execute(tx.db);
      return row.rows[0]?.id as string;
    });
  }
  const flagOf = (w: World, conversationId: string) =>
    t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (
          await sql<{ automation_flag_code: string | null }>`
          select automation_flag_code from inbound.whatsapp_conversation where id = ${conversationId}`.execute(
            tx.db,
          )
        ).rows[0],
    );

  it('two marketing Setups in one hour for one person: the first is sent, the second is dropped, flagged and logged; its run still ends', async () => {
    logLines.length = 0;
    const w = await world('cap-setups', { templates });
    const a = await person(w, 'Maryam Test');
    marketingConsent.add(a);
    const conv = await conversationOf(w, a);
    const wf = (await publish(w, `wf-${++seq}`, reminder())).id;
    await storeBelow(wf, {
      setups: [
        mkSetup('s1', [sendStep('offer1', MARKETING)]),
        mkSetup('s2', [sendStep('offer2', MARKETING)]),
      ],
    });
    const first = visitTime();
    await book(w, [a], first);
    await drain(poolB);
    clock.set(new Date(first.getTime() - 2 * HOUR));
    await drain(poolA);
    expect(w.sim.controls.messages, 'only the first offer reaches the provider').toHaveLength(1);
    expect(await states(w)).toEqual(['s1:completed:null', 's2:completed:null']);
    expect((await flagOf(w, conv))?.automation_flag_code).toBe('automation_cap_hour');
    const logged = logLines.filter((l) => l.includes('messaging.automation_cap')).map((l) => JSON.parse(l));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 'warn', reason_code: 'automation_cap_hour', ref_id: wf });
    expect(await tasks(w), 'nobody is owed a Task for an offer').toHaveLength(0);
    expect(await attempts(w), 'the dropped send leaves no attempt row').toHaveLength(1);
  });

  it('control: two TRANSACTIONAL Setups in one hour both go (the cap is for marketing only), so the drop above is the cap and not the Setups', async () => {
    const w = await world('cap-transactional', { templates });
    const a = await person(w, 'Nawal Test');
    const conv = await conversationOf(w, a);
    const wf = (await publish(w, `wf-${++seq}`, reminder())).id;
    await storeBelow(wf, {
      setups: [mkSetup('s1', [sendStep('remind1')]), mkSetup('s2', [sendStep('remind2')])],
    });
    await book(w, [a], visitTime());
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(2);
    expect((await flagOf(w, conv))?.automation_flag_code).toBeNull();
    expect(await states(w)).toEqual(['s1:completed:null', 's2:completed:null']);
  });
});

// ====================================================================================================================
describe('a visit that is gone before its event is seen', () => {
  it('ends once for the event: one run, no pass over the other Setups, nothing sent', async () => {
    const w = await world('gone');
    const a = await person(w, 'Omar Test');
    const wf = (await publish(w, `wf-${++seq}`, reminder())).id;
    await storeBelow(wf, {
      setups: [mkSetup('s1', [sendStep('send1')]), mkSetup('s2', [sendStep('send2')])],
    });
    const id = await book(w, [a], visitTime()); // `booking.created` is in the queue, not seen yet
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(
        tx,
        { clock, events: { bus, origin: 'user', correlationId: uuidv7() } },
        { bookingId: id, reason: 'asked' },
      ),
    );
    await drain(poolB);
    await drain(poolA);
    const rows = await runRows(w);
    expect(
      rows.filter((r) => r.state !== 'exited' && r.state !== 'blocked'),
      'nothing runs for a visit that is gone',
    ).toEqual([]);
    expect(rows, 'judged once for the event, not once for each Setup').toHaveLength(1);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect(await actionLog(w)).toBe(0);
  });
});
