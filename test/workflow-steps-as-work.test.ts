// M6-06 steps as work (PADR-051 `05d` 95-105, PADR-082 points 4 and 6, PADR-049; A4 (d) and (g)):
//   - an external step (pool a) is HANDED OFF: the timer enqueues the send in the pool of the action, with the step's
//     execution key as the idempotency key and the step's deadline as its `drop_after`; the timer never calls the vendor;
//   - the attempt is the messaging module's own record (`inbound.message_attempt`, committed `pending` before the call and
//     fenced by attempt, M4-07); the workflow adds nothing a second time (no migration), and run history says
//     `handed_off`, never "sent";
//   - a crash at any of three points sends at most once: before the call, after the call, after the answer;
//   - a step's own `drop_after` can shorten the run's deadline, so a late step is dropped and recorded, never sent late;
//   - every action declares its pool, and a pool-a action names a registered work kind of pool a.
// The `send_message` action below is the test double of what M6-10 builds (the real action, with template and category
// rules); it calls the real send path in the timer's transaction exactly as the real one will.
// Synthetic data only: reserved phone range 97150000xxxx.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createWorkflowEngine,
  publishWorkflow,
  WORKFLOW_TIMER_KIND,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { archiveWorkflow, pauseWorkflow, resumeWorkflow } from '../src/platform/automation/lifecycle.ts';
import {
  AutomationRegistry,
  assertActionPools,
  checkActionPools,
} from '../src/platform/automation/registry.ts';
import { cancelBooking, createBooking, rescheduleBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ContactRef,
  createSimulatedChannel,
  type MessagingChannel,
  type OutboundContent,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import { createSendPath, SEND_KIND, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const automation = new AutomationRegistry();

// ---- the send path with its test-side ports (as test/messaging-send.test.ts builds it) -----------------------------------
let engine: ReturnType<typeof createWorkflowEngine>;
const sims = new Map<string, SimulatedChannel>();
const alerts: Record<string, unknown>[] = [];
const staffTasks: Record<string, unknown>[] = [];
const outbox = new Map<string, { to: ContactRef; content: OutboundContent }>();
const sendDeps = {
  registry,
  clock,
  metrics: new MetricsRegistry(),
  logger: createLogger({ clock, destination: { write: () => true } as never }),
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
  earliestSendTime: async (_contactPointId: string | undefined, now: Date) => now,
  staffTask: async (_tx: TenantTx, a: Record<string, unknown>) => {
    staffTasks.push(a);
  },
  alert: (a: Record<string, unknown>) => {
    alerts.push(a);
  },
  // the engine that handed the send off judges it again just before the call (built in beforeAll)
  stepStillValid: (tx: TenantTx, a: { idempotencyKey: string }) =>
    engine.stepStillValid(tx, a.idempotencyKey),
} as unknown as SendDeps;
const send = createSendPath(sendDeps);
registry.register(sendKind(sendDeps));

// ---- the catalogue: one external action (pool a) and one internal (pool b) -------------------------------------------------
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
  name: 'booking.cancelled',
  module: 'scheduling',
  eventType: 'booking.cancelled',
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  entityType: 'booking',
  onLateEvent: 'start',
});
// two more external kinds to show the engine's refusals: one with no implementation, one that forgets to hand off
for (const [name, kind] of [
  ['tell_staff', 'notify_staff'],
  ['tag_it', 'tag_or_list'],
] as const)
  automation.registerAction({
    emits: [],
    noEmitReason: 'a test fixture publishes no business event',
    name,
    module: 'messaging',
    kind,
    guards: ['record_state'],
    expiry: { dropAfterMs: DAY },
    idempotencyKey: 'run_step_anchor',
    writesVia: 'messaging',
    pool: 'a',
    workKind: SEND_KIND,
    permissions: [],
    noPermissionReason: 'a test action with no real permission behind it',
  });
automation.registerAction({
  emits: [],
  noEmitReason: 'a test fixture publishes no business event',
  name: 'send_reminder',
  module: 'messaging',
  kind: 'send_message',
  guards: ['record_state'],
  expiry: { dropAfterMs: DAY },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'messaging',
  pool: 'a',
  workKind: SEND_KIND,
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  transactional: true,
});

interface World {
  tenantId: string;
  location: string;
  service: string;
  admin: { kind: 'membership'; id: string };
  connection: string;
  sim: SimulatedChannel;
}
let t: TestDb;
let seq = 0;
let phone = 2000;
let crashAfterRequest = false;
/** what the test double handed to the send path, per execution key (ids only) */
const handedOff: { key: string; dropAfter: Date | null }[] = [];

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  // the test double of M6-10's `send_message`: the real send path, in the timer's transaction
  automation.registerActionImpl('send_message', async (tx, req) => {
    const w = worldByTenant.get(tx.tenantId) as World;
    const digits = `97150000${phone++}`;
    const loc = await sql<{ location_id: string }>`
      select location_id from platform.booking where id = ${req.run.entityId}`.execute(tx.db);
    const res = await send.requestSend(tx, {
      category: 'transactional',
      locationId: loc.rows[0]?.location_id ?? w.location,
      bookingId: req.run.entityId,
      senderKey: digits,
      to: { kind: 'phone', digits },
      content: {
        kind: 'template',
        templateName: 'appointment_reminder',
        language: 'en',
        bodyValues: { time: '10:30' },
      },
      // the step's execution key and deadline travel with the send (PADR-082 point 4)
      idempotencyKey: req.key,
      ...(req.dropAfter ? { dropAfter: req.dropAfter } : {}),
      correlationId: req.run.correlationId,
    });
    if (!res.ok) throw new Error(`send refused: ${res.code}`);
    handedOff.push({ key: req.key, dropAfter: req.dropAfter });
    if (crashAfterRequest) {
      crashAfterRequest = false;
      throw new Error('crash after the send was requested, before the step committed');
    }
    return 'handed_off';
  });
  automation.registerActionImpl('tag_or_list', async () => undefined); // forgets to return 'handed_off'
  engine = createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor: async () => {
      throw new Error('no executor');
    },
  });
});
afterAll(async () => {
  await t?.dispose();
});
afterEach(async () => {
  const pg = await t.raw('postgres');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  alerts.length = 0;
  staffTasks.length = 0;
  handedOff.length = 0;
  crashAfterRequest = false;
});

const worldByTenant = new Map<string, World>();
async function world(label: string): Promise<World> {
  const tenant = await makeTenant(t.db, `M606 ${label}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m606-${++seq}.example@example.invalid`,
  });
  const admin = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, admin, ['workflows.publish']);
  const connectionSetup = await t.db.withConnector(tenant.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-${label}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${label}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_${label}`.slice(0, 60),
    });
  });
  const sim = createSimulatedChannel({ clock });
  sims.set(connectionSetup, sim);
  sim.controls.setTemplate({
    providerTemplateId: 'tp_reminder',
    name: 'appointment_reminder',
    language: 'en',
    category: 'UTILITY',
    status: 'APPROVED',
  });
  const base = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const s = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connectionSetup}, ${l.id})`.execute(tx.db);
    await registerTemplate(
      tx,
      {
        connection_id: connectionSetup,
        meta_status: 'APPROVED',
        template_name: 'appointment_reminder',
        language: 'en',
        meta_category: 'UTILITY',
        platform_category: 'transactional',
      },
      clock,
    );
    return { location: l.id, service: s.id };
  });
  const w: World = { tenantId: tenant.tenantId, admin, connection: connectionSetup, sim, ...base };
  worldByTenant.set(tenant.tenantId, w);
  return w;
}

const inTenant = <T>(w: World, fn: (tx: TenantTx, access: ReturnType<typeof createAccess>) => Promise<T>) =>
  t.db.withTenant(w.tenantId, (tx) => fn(tx, createAccess({ tx, catalogue, actor: w.admin, clock })));

/** The shared clock only moves forward, so each test's visit is a day after the clock's time at that moment. */
const visitTime = () => {
  const d = new Date(clock.now().getTime() + DAY);
  d.setUTCMinutes(0, 0, 0);
  return d;
};
let resourceSeq = 0;
async function book(w: World, startsAt: Date): Promise<string> {
  const resource = await t.db.withTenant(
    w.tenantId,
    async ({ db }) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ location_id: w.location, name: `Chair ${++resourceSeq}` })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  return inTenant(
    w,
    async (tx, access) =>
      (
        await createBooking(
          tx,
          { clock, access, events: { bus, origin: 'user', correlationId: uuidv7() } },
          { locationId: w.location, serviceId: w.service, startsAt, resourceIds: [resource] },
        )
      ).id,
  );
}
const publish = (w: World, name: string, definition: WorkflowDefinition, triggerEvent = 'booking.created') =>
  inTenant(w, (tx, access) =>
    publishWorkflow(
      tx,
      { clock, access, automation, actor: w.admin, correlationId: uuidv7() },
      { name, triggerEvent, definition, allowChained: false },
    ),
  );

const poolB = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'm606-b', concurrency: 4 });
const poolA = () => new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'm606-a', concurrency: 4 });
async function drain(p: () => WorkerPool): Promise<void> {
  for (let i = 0; i < 100; i++) if ((await p().runOnce()).length === 0) return;
  throw new Error('queue did not drain');
}

const reminder = (extra: Record<string, unknown> = {}): WorkflowDefinition => ({
  steps: [
    { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * HOUR },
    { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'], ...extra },
  ],
});

const attemptsOf = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{
          status: string;
          idempotency_key: string | null;
          drop_after: Date | null;
          attempt_no: number;
        }>`
        select status, idempotency_key, drop_after, attempt_no from inbound.message_attempt order by created_at`.execute(
          tx.db,
        )
      ).rows,
  );
const sendItems = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ state: string; pool: string; drop_after: Date | null }>`
        select state, pool, drop_after from platform.work_item where kind = ${SEND_KIND}`.execute(tx.db)
      ).rows,
  );
const runs = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ id: string; state: string; reason: string | null }>`
        select id, state, reason from platform.workflow_run order by created_at`.execute(tx.db)
      ).rows,
  );
const lines = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ step_id: string; outcome_code: string }>`
        select step_id, outcome_code from platform.workflow_run_step order by created_at, step_id`.execute(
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

/** Start the run (event consumer), sleep until the wait is over, and return the booking and its visit time. */
async function startedRun(w: World, definition: WorkflowDefinition) {
  await publish(w, `wf-${++seq}`, definition);
  const startsAt = visitTime();
  const booking = await book(w, startsAt);
  await drain(poolB); // the event consumer starts the run; it sleeps until two hours before the visit
  return { booking, startsAt, due: new Date(startsAt.getTime() - 2 * HOUR) };
}

// ====================================================================================================================
describe('M6-06: an external step is handed off to the pool of its action (A4 (g))', () => {
  it('the timer queues the send in pool a with the step key and the step deadline; the vendor is called only by the send item', async () => {
    const w = await world('handoff');
    const { startsAt, due } = await startedRun(w, reminder());
    expect(await sendItems(w)).toHaveLength(0); // nothing queued while the run sleeps
    clock.set(due);
    await drain(poolB);
    // the timer committed: the run is complete, the step line says HANDED OFF (not "done", not "sent")
    expect((await runs(w)).map((r) => r.state)).toEqual(['completed']);
    expect((await lines(w)).map((l) => `${l.step_id}:${l.outcome_code}`)).toContain('send:handed_off');
    expect((await lines(w)).map((l) => l.outcome_code)).not.toContain('done');
    // the vendor has not been called: that is the send item's job, in its own pool
    expect(w.sim.controls.messages).toHaveLength(0);
    const items = await sendItems(w);
    expect(items).toHaveLength(1);
    expect(items[0]?.pool).toBe('a'); // never pool b
    expect(items[0]?.state).toBe('ready');
    // the queue item and the attempt carry the step's deadline: the visit for a reminder
    expect(new Date(items[0]?.drop_after as Date).getTime()).toBe(startsAt.getTime());
    // the attempt record exists before the vendor call and carries the execution key (PADR-082 point 4)
    const [a] = await attemptsOf(w);
    expect(a?.status).toBe('queued');
    expect(a?.idempotency_key).toBe(handedOff[0]?.key);
    expect(a?.idempotency_key).toMatch(/^[0-9a-f-]{36}\|send\|/);
    // pool a sends it, once
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await attemptsOf(w)).map((x) => x.status)).toEqual(['accepted']);
  });

  it('the registry check: a pool-a action must name a registered work kind that really is pool a', () => {
    expect(checkActionPools(automation, registry)).toEqual([]);
    const broken = new AutomationRegistry();
    const real = automation.actions()[0] as NonNullable<ReturnType<AutomationRegistry['actions']>[number]>;
    broken.registerAction({ ...real, name: 'unknown_kind', workKind: 'messaging.nothing' });
    broken.registerAction({ ...real, name: 'wrong_pool', workKind: WORKFLOW_TIMER_KIND }); // pool b
    broken.registerAction({ ...real, name: 'inline', kind: 'change_field', pool: 'b', workKind: undefined });
    const problems = checkActionPools(broken, registry);
    expect(problems).toHaveLength(2);
    expect(problems.join(' ')).toMatch(/unknown_kind.*not registered/);
    expect(problems.join(' ')).toMatch(/wrong_pool.*pool b, not a/);
  });
});

describe('M6-06: a crash at any of three points sends at most once (PADR-082 point 4; A4 (g))', () => {
  it('1 before the call: the step crashes after asking for the send; nothing was committed; the retry makes one attempt and one message', async () => {
    const w = await world('crash-before');
    const { due } = await startedRun(w, reminder());
    clock.set(due);
    crashAfterRequest = true;
    await poolB().runOnce(); // the timer fails; its transaction rolls back with the attempt and the work item
    expect(await attemptsOf(w)).toHaveLength(0);
    expect(await sendItems(w)).toHaveLength(0);
    expect(await actionLog(w)).toBe(0);
    expect(w.sim.controls.messages).toHaveLength(0);
    clock.advance(5 * MIN); // past the retry delay
    await drain(poolB);
    await drain(poolA);
    expect(await attemptsOf(w)).toHaveLength(1);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await runs(w)).map((r) => r.state)).toEqual(['completed']);
  });

  it('2 after the call: the vendor has the message but the answer is lost; the attempt is outcome_unknown, never sent again, one alert', async () => {
    const w = await world('crash-after-call');
    const { due } = await startedRun(w, reminder());
    clock.set(due);
    await drain(poolB);
    w.sim.controls.loseNextSend({ reached: true }); // the patient has it, the answer was lost
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await attemptsOf(w)).map((a) => a.status)).toEqual(['outcome_unknown']);
    expect(alerts).toHaveLength(1);
    // the queue runs the same send item again (a lost lease, an operator retry): the vendor is not called again
    const pg = await t.raw('postgres');
    for (let i = 0; i < 3; i++) {
      clock.advance(5 * MIN);
      await pg.query(
        "update platform.work_item set state = 'ready', not_before = $1, claimed_by = null, lease_until = null where kind = $2",
        [clock.now(), SEND_KIND],
      );
      await drain(poolA);
    }
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await attemptsOf(w)).map((a) => a.status)).toEqual(['outcome_unknown']);
    // the run's own history never claimed more than a hand-off
    expect((await lines(w)).map((l) => l.outcome_code)).toContain('handed_off');
  });

  it('3 after the answer: the timer item is delivered again after its transaction committed; no second attempt, no second message', async () => {
    const w = await world('crash-after-answer');
    const { due } = await startedRun(w, reminder());
    clock.set(due);
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1);
    // the queue lost the "done" record of the timer item: the same item runs again
    await t.db.withTenant(w.tenantId, async ({ db }) => {
      await sql`update platform.work_item set state = 'ready', finished_at = null, not_before = ${clock.now()}
                where kind = ${WORKFLOW_TIMER_KIND}`.execute(db);
    });
    // and the run is made to look unfinished, as it would be had the commit not happened for the run row alone
    await t.db.withTenant(w.tenantId, async ({ db }) => {
      await sql`update platform.workflow_run set state = 'waiting', reason = null`.execute(db);
    });
    await drain(poolB);
    await drain(poolA);
    expect(await attemptsOf(w)).toHaveLength(1);
    expect(await sendItems(w)).toHaveLength(1);
    expect(await actionLog(w)).toBe(1);
    expect(w.sim.controls.messages).toHaveLength(1);
    expect((await lines(w)).map((l) => l.outcome_code)).toContain('already_done');
  });

  it('the same execution key asked for twice is one attempt (the key is unique per tenant)', async () => {
    const w = await world('same-key');
    const key = `${uuidv7()}|send|2026-06-02T08:00:00.000Z`;
    const ask = () =>
      t.db.withTenant(w.tenantId, (tx) =>
        send.requestSend(tx, {
          category: 'transactional',
          locationId: w.location,
          senderKey: '971500009999',
          to: { kind: 'phone', digits: '971500009999' },
          content: {
            kind: 'template',
            templateName: 'appointment_reminder',
            language: 'en',
            bodyValues: { time: '10:30' },
          },
          idempotencyKey: key,
        }),
      );
    const first = await ask();
    const second = await ask();
    expect(first.ok && second.ok && first.attemptId === second.attemptId).toBe(true);
    expect(second.ok && second.duplicate).toBe(true);
    expect(await attemptsOf(w)).toHaveLength(1);
  });
});

describe('M6-06: a step has its own drop_after, and a late step is dropped, never sent late (A4 (d))', () => {
  it('a step whose own window has passed is dropped and recorded; the run ends dropped and nothing is queued', async () => {
    const w = await world('own-window');
    // 30 minutes after it becomes due; the worker was down and wakes 31 minutes late, still two hours before the visit
    const { due } = await startedRun(w, reminder({ dropAfterMs: 30 * MIN }));
    clock.set(new Date(due.getTime() + 31 * MIN));
    await drain(poolB);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['dropped:expired']);
    expect((await lines(w)).map((l) => `${l.step_id}:${l.outcome_code}`)).toContain('send:expired');
    expect(await attemptsOf(w)).toHaveLength(0);
    expect(await sendItems(w)).toHaveLength(0);
    expect(w.sim.controls.messages).toHaveLength(0);
  });

  it('the same lateness inside the window still goes, and the queue item carries the SHORTER deadline', async () => {
    const w = await world('inside-window');
    const { due } = await startedRun(w, reminder({ dropAfterMs: 30 * MIN }));
    clock.set(new Date(due.getTime() + 10 * MIN));
    await drain(poolB);
    const items = await sendItems(w);
    expect(items).toHaveLength(1);
    expect(new Date(items[0]?.drop_after as Date).getTime()).toBe(due.getTime() + 30 * MIN); // not the visit
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1);
  });

  it('without its own window the run deadline (the visit) applies: the same 31 minutes late still goes', async () => {
    const w = await world('no-own-window');
    const { due } = await startedRun(w, reminder());
    clock.set(new Date(due.getTime() + 31 * MIN));
    await drain(poolB);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1);
  });

  it('a send that waited in pool a past its deadline is dropped by the queue, never sent late', async () => {
    const w = await world('queue-drop');
    const { due } = await startedRun(w, reminder({ dropAfterMs: 30 * MIN }));
    clock.set(due);
    await drain(poolB); // handed off, due 30 minutes
    clock.set(new Date(due.getTime() + 45 * MIN)); // pool a was busy elsewhere
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await sendItems(w)).map((i) => i.state)).toEqual(['dropped']);
  });

  it('a step window that is not a whole number of milliseconds between a minute and a year is refused at publish', async () => {
    const w = await world('bad-window');
    for (const bad of [0, 59_999, -1, 1.5, 366 * DAY, '30', null])
      await expect(
        publish(w, `bad-${++seq}`, reminder({ dropAfterMs: bad })),
        String(bad),
      ).rejects.toMatchObject({
        code: 'bad_request',
      });
    await expect(publish(w, `ok-${++seq}`, reminder({ dropAfterMs: 60_000 }))).resolves.toMatchObject({
      id: expect.any(String),
    });
  });
});

describe('M6-06: isolation', () => {
  it("another tenant's workflow never queues work or an attempt in this tenant", async () => {
    const a = await world('iso-a');
    const b = await world('iso-b');
    const { due } = await startedRun(a, reminder());
    clock.set(due);
    await drain(poolB);
    await drain(poolA);
    expect(a.sim.controls.messages).toHaveLength(1);
    expect(await attemptsOf(b)).toHaveLength(0);
    expect(await sendItems(b)).toHaveLength(0);
    expect(b.sim.controls.messages).toHaveLength(0);
  });
});

describe('M6-06 audit: a handed-off send is judged again just before the call (it may run long after the timer)', () => {
  it('the visit is cancelled after the hand-off: pool a drops the send; nothing is sent, no staff Task, no alert', async () => {
    const w = await world('cancel-after');
    const { booking, due } = await startedRun(w, reminder());
    clock.set(due);
    await drain(poolB); // handed off; pool a is held (maintenance, retry delay)
    expect(await sendItems(w)).toHaveLength(1);
    await inTenant(w, (tx) =>
      cancelBooking(
        tx,
        { clock, events: { bus, origin: 'user', correlationId: uuidv7() } },
        { bookingId: booking, reason: 'asked' },
      ),
    );
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await attemptsOf(w)).map((a) => a.status)).toEqual(['failed']);
    expect((await sendItems(w)).map((i) => i.state)).toEqual(['dropped']);
    expect(staffTasks).toHaveLength(0); // nothing failed: the world changed
    expect(alerts).toHaveLength(0);
  });

  it('the visit is moved after the hand-off: the message about the old time is NOT sent, and staff get ONE Task and one alert (the patient must still be told the new time)', async () => {
    const w = await world('moved-after');
    const { booking, startsAt, due } = await startedRun(w, reminder());
    clock.set(due);
    await drain(poolB);
    await inTenant(w, (tx) =>
      rescheduleBooking(
        tx,
        { clock, events: { bus, origin: 'user', correlationId: uuidv7() } },
        { bookingId: booking, startsAt: new Date(startsAt.getTime() + 3 * HOUR) },
      ),
    );
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await attemptsOf(w)).map((a) => a.status)).toEqual(['failed']);
    expect(staffTasks).toHaveLength(1);
    expect(staffTasks[0]).toMatchObject({ reason: 'visit_moved' });
    expect(alerts).toHaveLength(1);
  });

  it('nothing changed while it waited: it is sent (the check is not a blanket drop)', async () => {
    const w = await world('unchanged');
    const { due } = await startedRun(w, reminder());
    clock.set(due);
    await drain(poolB);
    clock.advance(10 * MIN);
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(1);
  });
});

describe('M6-06 audit: a sync grace hold does not eat the step window', () => {
  it('a step window shorter than the 10-minute cancellation grace still acts when the grace ends', async () => {
    const w = await world('grace');
    await publish(
      w,
      `wf-${++seq}`,
      { steps: [{ id: 'send', type: 'action', action: 'send_message', dropAfterMs: 5 * MIN }] },
      'booking.cancelled',
    );
    const booking = await book(w, visitTime());
    await drain(poolB);
    await inTenant(w, (tx) =>
      cancelBooking(
        tx,
        { clock, events: { bus, origin: 'sync', correlationId: uuidv7() } },
        { bookingId: booking, reason: 'asked' },
      ),
    );
    await drain(poolB); // the run starts and waits out the grace
    clock.advance(10 * MIN + 1000);
    await drain(poolB);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['completed:null']);
    expect((await lines(w)).map((l) => l.outcome_code)).toContain('handed_off');
    expect((await lines(w)).map((l) => l.outcome_code)).not.toContain('expired');
  });
});

describe('M6-06 audit: the pool-a rule is enforced, not only declared', () => {
  const real = () =>
    automation.actions()[0] as NonNullable<ReturnType<AutomationRegistry['actions']>[number]>;
  it('two actions of one kind must declare the same pool (implementations are keyed by kind)', () => {
    const r = new AutomationRegistry();
    r.registerAction(real());
    expect(() => r.registerAction({ ...real(), name: 'other', pool: 'b', workKind: undefined })).toThrow(
      /same kind/,
    );
  });
  it('the startup check throws for a miswired action and passes for the real catalogue', () => {
    expect(() => assertActionPools(automation, registry)).not.toThrow();
    const broken = new AutomationRegistry();
    broken.registerAction({ ...real(), workKind: 'messaging.nothing' });
    expect(() => assertActionPools(broken, registry)).toThrow(/miswired/);
  });
  it('a pool-a step with no implementation fails loudly and never runs inline; one that returns nothing is an error, not "done"', async () => {
    for (const [action, label] of [
      ['notify_staff', 'no implementation'],
      ['tag_or_list', 'forgets to hand off'],
    ] as const) {
      const w = await world(`loud-${label.split(' ')[0]}`);
      await publish(w, `wf-${++seq}`, { steps: [{ id: 'act', type: 'action', action }] });
      await book(w, visitTime());
      await poolB().runOnce(); // the event consumer starts the run and queues its timer
      await poolB().runOnce(); // the timer reaches the step and refuses it
      expect(await actionLog(w), label).toBe(0);
      expect(
        (await runs(w)).map((r) => r.state),
        label,
      ).toEqual(['waiting']); // never completed
      expect(
        (await lines(w)).map((l) => l.outcome_code),
        label,
      ).not.toContain('done');
      expect(await sendItems(w), label).toHaveLength(0);
    }
  });
});

describe("M6-06 audit: what pool a is given is never longer than the action's own expiry", () => {
  it('a step with no wait before it on a 30-day trigger hands off a day (the action expiry), not 30 days', async () => {
    const w = await world('expiry-cap');
    await publish(w, `wf-${++seq}`, { steps: [{ id: 'send', type: 'action', action: 'send_message' }] });
    await book(w, visitTime());
    const before = clock.now();
    await drain(poolB);
    const items = await sendItems(w);
    expect(items).toHaveLength(1);
    expect(new Date(items[0]?.drop_after as Date).getTime()).toBe(before.getTime() + DAY);
  });
});

describe('M6-06 audit: isolation of the execution key', () => {
  it('two tenants asking with the very same execution key each get their own attempt', async () => {
    const a = await world('key-a');
    const b = await world('key-b');
    const key = `${uuidv7()}|send|2026-06-02T08:00:00.000Z`;
    const ask = (w: World) =>
      t.db.withTenant(w.tenantId, (tx) =>
        send.requestSend(tx, {
          category: 'transactional',
          locationId: w.location,
          senderKey: '971500008888',
          to: { kind: 'phone', digits: '971500008888' },
          content: {
            kind: 'template',
            templateName: 'appointment_reminder',
            language: 'en',
            bodyValues: { time: '10:30' },
          },
          idempotencyKey: key,
        }),
      );
    const ra = await ask(a);
    const rb = await ask(b);
    expect(ra.ok && rb.ok).toBe(true);
    expect(ra.ok && rb.ok && ra.attemptId !== rb.attemptId).toBe(true);
    expect(await attemptsOf(a)).toHaveLength(1);
    expect(await attemptsOf(b)).toHaveLength(1);
  });
});

describe('M6-06 independent review: the real crash, the deadline, the pause', () => {
  const workflowIdOf = (w: World) =>
    t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (await sql<{ id: string }>`select id from platform.workflow limit 1`.execute(tx.db)).rows[0]
          ?.id as string,
    );

  // The after-crash state is WRITTEN here (attempt `pending`, item `ready`) rather than produced by a real lease
  // expiry, and no provider call is really made - so this test proves "never called twice", not "the patient got
  // exactly one". Reclaiming an expired lease is proven separately, in `test/proofs/a3-work-queue.test.ts`; the two
  // together cover the path. Named this way after the independent review of 2026-12-05 (low L1), which rightly
  // said the old title claimed more than the test does.
  it('an attempt left `pending` by a dead worker is claimed again and the vendor is NOT called a second time', async () => {
    const w = await world('real-crash');
    const { due } = await startedRun(w, reminder());
    clock.set(due);
    await drain(poolB); // handed off: the attempt is queued
    // what a dead worker leaves behind: step 1 committed (`pending`, attempt 1) and the item claimed but never finished
    const root = await t.raw('postgres');
    await root.query(
      "update inbound.message_attempt set status = 'pending', attempt_no = 1 where tenant_id = $1",
      [w.tenantId],
    );
    await root.query(
      "update platform.work_item set state = 'ready', claimed_by = null, lease_until = null where kind = $1 and tenant_id = $2",
      [SEND_KIND, w.tenantId],
    );
    await drain(poolA);
    expect(w.sim.controls.messages).toHaveLength(0); // no second call: nothing was sent from here
    expect((await attemptsOf(w)).map((a) => a.status)).toEqual(['outcome_unknown']);
    expect(alerts).toHaveLength(1);
    // and it stays that way however often the queue runs it again
    for (let i = 0; i < 2; i++) {
      clock.advance(5 * MIN);
      await root.query(
        "update platform.work_item set state = 'ready', not_before = $1, claimed_by = null, lease_until = null where kind = $2 and tenant_id = $3",
        [clock.now(), SEND_KIND, w.tenantId],
      );
      await drain(poolA);
    }
    expect(w.sim.controls.messages).toHaveLength(0);
    expect((await attemptsOf(w)).map((a) => a.status)).toEqual(['outcome_unknown']);
  });

  it('a step window longer than the run deadline does NOT extend it: the reminder is dropped once the visit has started', async () => {
    const w = await world('only-shorten');
    const { startsAt } = await startedRun(w, reminder({ dropAfterMs: 10 * DAY }));
    clock.set(new Date(startsAt.getTime() + MIN)); // the worker woke after the visit began
    await drain(poolB);
    expect((await runs(w)).map((r) => `${r.state}:${r.reason}`)).toEqual(['dropped:expired']);
    expect(await sendItems(w)).toHaveLength(0);
  });

  it('a PAUSED workflow holds a send it already handed off; resumed, it goes; ARCHIVED, it is dropped', async () => {
    const paused = await world('pause-held');
    const a = await startedRun(paused, reminder());
    clock.set(a.due);
    await drain(poolB);
    const pausedId = await workflowIdOf(paused);
    await inTenant(paused, (tx, access) =>
      pauseWorkflow(tx, { access, actor: paused.admin, correlationId: uuidv7() }, pausedId),
    );
    await drain(poolA);
    expect(paused.sim.controls.messages).toHaveLength(0); // held, not sent
    expect((await sendItems(paused)).map((i) => i.state)).toEqual(['ready']); // and not lost
    await inTenant(paused, (tx, access) =>
      resumeWorkflow(
        tx,
        { access, actor: paused.admin, correlationId: uuidv7(), automation, clock, registry },
        pausedId,
      ),
    );
    clock.advance(16 * MIN);
    await drain(poolA);
    expect(paused.sim.controls.messages).toHaveLength(1);

    const archived = await world('archived-dropped');
    const b = await startedRun(archived, reminder());
    clock.set(b.due);
    await drain(poolB);
    const archivedId = await workflowIdOf(archived);
    await inTenant(archived, (tx, access) =>
      archiveWorkflow(tx, { access, actor: archived.admin, correlationId: uuidv7(), clock }, archivedId),
    );
    await drain(poolA);
    expect(archived.sim.controls.messages).toHaveLength(0);
    expect((await attemptsOf(archived)).map((x) => x.status)).toEqual(['failed']);
  });

  it('a send key that looks like a workflow step but whose run is gone is NOT sent (fail closed)', async () => {
    const w = await world('orphan-key');
    const key = `${uuidv7()}|send|2026-06-02T08:00:00.000Z|${uuidv7()}`;
    expect(await t.db.withTenant(w.tenantId, (tx) => engine.stepStillValid(tx, key))).toBe(false);
    // while a key that is not a workflow step's (any other caller's idempotency key) is none of the engine's business
    expect(await t.db.withTenant(w.tenantId, (tx) => engine.stepStillValid(tx, 'invoice-4711'))).toBe(true);
  });
});
