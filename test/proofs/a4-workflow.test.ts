// Proof A4 (claude/14 §2(a)): workflow on a controllable clock (PADR-051 + 05e §12.1, 009, 046, 027, 016).
// Criteria, each with its test below:
//   1. a reschedule moves the anchored reminder: one reminder, for the new slot only
//   2. cancel-and-recreate (grace hold, rebook link, reason `rebooked`) starts nothing
//   3. restore-, migration-, import-origin writes and replayed requests start nothing
//   4. workflows that feed each other stop at the origin rule
//   5. opted-in chains stop at depth 3
//   6. the circuit breaker pauses a runaway workflow
//   7. a retried step sends once
//   8. registry declarations are checked
// Plus isolation: another tenant's workflows and runs answer like unknown ones, and its events start nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact, updateContact } from '../../src/modules/contact/index.ts';
import {
  registerSchedulingPermissions,
  registerSchedulingRoutes,
} from '../../src/modules/scheduling/index.ts';
import {
  type ActionExecutor,
  createWorkflowEngine,
  hasChainCycle,
  MAX_CHAIN_DEPTH,
  publishWorkflow,
  WORKFLOW_EVENT_KIND,
  WORKFLOW_TIMER_KIND,
  type WorkflowDefinition,
} from '../../src/platform/automation/engine.ts';
import {
  archiveWorkflow,
  createDraft,
  editDraft,
  pauseWorkflow,
  publishDraft,
  resumeWorkflow,
} from '../../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../../src/platform/automation/registry.ts';
import {
  createExternalBooking,
  type ExternalBookingState,
  updateExternalBooking,
} from '../../src/platform/booking/external.ts';
import {
  type BookingEvents,
  cancelBooking,
  createBooking,
  linkAttendeeRebooking,
  linkRebooking,
  recordAttendance,
  rescheduleBooking,
  setAttendeeCancelReason,
} from '../../src/platform/booking/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../../src/platform/db/index.ts';
import { EventBus } from '../../src/platform/events/index.ts';
import { feedSequencerKind } from '../../src/platform/feed/index.ts';
import {
  catalogueFor,
  catalogueId,
  createFieldDefinition,
  type FieldDefinition,
} from '../../src/platform/fields/index.ts';
import { IDEMPOTENCY_EXPIRE_KIND, idempotencyExpireKind } from '../../src/platform/http/idempotency.ts';
import type { ProblemError } from '../../src/platform/http/problems.ts';
import { addStaffMember } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import { createAccess, Grants, platformPermissions } from '../../src/platform/policy/index.ts';
import { enqueue, WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import {
  type ApiHarness,
  csrfOf,
  grantPermissions,
  makeSession,
  startApi,
  withSession,
} from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testEvents } from '../support/events.ts';
import { testKeys } from '../support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BREAKER_CAP = 5;
const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = platformPermissions();
const schedulingPermissions = registerSchedulingPermissions(platformPermissions());
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);

const CHAIN_EVENTS = ['chain.e1', 'chain.e2', 'chain.e3', 'chain.e4'];
const TRIGGER_EVENTS = [
  'booking.created',
  'booking.cancelled',
  'booking.rescheduled',
  'booking.field_changed',
  ...CHAIN_EVENTS,
  // A4 (e): the event the `loop_notifier` action below really declares it publishes
  'chain.loop',
];
const automation = new AutomationRegistry();
for (const eventType of TRIGGER_EVENTS)
  automation.registerTrigger({
    name: eventType,
    module: 'scheduling',
    eventType,
    // M9-06: `booking.created` carries the production guards (src/app/workflow-triggers.ts), so the M9-03 fast path
    // (it judges only `booking_active` and `not_rebooked`) is really exercised here; every other trigger keeps the
    // declaration-only `record_state`.
    guards: eventType === 'booking.created' ? ['booking_active', 'not_rebooked'] : ['record_state'],
    expiry: { dropAfterMs: 30 * DAY },
    idempotencyKey: 'run_step_anchor',
    // `booking.rescheduled` is a transition ("time changed"): a late one starts nothing. Every other trigger here
    // creates or reports something to look after, so a late one still starts (M6-05).
    entityType: 'booking',
    onLateEvent: eventType === 'booking.rescheduled' ? 'skip' : 'start',
    // a cancellation notice is about a seat that IS cancelled; the seat check in `stepStillValid` needs to know that
    ...(eventType === 'booking.cancelled' ? { seatStates: ['cancelled'] } : {}),
  });
// M9-06: the attendance moves the M9-01 attended-time anchor and the M9-04 seat link are about, declared as production
// declares them (src/app/workflow-triggers.ts): about the visit, `not_rebooked` only, the seat state the move left.
for (const [eventType, seat] of [
  ['attendance.attended', 'attended'],
  ['attendance.seat_cancelled', 'cancelled'],
] as const)
  automation.registerTrigger({
    name: eventType,
    module: 'scheduling',
    eventType,
    entityType: 'booking',
    guards: ['not_rebooked'],
    seatStates: [seat],
    expiry: { dropAfterMs: 30 * DAY },
    idempotencyKey: 'run_step_anchor',
    onLateEvent: 'skip',
  });
// M9-06: the Contact field-changed event (M9-01 date-field anchor, M9-02 trigger filter). Production guards it with the
// contacts module's `contact_not_merging`, a module guard this harness does not register (an unknown guard fails
// closed), so it keeps the fixture's declaration-only `record_state`; everything else is as production declares it.
automation.registerTrigger({
  name: 'contact.field_changed',
  module: 'contacts',
  eventType: 'contact.field_changed',
  entityType: 'contact',
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'skip',
});

for (const [name, kind] of [
  ['send_reminder', 'send_message'],
  ['change_booking_field', 'change_field'],
] as const)
  automation.registerAction({
    name,
    module: 'scheduling',
    kind,
    guards: ['record_state'],
    expiry: { dropAfterMs: DAY },
    idempotencyKey: 'run_step_anchor',
    writesVia: 'scheduling',
    pool: 'b',
    permissions: [],
    noPermissionReason: 'a test action with no real permission behind it',
    // This fixture publishes whatever the step's own `emit` param says, which is a test-only arrangement: the
    // chain tests below name those events in the definition's `emits`. A real action's events are fixed by the
    // action, which is what `emits` declares (A4 (e)).
    emits: [],
    noEmitReason: "a test fixture; its event comes from the step's own emit param, named in the definition",
  });

// A4 (e): an action that really does declare its events. The cycle check must see THESE, not only what a
// definition declares, or a loop between two workflows hides behind an empty `emits` list.
automation.registerAction({
  name: 'loop_notifier',
  module: 'scheduling',
  kind: 'notify_staff',
  guards: ['record_state'],
  expiry: { dropAfterMs: DAY },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'scheduling',
  pool: 'b',
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  emits: ['chain.loop'],
});

// A4 (e), second half: a loop needs TWO workflows, so the fixture needs a second action that declares a different
// event. `loop_tagger` (kind `tag_or_list`) declares `chain.e1`, which `loop_notifier`'s workflow is triggered by.
automation.registerAction({
  name: 'loop_tagger',
  module: 'scheduling',
  kind: 'tag_or_list',
  guards: ['record_state'],
  expiry: { dropAfterMs: DAY },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'scheduling',
  pool: 'b',
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  emits: ['chain.e1'],
});

// The receiver of "send" behaves like a vendor with an idempotency key: the same key is delivered once.
const delivered = new Map<string, number>(); // key -> times it reached the vendor
const attempts: string[] = [];
const crashOnce = new Set<string>(); // step ids that crash once after reaching the vendor
const keyEntity = new Map<string, string>();
const executor: ActionExecutor = async (tx, req) => {
  attempts.push(req.key);
  if (req.action === 'send_message') {
    delivered.set(req.key, 1); // the vendor dedupes on the key: one delivery per key
    keyEntity.set(req.key, req.run.entityId);
    const stepId = req.key.split('|')[1] as string;
    if (crashOnce.delete(stepId)) throw new Error('crash after the vendor accepted the message');
    return;
  }
  if (req.action === 'change_field') {
    await req.emit(tx, {
      type: req.params.emit as string,
      entityType: 'booking',
      entityId: req.run.entityId,
      entityVersion: 1,
    });
    keyEntity.set(req.key, req.run.entityId);
    delivered.set(req.key, 1);
    return;
  }
  throw new Error(`no test double for ${req.action}`);
};

let t: TestDb;
let api: ApiHarness;
let engine: ReturnType<typeof createWorkflowEngine>;
let seq = 0;
const logLines: string[] = [];
const engineLog = createLogger({
  clock,
  destination: {
    write: (l: string) => {
      logLines.push(l);
      return true;
    },
  } as never,
}).with({ tenantId: 'platform', correlationId: 'a4-engine' });

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  engine = createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor,
    // softFraction 1 keeps this file's hard-cap assertions exactly as they were: the soft warning can never fire
    // before the trip. The soft limit itself is proven in `test/workflow-loop-protection.test.ts` (M6-07).
    breaker: { fixedCapPerHour: BREAKER_CAP, baselineMultiplier: 10, softFraction: 1 },
    log: engineLog,
  });
  registry.register(idempotencyExpireKind(clock, () => registry));
  // M9-06: the booking routes and the Contact commands write the change feed, which enqueues its sequencer
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions: schedulingPermissions,
    configure: (server) => {
      // M9-06: the real attendee route (PATCH /v1/bookings/:id/attendees/:attendeeId), publishing on this file's bus
      registerSchedulingRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions: schedulingPermissions,
        bus,
      });
      server.app.post<{ Body: { bookingId: string } }>(
        '/v1/test-cancel',
        {
          schema: {
            body: { type: 'object', required: ['bookingId'], properties: { bookingId: { type: 'string' } } },
          },
        },
        async (req, reply) => {
          const out = await server.pipeline.runWrite(req, async ({ tx }) => {
            await cancelBooking(
              tx,
              { clock, events: { bus, origin: 'user', correlationId: uuidv7() } },
              { bookingId: req.body.bookingId, reason: 'patient asked' },
            );
            return { status: 200, body: { ok: true } };
          });
          return reply.code(out.status).send(out.body);
        },
      );
    },
  });
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---- helpers ----------------------------------------------------------------------------------------------------------

interface Fx {
  tenant: Tenant;
  location: string;
  service: string;
  admin: Actor;
  resources: string[];
}
let resourceSeq = 0;

async function fixture(name: string, o: { permissions?: string[]; bare?: boolean } = {}): Promise<Fx> {
  const tenant = await makeTenant(t.db, `A4 ${name}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `a4-${++seq}.example@example.invalid`,
  });
  const admin: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(
    t.db,
    tenant.tenantId,
    admin,
    o.bare ? [] : ['workflows.publish', ...(o.permissions ?? [])],
  );
  const { location, service } = await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const l = await db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const s = await db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { location: l.id, service: s.id };
  });
  return { tenant, location, service, admin, resources: [] };
}

async function resource(fx: Fx): Promise<string> {
  const id = await t.db.withTenant(fx.tenant.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ location_id: fx.location, name: `Chair ${++resourceSeq}` })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
  fx.resources.push(id);
  return id;
}

const inTenant = <T>(fx: Fx, fn: (tx: TenantTx, access: ReturnType<typeof createAccess>) => Promise<T>) =>
  t.db.withTenant(fx.tenant.tenantId, (tx) =>
    fn(tx, createAccess({ tx, catalogue, actor: fx.admin, clock })),
  );

const events = (origin: BookingEvents['origin'] = 'user'): BookingEvents => ({
  bus,
  origin,
  correlationId: uuidv7(),
});
// fixed dates (the clock moves during a test, so "days from now" would move too)
const BASE = clock.now().getTime();
const at = (days: number, hour = 10) => {
  const d = new Date(BASE + days * DAY);
  d.setUTCHours(hour, 0, 0, 0);
  return d;
};

async function book(fx: Fx, startsAt: Date, origin: BookingEvents['origin'] = 'user'): Promise<string> {
  const res = await resource(fx);
  return inTenant(
    fx,
    async (tx, access) =>
      (
        await createBooking(
          tx,
          { clock, access, events: events(origin) },
          { locationId: fx.location, serviceId: fx.service, startsAt, resourceIds: [res] },
        )
      ).id,
  );
}

const publish = (
  fx: Fx,
  name: string,
  triggerEvent: string,
  definition: WorkflowDefinition,
  allowChained = false,
) =>
  inTenant(fx, (tx, access) =>
    publishWorkflow(
      tx,
      { clock, access, automation, actor: fx.admin, correlationId: uuidv7() },
      { name, triggerEvent, definition, allowChained },
    ),
  );

const pool = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'a4', concurrency: 4 });
/** Run everything that is due now, until nothing is left. */
async function drain(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const got = await pool().runOnce();
    if (got.length === 0) return;
  }
  throw new Error('queue did not drain');
}
async function advanceTo(when: Date): Promise<void> {
  clock.set(when);
  await drain();
}

const runsOf = (fx: Fx) =>
  t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
    db
      .selectFrom('platform.workflow_run as r')
      .innerJoin('platform.workflow as w', 'w.id', 'r.workflow_id')
      .select(['w.name as workflow', 'r.state', 'r.reason', 'r.chain_depth', 'r.entity_id', 'r.origin'])
      .orderBy('r.created_at')
      .orderBy('r.id')
      .execute(),
  );
const auditsOf = (fx: Fx, action: string) =>
  t.db.withTenant(
    fx.tenant.tenantId,
    async (tx) =>
      (
        await sql<{ actor_id: string; actor_type: string; entity_id: string; data: Record<string, unknown> }>`
        select actor_id, actor_type, entity_id, data from platform.audit_log where action = ${action}`.execute(
          tx.db,
        )
      ).rows,
  );
const logCount = (fx: Fx) =>
  t.db.withTenant(fx.tenant.tenantId, async ({ db }) =>
    Number(
      (
        await db
          .selectFrom('platform.workflow_action_log')
          .select(sql<string>`count(*)`.as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    ),
  );
const deliveredFor = (entityId: string) => [...keyEntity].filter(([, e]) => e === entityId).map(([k]) => k);

const reminder: WorkflowDefinition = {
  steps: [
    { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -DAY },
    { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'] },
  ],
};
const sendNow: WorkflowDefinition = {
  steps: [{ id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'] }],
};

// ---- 8. registry declarations ---------------------------------------------------------------------------------------

describe('A4.8 — registry declarations are checked', () => {
  it('registers both work kinds in pool (b) with every PADR-049 field and a lease above the timeout', () => {
    for (const name of [WORKFLOW_EVENT_KIND, WORKFLOW_TIMER_KIND]) {
      const k = registry.get(name);
      expect(k.pool, name).toBe('b');
      expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
      expect(k.expiry.kind === 'never' ? k.expiry.reason.length : 99).toBeGreaterThan(9);
      expect(k.deadLetterOwner).toBe('clinic_needs_attention');
    }
    expect(registry.get(IDEMPOTENCY_EXPIRE_KIND)).toBeDefined();
  });

  it('refuses a trigger without guard, expiry or idempotency key, and a trigger from a restore event', () => {
    const base = {
      name: 'x.y',
      module: 'm',
      eventType: 'x.y',
      guards: ['g'],
      expiry: { dropAfterMs: 1 },
      idempotencyKey: 'run_step_anchor' as const,
      entityType: 'booking',
      onLateEvent: 'start' as const,
    };
    for (const bad of [
      { ...base, entityType: undefined as never },
      { ...base, onLateEvent: undefined as never },
      { ...base, guards: [] },
      { ...base, expiry: { dropAfterMs: 0 } },
      { ...base, idempotencyKey: undefined as never },
      { ...base, eventType: 'restore.completed' },
    ])
      expect(() => new AutomationRegistry().registerTrigger(bad)).toThrow();
  });

  it('refuses to publish a workflow with an unknown trigger or an action outside the catalogue', async () => {
    const fx = await fixture('registry');
    const code = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as ProblemError).code;
    expect(await code(publish(fx, 'no-trigger', 'nothing.happens', sendNow))).toBe('bad_request');
    expect(
      await code(
        publish(fx, 'http', 'booking.created', {
          steps: [{ id: 's', type: 'action', action: 'http' as never }],
        }),
      ),
    ).toBe('bad_request');
    expect(
      await code(
        publish(fx, 'export', 'booking.created', {
          steps: [{ id: 's', type: 'action', action: 'export' as never }],
        }),
      ),
    ).toBe('bad_request');
  });
});

// ---- 1. reschedule moves the reminder ---------------------------------------------------------------------------------

describe('A4.1 — a reschedule moves the anchored reminder', () => {
  it('sends one reminder, for the new slot only (moved later)', async () => {
    const fx = await fixture('reschedule-later');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(10));
    await drain(); // the run starts and goes to sleep until 24 h before the visit
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: at(12) }),
    );
    await drain();
    await advanceTo(new Date(at(10).getTime() - DAY + MIN)); // the OLD reminder time passes
    expect(deliveredFor(b)).toHaveLength(0);
    await advanceTo(new Date(at(12).getTime() - DAY + MIN)); // the new one
    const sent = deliveredFor(b);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(at(12).toISOString()); // the key carries the new anchor value
    expect((await runsOf(fx)).map((r) => r.state)).toEqual(['completed']);
  });

  it('records the record version the trigger event reported on the run', async () => {
    const fx = await fixture('trigger-version');
    await publish(fx, 'cancel-notice', 'booking.cancelled', {
      steps: [{ id: 'send', type: 'action', action: 'send_message' }],
    });
    const b = await book(fx, at(146));
    await inTenant(fx, (tx) =>
      cancelBooking(tx, { clock, events: events() }, { bookingId: b, reason: 'asked' }),
    );
    await drain();
    const run = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow_run').select('trigger_entity_version').executeTakeFirstOrThrow(),
    );
    expect(Number(run.trigger_entity_version)).toBe(2); // created = 1, cancelled = 2
  });

  it('sends one reminder, for the new slot only (moved earlier)', async () => {
    const fx = await fixture('reschedule-earlier');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(20));
    await drain();
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: at(15) }),
    );
    await drain();
    await advanceTo(new Date(at(15).getTime() - DAY + MIN));
    expect(deliveredFor(b)).toHaveLength(1);
    await advanceTo(new Date(at(20).getTime() - DAY + MIN)); // the old time passes: nothing more
    expect(deliveredFor(b)).toHaveLength(1);
    expect(await logCount(fx)).toBe(1);
  });

  it('puts the run back to sleep when the anchor moved without an event (guard at wake-up)', async () => {
    const fx = await fixture('guard-wakeup');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(25));
    await drain();
    // a change nobody announced: the timer still re-reads the record when it wakes
    await t.db.withTenant(fx.tenant.tenantId, async (tx) => {
      await sql`update platform.booking set starts_at = ${at(27)}, ends_at = ${new Date(at(27).getTime() + 30 * MIN)}
                where id = ${b}`.execute(tx.db);
    });
    await advanceTo(new Date(at(25).getTime() - DAY + MIN));
    expect(deliveredFor(b)).toHaveLength(0);
    expect((await runsOf(fx)).map((r) => r.state)).toEqual(['waiting']);
    await advanceTo(new Date(at(27).getTime() - DAY + MIN));
    expect(deliveredFor(b)).toHaveLength(1);
  });

  it('drops a reminder whose appointment has already started and records it, never sending late', async () => {
    const fx = await fixture('expired');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(30));
    await drain();
    clock.set(new Date(at(30).getTime() + HOUR)); // the process was down; the visit has begun
    await drain();
    expect(deliveredFor(b)).toHaveLength(0);
    expect(await runsOf(fx)).toMatchObject([{ state: 'dropped', reason: 'expired' }]);
  });

  it('does not send for a booking that was cancelled while the run slept', async () => {
    const fx = await fixture('cancelled-meanwhile');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(35));
    await drain();
    await inTenant(fx, (tx) =>
      cancelBooking(tx, { clock, events: events() }, { bookingId: b, reason: 'asked' }),
    );
    await drain();
    await advanceTo(new Date(at(35).getTime() - DAY + MIN));
    expect(deliveredFor(b)).toHaveLength(0);
    expect(await runsOf(fx)).toMatchObject([{ state: 'exited', reason: 'guard_failed' }]);
  });
});

// ---- 2. cancel and recreate ------------------------------------------------------------------------------------------

describe('A4.2 — cancel-and-recreate starts nothing (grace hold, rebook link, reason rebooked)', () => {
  const GRACE = 15 * MIN;
  const cancelNotice: WorkflowDefinition = {
    syncGraceMs: GRACE,
    // no step guard: the grace hold's own re-check is what stops the run
    steps: [{ id: 'notify', type: 'action', action: 'send_message' }],
  };

  it('an external move arrives as cancel + new booking: the held run exits as rebooked and nothing is sent', async () => {
    const fx = await fixture('rebooked');
    await publish(fx, 'cancel-notice', 'booking.cancelled', cancelNotice);
    const old = await book(fx, at(40), 'sync');
    await inTenant(fx, (tx) =>
      cancelBooking(
        tx,
        { clock, events: events('sync') },
        { bookingId: old, reason: 'removed in external system' },
      ),
    );
    await drain();
    expect(await runsOf(fx)).toMatchObject([{ state: 'waiting', origin: 'sync' }]); // held, nothing sent yet
    const moved = await book(fx, at(41), 'sync');
    await inTenant(fx, (tx) =>
      linkRebooking(tx, { events: testEvents(), clock }, { cancelledBookingId: old, newBookingId: moved }),
    );
    await advanceTo(new Date(clock.now().getTime() + GRACE + MIN));
    expect(deliveredFor(old)).toHaveLength(0);
    expect(await runsOf(fx)).toMatchObject([{ state: 'exited', reason: 'rebooked' }]);
    const reason = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.booking')
        .select('cancel_reason')
        .where('id', '=', old)
        .executeTakeFirstOrThrow(),
    );
    expect(reason.cancel_reason).toBe('rebooked');
  });

  it('a sync cancel nobody rebooked fires after the grace hold, once', async () => {
    const fx = await fixture('really-cancelled');
    await publish(fx, 'cancel-notice', 'booking.cancelled', cancelNotice);
    const b = await book(fx, at(42), 'sync');
    await inTenant(fx, (tx) =>
      cancelBooking(
        tx,
        { clock, events: events('sync') },
        { bookingId: b, reason: 'removed in external system' },
      ),
    );
    await drain(); // the event is seen at once, as in production
    await advanceTo(new Date(clock.now().getTime() + GRACE - MIN));
    expect(deliveredFor(b)).toHaveLength(0);
    await advanceTo(new Date(clock.now().getTime() + 2 * MIN));
    expect(deliveredFor(b)).toHaveLength(1);
  });

  it('a cancel made in the CRM fires at once, with no grace hold', async () => {
    const fx = await fixture('crm-cancel');
    await publish(fx, 'cancel-notice', 'booking.cancelled', cancelNotice);
    const b = await book(fx, at(43));
    await inTenant(fx, (tx) =>
      cancelBooking(tx, { clock, events: events('user') }, { bookingId: b, reason: 'patient asked' }),
    );
    await drain();
    expect(deliveredFor(b)).toHaveLength(1);
  });

  it('PADR-046 Stage 09: EVERY trigger of a sync cancellation waits at least 10 minutes, a workflow cannot shorten it', async () => {
    const cases: [string, WorkflowDefinition][] = [
      ['no-grace', { steps: [{ id: 'notify', type: 'action', action: 'send_message' }] }],
      [
        'short-grace',
        { syncGraceMs: 2 * MIN, steps: [{ id: 'notify', type: 'action', action: 'send_message' }] },
      ],
    ];
    for (const [name, def] of cases) {
      const fx = await fixture(`min-grace-${name}`);
      await publish(fx, 'cancel-notice', 'booking.cancelled', def);
      const b = await book(fx, at(44), 'sync');
      await inTenant(fx, (tx) =>
        cancelBooking(
          tx,
          { clock, events: events('sync') },
          { bookingId: b, reason: 'removed in external system' },
        ),
      );
      await drain();
      await advanceTo(new Date(clock.now().getTime() + 9 * MIN));
      expect(deliveredFor(b), `${name}: nothing before 10 minutes`).toHaveLength(0);
      await advanceTo(new Date(clock.now().getTime() + 2 * MIN));
      expect(deliveredFor(b), `${name}: sent once the hold is over`).toHaveLength(1);
    }
  });

  it('a sync event that is not a cancellation is not held (a new booking from Unite fires at once)', async () => {
    const fx = await fixture('sync-created');
    await publish(fx, 'created-notice', 'booking.created', sendNow);
    const b = await book(fx, at(46), 'sync');
    await drain();
    expect(deliveredFor(b)).toHaveLength(1);
  });
});

describe('A4.2b — a booking that may be gone in Unite holds its message steps (PADR-046 absence handling)', () => {
  /** An open attention item of a kind for the booking (the poll opens these; the engine only reads them). */
  async function openItem(fx: Fx, bookingId: string, kind: string): Promise<string> {
    const root = await t.raw('postgres');
    const tid = fx.tenant.tenantId;
    const conn = (
      await root.query(
        `insert into platform.unite_connection (tenant_id, name, credential_ref)
         values ($1, 'A4 connection ' || uuidv7(), 'sec_unite_connection_00000000000000000000000000000000') returning id`,
        [tid],
      )
    ).rows[0].id as string;
    return (
      await root.query(
        `insert into platform.sync_attention_item (tenant_id, unite_connection_id, location_id, kind, appointment_id, booking_id)
         values ($1, $2, $3, $4, 'A-HELD', $5) returning id`,
        [tid, conn, fx.location, kind, bookingId],
      )
    ).rows[0].id as string;
  }
  const resolve = async (id: string) =>
    (await t.raw('postgres')).query(
      `update platform.sync_attention_item set state = 'resolved', resolution = 'dismissed', resolved_at = now() where id = $1`,
      [id],
    );

  it('a missing appointment: the reminder is NOT sent while the item is open, and is sent once a person has resolved it', async () => {
    const fx = await fixture('held-missing');
    await publish(fx, 'remind-now', 'booking.created', sendNow);
    const b = await book(fx, at(48), 'sync');
    const item = await openItem(fx, b, 'missing');
    await drain();
    expect(deliveredFor(b)).toHaveLength(0);
    expect(await runsOf(fx)).toMatchObject([{ state: 'waiting' }]);
    await advanceTo(new Date(clock.now().getTime() + 12 * MIN)); // it looks again every five minutes: still held
    expect(deliveredFor(b)).toHaveLength(0);
    await resolve(item);
    await advanceTo(new Date(clock.now().getTime() + 6 * MIN));
    expect(deliveredFor(b)).toHaveLength(1);
  });

  it('needs attention and an unknown write outcome hold too; an item of another kind (an unknown status) does not', async () => {
    const fx = await fixture('held-kinds');
    await publish(fx, 'remind-now', 'booking.created', sendNow);
    const held = await book(fx, at(49), 'sync');
    await openItem(fx, held, 'needs_attention');
    const unknownWrite = await book(fx, at(53), 'sync');
    await openItem(fx, unknownWrite, 'operation_unknown');
    const free = await book(fx, at(50), 'sync');
    await openItem(fx, free, 'unknown_status');
    await drain();
    expect(deliveredFor(held)).toHaveLength(0);
    expect(deliveredFor(unknownWrite)).toHaveLength(0);
    expect(deliveredFor(free)).toHaveLength(1);
  });

  it("another booking's item does not hold this booking's reminder", async () => {
    const fx = await fixture('held-other');
    await publish(fx, 'remind-now', 'booking.created', sendNow);
    const a = await book(fx, at(51), 'sync');
    const b = await book(fx, at(52), 'sync');
    await openItem(fx, a, 'missing');
    await drain();
    expect(deliveredFor(a)).toHaveLength(0);
    expect(deliveredFor(b)).toHaveLength(1);
  });
});

// ---- 3. non-event origins, replays, no-ops ---------------------------------------------------------------------------

describe('A4.3 — restore, migration, import writes and replayed requests start nothing', () => {
  it.each(['restore', 'migration', 'import', 'parameter_change'])(
    'a %s-origin write cannot emit a business event, so no run starts',
    async (origin) => {
      const fx = await fixture(`origin-${origin}`);
      await publish(fx, 'send-now', 'booking.created', sendNow);
      const b = await book(fx, at(45));
      await drain();
      const before = (await runsOf(fx)).length;
      await expect(
        inTenant(fx, (tx) =>
          bus.emit(tx, {
            type: 'booking.created',
            origin: origin as never,
            entityType: 'booking',
            entityId: b,
            entityVersion: 9,
            correlationId: uuidv7(),
          }),
        ),
      ).rejects.toThrow(/never emits business events/);
      await drain();
      expect((await runsOf(fx)).length).toBe(before);
    },
  );

  it('a write that changes nothing emits no event and keeps its version', async () => {
    const fx = await fixture('noop');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(46));
    await drain();
    const eventsBefore = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db.selectFrom('platform.business_event').select('id').execute(),
    );
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: at(46) }),
    );
    const after = await t.db.withTenant(fx.tenant.tenantId, async ({ db }) => ({
      events: await db.selectFrom('platform.business_event').select('id').execute(),
      version: (
        await db
          .selectFrom('platform.booking')
          .select('version')
          .where('id', '=', b)
          .executeTakeFirstOrThrow()
      ).version,
    }));
    expect(after.events).toHaveLength(eventsBefore.length);
    expect(after.version).toBe(1);
  });

  it('the same event delivered twice starts one run', async () => {
    const fx = await fixture('twice');
    await publish(fx, 'send-now', 'booking.created', sendNow);
    const b = await book(fx, at(47));
    await drain();
    await t.db.withTenant(fx.tenant.tenantId, async (tx) => {
      const ev = await tx.db
        .selectFrom('platform.business_event')
        .select('id')
        .where('entity_id', '=', b)
        .executeTakeFirstOrThrow();
      await enqueue(tx, registry, clock, {
        kind: WORKFLOW_EVENT_KIND,
        correlationId: uuidv7(),
        refType: 'business_event',
        refId: ev.id,
      });
    });
    await drain();
    expect(await runsOf(fx)).toHaveLength(1);
    expect(deliveredFor(b)).toHaveLength(1);
  });

  it('the database refuses a second run for one (workflow version, trigger event) and a second waiting run per record', async () => {
    const fx = await fixture('unique');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(48));
    await drain();
    const dup = await t.db
      .withTenant(fx.tenant.tenantId, async (tx) => {
        const r = await sql`
          insert into platform.workflow_run
            (workflow_id, workflow_version, entity_type, entity_id, trigger_event_id, trigger_entity_version, origin, chain_depth, correlation_id, created_at, updated_at)
          select workflow_id, workflow_version, entity_type, entity_id, ${uuidv7()}, trigger_entity_version, origin, chain_depth, correlation_id, created_at, updated_at
          from platform.workflow_run where entity_id = ${b}`.execute(tx.db);
        return r.numAffectedRows;
      })
      .catch((e: { code?: string }) => e.code);
    expect(dup).toBe('23505'); // one waiting run per (workflow, record)
  });

  it('a replayed API request (same Idempotency-Key) emits nothing and starts nothing', async () => {
    const fx = await fixture('replay');
    await publish(fx, 'cancel-notice', 'booking.cancelled', {
      steps: [{ id: 'send', type: 'action', action: 'send_message' }],
    });
    const b = await book(fx, at(49));
    await drain();
    const cookie = await makeSession(
      t.db,
      fx.tenant.tenantId,
      fx.tenant.adminMembershipId as string,
      clock.now(),
    );
    const post = () =>
      fetch(`${api.base}/v1/test-cancel`, {
        method: 'POST',
        headers: {
          cookie: `__Host-crm_session=${cookie}`,
          'x-csrf-token': csrfOf(cookie),
          'content-type': 'application/json',
          'idempotency-key': 'a4-replay',
        },
        body: JSON.stringify({ bookingId: b }),
      });
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200); // replayed
    await drain();
    const cancelEvents = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db.selectFrom('platform.business_event').select('id').where('type', '=', 'booking.cancelled').execute(),
    );
    expect(cancelEvents).toHaveLength(1);
    expect(await runsOf(fx)).toHaveLength(1);
    expect(deliveredFor(b)).toHaveLength(1);
  });
});

// ---- 4. mutual feeding ------------------------------------------------------------------------------------------------

describe('A4.4 — workflows that feed each other stop at the origin rule', () => {
  it('A changes a field, which would start B, which would start A: B never starts', async () => {
    const fx = await fixture('mutual');
    await publish(fx, 'A', 'booking.created', {
      emits: ['booking.field_changed'],
      steps: [{ id: 'a', type: 'action', action: 'change_field', params: { emit: 'booking.field_changed' } }],
    });
    await publish(fx, 'B', 'booking.field_changed', {
      emits: ['booking.created'],
      steps: [{ id: 'b', type: 'action', action: 'change_field', params: { emit: 'booking.created' } }],
    });
    await book(fx, at(50));
    await drain();
    expect((await runsOf(fx)).map((r) => r.workflow)).toEqual(['A']);
    const evs = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.business_event')
        .select(['type', 'origin', 'chain_depth'])
        .orderBy('id')
        .execute(),
    );
    expect(evs).toEqual([
      { type: 'booking.created', origin: 'user', chain_depth: 0 },
      { type: 'booking.field_changed', origin: 'automation', chain_depth: 1 },
    ]);
  });
});

// ---- 5. chain depth ---------------------------------------------------------------------------------------------------

describe('A4.5 — opted-in chains stop at depth 3', () => {
  const link = (emit: string | null): WorkflowDefinition => ({
    ...(emit ? { emits: [emit] } : {}),
    steps: emit
      ? [{ id: 's', type: 'action', action: 'change_field', params: { emit } }]
      : [{ id: 's', type: 'action', action: 'send_message' }],
  });

  it('publishing a chained workflow needs workflows.publish_chained', async () => {
    const fx = await fixture('chain-permission');
    const e = await publish(fx, 'C', 'chain.e1', link(null), true).catch((x: unknown) => x);
    expect((e as ProblemError).code).toBe('forbidden');
    await grantPermissions(t.db, fx.tenant.tenantId, fx.admin, ['workflows.publish_chained']);
    expect((await publish(fx, 'C', 'chain.e1', link(null), true)).id).toBeTruthy();
  });

  it('refuses a chain that loops (publish-time cycle check)', async () => {
    expect(
      hasChainCycle([
        { name: 'x', triggerEvent: 'a', emits: ['b'] },
        { name: 'y', triggerEvent: 'b', emits: ['a'] },
      ]),
    ).toBe(true);
    expect(
      hasChainCycle([
        { name: 'x', triggerEvent: 'a', emits: ['b'] },
        { name: 'y', triggerEvent: 'b', emits: [] },
      ]),
    ).toBe(false);
    const fx = await fixture('chain-cycle', { permissions: ['workflows.publish_chained'] });
    await publish(fx, 'P', 'chain.e1', link('chain.e2'), true);
    const e = await publish(fx, 'Q', 'chain.e2', link('chain.e1'), true).catch((x: unknown) => x);
    expect((e as ProblemError).code).toBe('bad_request');
  });

  // A4 missing point (e): the cycle check must derive the events from the REGISTERED actions. Before M6-07 it read
  // the definition's `emits` only, so a workflow that left `emits` empty published fine and then looped at run time.
  it('refuses a loop between registered actions even when the definition declares no emits (A4 (e))', async () => {
    const fx = await fixture('chain-cycle-registered', { permissions: ['workflows.publish_chained'] });
    // `loop_notifier` declares emits: ['chain.loop'], and this workflow is triggered BY chain.loop: it feeds itself.
    const selfFeeding: WorkflowDefinition = {
      steps: [{ id: 's', type: 'action', action: 'notify_staff' }],
    };
    expect(selfFeeding).not.toHaveProperty('emits'); // nothing declared: the registry is the only source
    const e = await publish(fx, 'LOOP', 'chain.loop', selfFeeding, true).catch((x: unknown) => x);
    expect((e as ProblemError).code).toBe('bad_request');
    // the same definition is fine when nothing is triggered by what the action emits
    expect((await publish(fx, 'NOLOOP', 'chain.e1', selfFeeding, true)).id).toBeTruthy();
  });

  // The independent review of 2026-12-03 found the test above proves only a SELF-loop, through one publish path.
  // This is the case A4 (e) is written for: two workflows, neither declaring any event, that loop through their
  // registered actions alone.
  it('refuses a loop between TWO workflows whose actions emit, with no emits declared anywhere (A4 (e))', async () => {
    const fx = await fixture('chain-cycle-two', { permissions: ['workflows.publish_chained'] });
    // W1: started by chain.e1, its action emits chain.loop. W2: started by chain.loop, its action emits chain.e1.
    const tagStep: WorkflowDefinition = { steps: [{ id: 's', type: 'action', action: 'tag_or_list' }] };
    const notifyStep: WorkflowDefinition = { steps: [{ id: 's', type: 'action', action: 'notify_staff' }] };
    expect(tagStep).not.toHaveProperty('emits');
    expect(notifyStep).not.toHaveProperty('emits');
    // W1 alone is fine: nothing is triggered by chain.loop yet
    expect((await publish(fx, 'TWO_A', 'chain.e1', notifyStep, true)).id).toBeTruthy();
    // W2 closes the loop (chain.loop -> chain.e1 -> chain.loop): refused
    const e = await publish(fx, 'TWO_B', 'chain.loop', tagStep, true).catch((x: unknown) => x);
    expect((e as ProblemError).code).toBe('bad_request');
  });

  // Also found by the independent review: a PAUSED workflow was left out of the check, so a cycle could be published
  // while one half was paused and then made live by resuming it. The check now reads active AND paused, and resume
  // runs it again.
  it('a cycle cannot be published while one half is paused, nor resumed into life (A4 (e))', async () => {
    const fx = await fixture('chain-cycle-paused', {
      permissions: ['workflows.publish_chained'],
    });
    const tagStep: WorkflowDefinition = { steps: [{ id: 's', type: 'action', action: 'tag_or_list' }] };
    const notifyStep: WorkflowDefinition = { steps: [{ id: 's', type: 'action', action: 'notify_staff' }] };
    const first = await publish(fx, 'PAUSED_A', 'chain.e1', notifyStep, true);
    // the breaker, or an admin, pauses it
    await inTenant(fx, (tx, access) =>
      pauseWorkflow(tx, { access, actor: fx.admin, correlationId: uuidv7() }, first.id, 'manual'),
    );
    // publishing the other half is STILL refused, because the paused one can be resumed with one click
    const e = await publish(fx, 'PAUSED_B', 'chain.loop', tagStep, true).catch((x: unknown) => x);
    expect((e as ProblemError).code).toBe('bad_request');
    // and nothing was published, so resuming the first one is fine
    const resumed = await inTenant(fx, (tx, access) =>
      resumeWorkflow(
        tx,
        { clock, access, actor: fx.admin, correlationId: uuidv7(), automation, registry },
        first.id,
      ),
    );
    expect(resumed.wokenRuns).toBe(0);

    // The other half of the guard: a workflow row that ALREADY closes a loop (one written before this check
    // existed, which is what a deployed database holds) must not be resumed into life. The row is put in that state
    // directly, because no route can create it any more.
    const second = await publish(fx, 'PAUSED_C', 'chain.e2', tagStep, true);
    await inTenant(fx, (tx, access) =>
      pauseWorkflow(tx, { access, actor: fx.admin, correlationId: uuidv7() }, second.id, 'manual'),
    );
    await inTenant(fx, async (tx) => {
      await sql`update platform.workflow set trigger_event = 'chain.loop' where id = ${second.id}`.execute(
        tx.db,
      );
    });
    const refused = await inTenant(fx, (tx, access) =>
      resumeWorkflow(
        tx,
        { clock, access, actor: fx.admin, correlationId: uuidv7(), automation, registry },
        second.id,
      ),
    ).catch((x: unknown) => x);
    expect((refused as ProblemError).code).toBe('bad_request');
    // it stays paused: a refused resume changes nothing
    const still = await inTenant(
      fx,
      async (tx) =>
        (
          await sql<{ status: string }>`
          select status from platform.workflow where id = ${second.id}`.execute(tx.db)
        ).rows[0],
    );
    expect(still?.status).toBe('paused');
  });

  it(`a chain of five starts runs only up to depth ${MAX_CHAIN_DEPTH}`, async () => {
    const fx = await fixture('chain-depth', { permissions: ['workflows.publish_chained'] });
    await publish(fx, 'W0', 'booking.created', link('chain.e1'));
    await publish(fx, 'W1', 'chain.e1', link('chain.e2'), true);
    await publish(fx, 'W2', 'chain.e2', link('chain.e3'), true);
    await publish(fx, 'W3', 'chain.e3', link('chain.e4'), true);
    await publish(fx, 'W4', 'chain.e4', link(null), true);
    await book(fx, at(51));
    await drain();
    const runs = (await runsOf(fx)).filter((r) => r.reason !== 'chain_depth_exceeded');
    expect(runs.map((r) => [r.workflow, r.chain_depth])).toEqual([
      ['W0', 0],
      ['W1', 1],
      ['W2', 2],
      ['W3', 3],
    ]);
    // W4 never ran: it is on the history as stopped by the depth limit (S17-34), nothing more
    expect(runs.some((r) => r.workflow === 'W4')).toBe(false);
    expect(Math.max(...runs.map((r) => r.chain_depth))).toBe(MAX_CHAIN_DEPTH);
  });
});

// ---- 5b. version-compare gap (Missing item b) -----------------------------------------------------------------------

describe('A4.5b — version compare: a late event for a changed record still starts a run', () => {
  it('the trigger stores the entity version on the run but the timer does not compare it', async () => {
    const fx = await fixture('version-gap');
    await publish(fx, 'send-on-create', 'booking.created', sendNow);
    const b = await book(fx, at(200));
    // before the queue runs, reschedule the booking so the entity version changes
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: at(201) }),
    );
    await drain();
    // the run started from the original booking.created event still executes
    const runs = await runsOf(fx);
    const createRun = runs.find((r) => r.workflow === 'send-on-create' && r.origin === 'user');
    expect(createRun).toBeDefined();
    expect(createRun?.state).toBe('completed');
    // verify the trigger_entity_version is stored but not checked
    const runDetail = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.workflow_run')
        .select(['trigger_entity_version'])
        .where('entity_id', '=', b)
        .executeTakeFirst(),
    );
    expect(runDetail?.trigger_entity_version).toBeTruthy();
    // the action executed despite the version mismatch (guards at wake-up are the protection, not version compare)
    expect(deliveredFor(b)).toHaveLength(1);
  });
});

// ---- 5e. depth limit is recorded, not silent (S17-34) ----------------------------------------------------------------

describe('A4.5e — a run stopped by the chain-depth limit is on the record', () => {
  it('W4 at depth 4 does not act, but its stop is a run (blocked, chain_depth_exceeded) and a log line', async () => {
    const link = (emit: string | null): WorkflowDefinition => ({
      ...(emit ? { emits: [emit] } : {}),
      steps: emit
        ? [{ id: 's', type: 'action', action: 'change_field', params: { emit } }]
        : [{ id: 's', type: 'action', action: 'send_message' }],
    });
    const fx = await fixture('depth-recorded', { permissions: ['workflows.publish_chained'] });
    await publish(fx, 'W0', 'booking.created', link('chain.e1'));
    await publish(fx, 'W1', 'chain.e1', link('chain.e2'), true);
    await publish(fx, 'W2', 'chain.e2', link('chain.e3'), true);
    const w3 = await publish(fx, 'W3', 'chain.e3', link('chain.e4'), true);
    const w4 = await publish(fx, 'W4', 'chain.e4', link(null), true);
    const acted = logCount(fx);
    await book(fx, at(210));
    await drain();
    const runs = await runsOf(fx);
    const stopped = runs.filter((r) => r.workflow === 'W4');
    expect(stopped).toEqual([
      expect.objectContaining({
        state: 'blocked',
        reason: 'chain_depth_exceeded',
        chain_depth: MAX_CHAIN_DEPTH + 1,
      }),
    ]);
    // the four that ran completed; the stopped one did not act (W0-W3 acted once each, W4 never)
    expect(runs.filter((r) => r.workflow !== 'W4').every((r) => r.state === 'completed')).toBe(true);
    expect(await logCount(fx)).toBe((await acted) + 4);
    // and it was said out loud, with the workflow id and the depth, nothing else
    const line = logLines.find((l) => l.includes('automation.run_blocked') && l.includes(w4.id));
    expect(line).toBeDefined();
    expect(line).toContain('"count":4');
    expect(line).not.toContain(w3.id);
  });
});

// ---- 6. circuit breaker -----------------------------------------------------------------------------------------------

describe('A4.6 — the circuit breaker pauses a runaway workflow', () => {
  it(`pauses a workflow younger than 7 days after ${BREAKER_CAP} actions in an hour and starts no more`, async () => {
    const fx = await fixture('breaker');
    await publish(fx, 'runaway', 'booking.created', sendNow);
    for (let i = 0; i < BREAKER_CAP + 3; i++) await book(fx, at(60 + i));
    await drain();
    // the limit is soft by design: runs of one workflow that act at the same moment each see the same count, so it
    // can be overshot by at most the number of runs in flight for the tenant (2 here), never by the backlog
    const acted = await logCount(fx);
    expect(acted).toBeGreaterThanOrEqual(BREAKER_CAP);
    expect(acted).toBeLessThanOrEqual(BREAKER_CAP + 2);
    const wf = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow').select(['status', 'pause_reason']).executeTakeFirstOrThrow(),
    );
    expect(wf).toEqual({ status: 'paused', pause_reason: 'circuit_breaker' });
    // the trip is on the audit log exactly once, even though several runs saw it, and logged
    const tripped = await auditsOf(fx, 'workflow.breaker_tripped');
    expect(tripped).toHaveLength(1);
    expect(tripped[0]).toMatchObject({ actor_type: 'automation', data: { limit: BREAKER_CAP } });
    // ids and counts only (M6-08): the row's data holds exactly these two numbers, nothing else
    expect(Object.keys(tripped[0]?.data ?? {}).sort()).toEqual(['limit', 'used']);
    expect(typeof tripped[0]?.data.used).toBe('number');
    expect(
      logLines.some(
        (l) => l.includes('automation.breaker_tripped') && l.includes(tripped[0]?.entity_id ?? '?'),
      ),
    ).toBe(true);
    const states = (await runsOf(fx)).map((r) => r.reason ?? r.state);
    // No run is killed by the trip (M6-05): the run that trips it is held like the rest. Each either acted or is
    // `waiting` for a resume, and at least one is waiting (the whole point of a trip is that some did not act).
    expect(states.every((s) => ['completed', 'waiting'].includes(s))).toBe(true);
    expect(states.filter((s) => s === 'waiting').length).toBeGreaterThanOrEqual(1);
    expect(states).not.toContain('circuit_breaker');
    expect(states).not.toContain('workflow_paused');
    const before = (await runsOf(fx)).length;
    await book(fx, at(80));
    await drain();
    expect((await runsOf(fx)).length).toBe(before); // paused: nothing starts
  });

  it('after 7 days the limit follows 10 times the busiest hour of the week, with the fixed cap as the floor', async () => {
    const fx = await fixture('breaker-baseline');
    const { id } = await publish(fx, 'steady', 'booking.created', sendNow);
    const first = await book(fx, at(90));
    await drain(); // creates one real run to hang history on
    const run = (await runsOf(fx))[0];
    expect(run).toBeDefined();
    const runId = await t.db.withTenant(
      fx.tenant.tenantId,
      async ({ db }) =>
        (
          await db
            .selectFrom('platform.workflow_run')
            .select('id')
            .where('entity_id', '=', first)
            .executeTakeFirstOrThrow()
        ).id,
    );
    clock.advance(8 * DAY);
    // a busy past hour: 30 actions (limit becomes max(5, 10 * 30) = 300, so six more actions are fine)
    const busyHour = new Date(clock.now().getTime() - 3 * DAY);
    await t.db.withTenant(fx.tenant.tenantId, async (tx) => {
      for (let i = 0; i < 30; i++)
        await sql`insert into platform.workflow_action_log (workflow_id, run_id, step_id, action, execution_key, created_at)
                  values (${id}, ${runId}, 'hist', 'send_message', ${`hist-${i}`}, ${busyHour})`.execute(
          tx.db,
        );
    });
    for (let i = 0; i < BREAKER_CAP + 1; i++) await book(fx, at(100 + i));
    await drain();
    const wf = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow').select('status').executeTakeFirstOrThrow(),
    );
    expect(wf.status).toBe('active');
    expect(await logCount(fx)).toBe(30 + 1 + BREAKER_CAP + 1); // 30 history, the first booking, six new
  });
});

// ---- 7. retried step sends once ---------------------------------------------------------------------------------------

describe('A4.7 — a step retried after a crash sends once', () => {
  it('the vendor sees the same execution key on the retry and the log holds one row', async () => {
    const fx = await fixture('retry');
    await publish(fx, 'send-now', 'booking.created', sendNow);
    crashOnce.add('send');
    const b = await book(fx, at(110));
    await drain(); // first attempt reaches the vendor, then crashes before the run records it
    expect(await logCount(fx)).toBe(0);
    expect(deliveredFor(b)).toHaveLength(1);
    clock.advance(5 * MIN); // past the retry delay
    await drain();
    const attemptsForRun = attempts.filter((k) => deliveredFor(b).includes(k));
    expect(attemptsForRun.length).toBe(2); // tried twice ...
    expect(new Set(attemptsForRun).size).toBe(1); // ... with one key
    expect(deliveredFor(b)).toHaveLength(1); // ... so the vendor delivered once
    expect(await logCount(fx)).toBe(1);
    expect((await runsOf(fx)).map((r) => r.state)).toEqual(['completed']);
  });

  it('a work item redelivered after the run committed sends nothing more, and the database refuses a repeated key', async () => {
    const fx = await fixture('redelivered');
    await publish(fx, 'send-now', 'booking.created', sendNow);
    const b = await book(fx, at(111));
    await drain();
    expect(deliveredFor(b)).toHaveLength(1);
    const before = attempts.length;
    // the queue lost the "done" record (crash after commit): the same item runs again
    await t.db.withTenant(fx.tenant.tenantId, async ({ db }) => {
      await sql`update platform.work_item set state = 'ready', finished_at = null
                where kind = ${WORKFLOW_TIMER_KIND}`.execute(db);
    });
    await drain();
    expect(attempts.length).toBe(before);
    expect(await logCount(fx)).toBe(1);
    const dup = await t.db
      .withTenant(fx.tenant.tenantId, ({ db }) =>
        sql`insert into platform.workflow_action_log (workflow_id, run_id, step_id, action, execution_key, created_at)
            select workflow_id, run_id, step_id, action, execution_key, created_at from platform.workflow_action_log`.execute(
          db,
        ),
      )
      .catch((e: { code?: string }) => e.code);
    expect(dup).toBe('23505');
  });

  it('publishing needs workflows.publish, and a malformed definition or duplicate name is refused', async () => {
    const bare = await fixture('publish-permission', { bare: true });
    const code = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as ProblemError).code;
    expect(await code(publish(bare, 'x', 'booking.created', sendNow))).toBe('forbidden');
    const fx = await fixture('malformed');
    const bad = (steps: unknown, extra: object = {}) =>
      code(publish(fx, `bad-${++seq}`, 'booking.created', { steps, ...extra } as never));
    expect(await bad([{ id: 's', type: 'sleep' }])).toBe('bad_request'); // unknown step type
    expect(
      await bad([{ id: 's', type: 'action', action: 'send_message', params: { body: 'Hello Jane' } }]),
    ).toBe('bad_request'); // free text is not a code
    expect(await bad([{ id: 's', type: 'action', action: 'send_message', guards: ['anything'] }])).toBe(
      'bad_request',
    );
    expect(await bad([{ id: 's', type: 'wait_anchor', anchor: 'contact.phone', offsetMs: 0 }])).toBe(
      'bad_request',
    );
    expect(await bad(sendNow.steps, { note: 'patient name' })).toBe('bad_request'); // unknown key
    expect(
      await bad(Array.from({ length: 21 }, (_, i) => ({ id: `s${i}`, type: 'action', action: 'exit' }))),
    ).toBe('bad_request');
    await publish(fx, 'same-name', 'booking.created', sendNow);
    expect(await code(publish(fx, 'same-name', 'booking.created', sendNow))).toBe('bad_request');
  });
});

// ---- 1b. re-anchor while the timer is being handled -------------------------------------------------------------------

describe('A4.1b — a reschedule that lands while the timer is claimed still moves the reminder', () => {
  it('adds a timer for the new slot, so the reminder is not late', async () => {
    const fx = await fixture('claimed-timer');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(300));
    await drain(); // asleep until 24 h before day 130
    // the timer is mid-flight (claimed) when the booking is moved earlier
    await t.db.withTenant(fx.tenant.tenantId, async ({ db }) => {
      await sql`update platform.work_item set state = 'claimed', attempt = 1, lease_until = ${new Date(clock.now().getTime() + HOUR)}
                where kind = ${WORKFLOW_TIMER_KIND} and state = 'ready'`.execute(db);
    });
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: at(295) }),
    );
    await drain();
    const timers = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(['state', 'not_before'])
        .where('kind', '=', WORKFLOW_TIMER_KIND)
        .execute(),
    );
    expect(
      timers.filter((x) => x.state === 'ready').map((x) => new Date(x.not_before).toISOString()),
    ).toEqual([new Date(at(295).getTime() - DAY).toISOString()]);
    await advanceTo(new Date(at(295).getTime() - DAY + MIN));
    expect(deliveredFor(b)).toHaveLength(1);
  });
});

describe('A4 linkRebooking isolation', () => {
  it("another tenant's booking answers like an unknown one, and a booking cannot replace itself", async () => {
    const A = await fixture('link-a');
    const B = await fixture('link-b');
    const a1 = await book(A, at(131));
    await inTenant(A, (tx) =>
      cancelBooking(tx, { events: testEvents(), clock }, { bookingId: a1, reason: 'moved elsewhere' }),
    );
    const b1 = await book(B, at(131));
    const code = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as ProblemError).code;
    expect(
      await code(
        inTenant(B, (tx) =>
          linkRebooking(tx, { events: testEvents(), clock }, { cancelledBookingId: a1, newBookingId: b1 }),
        ),
      ),
    ).toBe('not_found');
    expect(
      await code(
        inTenant(A, (tx) =>
          linkRebooking(tx, { events: testEvents(), clock }, { cancelledBookingId: a1, newBookingId: b1 }),
        ),
      ),
    ).toBe('not_found');
    expect(
      await code(
        inTenant(A, (tx) =>
          linkRebooking(tx, { events: testEvents(), clock }, { cancelledBookingId: a1, newBookingId: a1 }),
        ),
      ),
    ).toBe('bad_request');
  });
});

// ---- isolation --------------------------------------------------------------------------------------------------------

describe('A4 isolation — another tenant sees none of it', () => {
  it("tenant B's workflow does not start from tenant A's event, and cannot see A's runs or workflows", async () => {
    const A = await fixture('iso-a');
    const B = await fixture('iso-b');
    await publish(A, 'send-now', 'booking.created', sendNow);
    await publish(B, 'send-now', 'booking.created', sendNow);
    const b = await book(A, at(120));
    await drain();
    expect(await runsOf(A)).toHaveLength(1);
    expect(await runsOf(B)).toHaveLength(0);
    expect(deliveredFor(b)).toHaveLength(1);
    const seenByB = await t.db.withTenant(B.tenant.tenantId, async ({ db }) => ({
      run: await db.selectFrom('platform.workflow_run').select('id').where('entity_id', '=', b).execute(),
      log: await db.selectFrom('platform.workflow_action_log').select('id').execute(),
      workflows: await db.selectFrom('platform.workflow').select('name').execute(),
    }));
    expect(seenByB.run).toHaveLength(0);
    expect(seenByB.log).toHaveLength(0);
    expect(seenByB.workflows).toHaveLength(1); // its own
  });
});

// ---- last: these move the shared clock far ahead
describe('A4.1c — polling reschedules and follow-ups', () => {
  it('a reschedule found by polling (sync origin) moves the reminder the same way', async () => {
    const fx = await fixture('reschedule-sync');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(400), 'sync');
    await drain();
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events('sync') }, { bookingId: b, startsAt: at(402) }),
    );
    await drain();
    await advanceTo(new Date(at(400).getTime() - DAY + MIN));
    expect(deliveredFor(b)).toHaveLength(0);
    await advanceTo(new Date(at(402).getTime() - DAY + MIN));
    expect(deliveredFor(b)).toHaveLength(1);
  });

  it('a follow-up that waits until after the visit is sent, not dropped as expired', async () => {
    const fx = await fixture('follow-up');
    await publish(fx, 'follow-up', 'booking.created', {
      steps: [
        { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: DAY },
        { id: 'send', type: 'action', action: 'send_message' },
      ],
    });
    const b = await book(fx, at(405));
    await drain();
    await advanceTo(new Date(at(405).getTime() + HOUR)); // the visit has happened; not yet time
    expect(deliveredFor(b)).toHaveLength(0);
    await advanceTo(new Date(at(405).getTime() + DAY + MIN));
    expect(deliveredFor(b)).toHaveLength(1);
    expect((await runsOf(fx)).map((r) => r.state)).toEqual(['completed']);
  });
});

// ---- publish is audited (S17-34) -------------------------------------------------------------------------------------

describe('A4 publish audit', () => {
  it('a publish writes one audit entry with who and what; a refused publish writes none', async () => {
    const denied = await fixture('publish-audit-denied', { bare: true });
    const e = await publish(denied, 'nope', 'booking.created', sendNow).catch((x: unknown) => x);
    expect((e as ProblemError).code).toBe('forbidden');
    expect(await auditsOf(denied, 'workflow.published')).toEqual([]);

    const fx = await fixture('publish-audit');
    const { id } = await publish(fx, 'audited', 'booking.created', sendNow);
    const entries = await auditsOf(fx, 'workflow.published');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actor_id: fx.admin.id,
      actor_type: fx.admin.kind,
      entity_id: id,
      data: { trigger_event: 'booking.created', chained: false, steps: sendNow.steps.length },
    });
  });
});

// Last in the file on purpose: these tests move the shared clock far forward, and the clock only moves forward.
// ---- 9. pause holds, resume re-evaluates; late events; versions (M6-05) ----------------------------------------------

describe('A4.9 — a late event, pause and resume, archive, re-publish (M6-05)', () => {
  const base = () => clock.now();
  /** a visit `days` ahead of now, at 10:00 UTC (the clock only moves forward, so dates are relative to it) */
  const visit = (days: number) => {
    const d = new Date(base().getTime() + days * DAY);
    d.setUTCHours(10, 0, 0, 0);
    return d;
  };
  const pause = (fx: Fx, id: string) =>
    inTenant(fx, (tx, access) => pauseWorkflow(tx, { access, actor: fx.admin, correlationId: uuidv7() }, id));
  const resume = async (fx: Fx, id: string) => {
    const r = await inTenant(fx, (tx, access) =>
      resumeWorkflow(
        tx,
        { access, actor: fx.admin, correlationId: uuidv7(), automation, clock, registry },
        id,
      ),
    );
    await drain();
    return r;
  };
  const runOf = async (fx: Fx, entityId: string) =>
    (
      await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
        db
          .selectFrom('platform.workflow_run')
          .select(['state', 'reason', 'workflow_version', 'trigger_entity_version'])
          .where('entity_id', '=', entityId)
          .execute(),
      )
    )[0];

  it('a late event of a transition trigger starts nothing; the run is started by the newest event only (A4 (b))', async () => {
    const fx = await fixture('late-skip');
    await publish(fx, 'on-move', 'booking.rescheduled', sendNow);
    const b = await book(fx, visit(10));
    await drain();
    // two moves committed before the consumer catches up: the first is late, the second is current
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: visit(12) }),
    );
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: visit(13) }),
    );
    await drain();
    const runs = await runsOf(fx);
    expect(runs).toHaveLength(1);
    expect(Number((await runOf(fx, b))?.trigger_entity_version)).toBe(3); // created = 1, moves = 2 and 3
    expect(logLines.some((l) => l.includes('automation.event_late'))).toBe(true);
  });

  it('a late event of a creating trigger still starts, so a reminder survives consumer lag', async () => {
    const fx = await fixture('late-start');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const first = visit(10);
    const moved = visit(12); // both dates fixed now: visit() is relative to a clock that is about to move
    const b = await book(fx, first);
    // the visit is moved before the created event is consumed: the created event is now late
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: moved }),
    );
    await drain();
    await advanceTo(new Date(first.getTime() - DAY + MIN)); // the OLD reminder time passes
    expect(deliveredFor(b)).toHaveLength(0);
    await advanceTo(new Date(moved.getTime() - DAY + MIN)); // the new one
    const sent = deliveredFor(b);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(moved.toISOString());
  });

  describe('pause holds waiting runs; resume re-evaluates them (A4 (c))', () => {
    it('resume BEFORE the reminder is due: nothing goes at resume, one reminder goes at its time', async () => {
      const fx = await fixture('pause-early');
      const { id } = await publish(fx, 'reminder', 'booking.created', reminder);
      const v = visit(10);
      const b = await book(fx, v);
      await drain();
      await pause(fx, id);
      await advanceTo(new Date(v.getTime() - DAY - 2 * HOUR)); // still before the due time
      expect((await runOf(fx, b))?.state).toBe('waiting'); // held, not killed
      await resume(fx, id);
      expect(deliveredFor(b)).toHaveLength(0); // resume itself sends nothing
      await advanceTo(new Date(v.getTime() - DAY + MIN));
      expect(deliveredFor(b)).toHaveLength(1);
      expect((await runOf(fx, b))?.state).toBe('completed');
    });

    it('resume AFTER it was due but before the visit: it goes once, straight away, and not while paused', async () => {
      const fx = await fixture('pause-late-valid');
      const { id } = await publish(fx, 'reminder', 'booking.created', reminder);
      const v = visit(10);
      const b = await book(fx, v);
      await drain();
      await pause(fx, id);
      await advanceTo(new Date(v.getTime() - DAY + 2 * HOUR)); // due while paused
      expect(deliveredFor(b)).toHaveLength(0); // held: nothing goes while paused
      expect((await runOf(fx, b))?.state).toBe('waiting');
      await resume(fx, id);
      expect(deliveredFor(b)).toHaveLength(1);
      await drain();
      expect(deliveredFor(b)).toHaveLength(1); // once
      expect((await runOf(fx, b))?.state).toBe('completed');
    });

    it('resume AFTER the visit began: the reminder is dropped and logged on the run, never sent late', async () => {
      const fx = await fixture('pause-expired');
      const { id } = await publish(fx, 'reminder', 'booking.created', reminder);
      const v = visit(10);
      const b = await book(fx, v);
      await drain();
      await pause(fx, id);
      await advanceTo(new Date(v.getTime() + HOUR)); // the visit has begun, still paused
      await resume(fx, id);
      expect(deliveredFor(b)).toHaveLength(0);
      expect(await runOf(fx, b)).toMatchObject({ state: 'dropped', reason: 'expired' });
    });

    it('a paused workflow starts no new run, and resuming it does not backfill the events it missed', async () => {
      const fx = await fixture('pause-new');
      const { id } = await publish(fx, 'reminder', 'booking.created', reminder);
      await pause(fx, id);
      const b = await book(fx, visit(10));
      await drain();
      expect(await runsOf(fx)).toHaveLength(0);
      await resume(fx, id);
      expect(await runsOf(fx)).toHaveLength(0);
      expect(deliveredFor(b)).toHaveLength(0);
    });

    it("pausing tenant A's workflow never holds tenant B's", async () => {
      const a = await fixture('pause-iso-a');
      const bFx = await fixture('pause-iso-b');
      const { id } = await publish(a, 'reminder', 'booking.created', sendNow);
      await publish(bFx, 'reminder', 'booking.created', sendNow);
      await pause(a, id);
      const ba = await book(a, visit(10));
      const bb = await book(bFx, visit(10));
      await drain();
      expect(deliveredFor(ba)).toHaveLength(0);
      expect(deliveredFor(bb)).toHaveLength(1);
    });
  });

  it('archive stops new runs and exits the waiting ones (reason workflow_archived)', async () => {
    const fx = await fixture('archive');
    const { id } = await publish(fx, 'reminder', 'booking.created', reminder);
    const v = visit(10);
    const b1 = await book(fx, v);
    await drain();
    await inTenant(fx, (tx, access) =>
      archiveWorkflow(tx, { access, actor: fx.admin, correlationId: uuidv7(), clock }, id),
    );
    expect(await runOf(fx, b1)).toMatchObject({ state: 'exited', reason: 'workflow_archived' });
    const b2 = await book(fx, visit(11));
    await advanceTo(new Date(v.getTime() - DAY + MIN));
    expect(await runsOf(fx)).toHaveLength(1); // no new run for b2
    expect(deliveredFor(b1)).toHaveLength(0);
    expect(deliveredFor(b2)).toHaveLength(0);
  });

  it('re-publish makes version 2 and 3; runs stay on their own version unless the admin cancels them in flight', async () => {
    const fx = await fixture('republish', { permissions: ['workflows.manage'] });
    const wf = (offsetDays: number): WorkflowDefinition => ({
      steps: [
        { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -offsetDays * DAY },
        { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'] },
      ],
    });
    const { id } = await inTenant(fx, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: 'republished',
        triggerEvent: 'booking.created',
        definition: wf(1),
      }),
    );
    const publishIt = (cancelInFlight = false) =>
      inTenant(fx, (tx, access) =>
        publishDraft(tx, { clock, access, automation, actor: fx.admin, correlationId: uuidv7() }, id, {
          cancelInFlight,
        }),
      );
    const edit = (d: WorkflowDefinition) =>
      inTenant(fx, (tx, access) =>
        editDraft(tx, { access, automation }, clock, id, { triggerEvent: 'booking.created', definition: d }),
      );
    const v1 = await publishIt();
    expect(v1.version).toBe(1);
    const va = visit(10);
    const vbDate = visit(20); // fixed now, before the clock moves
    const b1 = await book(fx, va);
    await drain(); // run 1 sleeps on version 1 (reminder 1 day before)

    await edit(wf(2));
    const v2 = await publishIt(); // no cancel: run 1 carries on, on version 1
    expect(v2).toMatchObject({ version: 2, cancelledRuns: 0 });
    const vb = vbDate; // due 2 days before, long after run 1's reminder
    const b2 = await book(fx, vb);
    await drain();
    expect((await runOf(fx, b1))?.workflow_version).toBe(1);
    expect((await runOf(fx, b2))?.workflow_version).toBe(2);

    await advanceTo(new Date(va.getTime() - DAY + MIN)); // run 1 acts at ITS version's time (1 day before)
    expect(deliveredFor(b1)).toHaveLength(1);

    await edit(wf(3));
    const v3 = await publishIt(true); // cancel in flight: run 2 (on version 2) stops, run 1 already finished
    expect(v3).toMatchObject({ version: 3, cancelledRuns: 1 });
    expect(await runOf(fx, b2)).toMatchObject({ state: 'exited', reason: 'cancelled_by_publish' });
    await advanceTo(new Date(vb.getTime() + HOUR));
    expect(deliveredFor(b2)).toHaveLength(0);
    const audits = (await auditsOf(fx, 'workflow.published')).filter((r) => r.entity_id === id);
    expect(audits.map((r) => r.data.version)).toEqual([1, 2, 3]);
    expect(audits[2]?.data.cancelled_runs).toBe(1);
  });

  it('late-event skip is deterministic: the newest event is consumed first, the older one is then skipped, not merely deduped', async () => {
    const fx = await fixture('late-order');
    await publish(fx, 'on-move', 'booking.rescheduled', sendNow);
    const b = await book(fx, visit(10));
    await drain();
    for (const day of [12, 13])
      await inTenant(fx, (tx) =>
        rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: visit(day) }),
      );
    // delay the OLDER event's consumer item, so the newer one is consumed first and its run COMPLETES; without the
    // skip the older event would then start a second run (the one-active-run rule cannot stop it: none is active)
    const owner = await t.raw('postgres');
    await owner.query(
      `update platform.work_item w set not_before = $2
         from platform.business_event e
        where w.kind = 'workflow.event' and w.ref_id = e.id and e.entity_id = $1 and e.entity_version = 2`,
      [b, new Date(clock.now().getTime() + 10 * MIN)],
    );
    await drain();
    expect((await runsOf(fx)).map((r) => r.state)).toEqual(['completed']);
    expect(Number((await runOf(fx, b))?.trigger_entity_version)).toBe(3);
    await advanceTo(new Date(clock.now().getTime() + 11 * MIN)); // now the older event is consumed
    expect(await runsOf(fx)).toHaveLength(1); // skipped as late, no second run
    expect(logLines.some((l) => l.includes('automation.event_late'))).toBe(true);
  });

  it('the late check compares versions as numbers (9 is older than 10), never as a tie, never across entity types', async () => {
    const fx = await fixture('late-compare');
    await publish(fx, 'on-thing', 'booking.rescheduled', {
      steps: [{ id: 'send', type: 'action', action: 'send_message' }],
    });
    const thing = uuidv7();
    const emit = (type: string, entityType: string, entityVersion: number) =>
      t.db.withTenant(fx.tenant.tenantId, (tx) =>
        bus.emit(tx, {
          type,
          origin: 'user',
          entityType,
          entityId: thing,
          entityVersion,
          correlationId: uuidv7(),
        }),
      );
    const runCount = async () =>
      Number(
        (
          await t.db.withTenant(
            fx.tenant.tenantId,
            async (tx) =>
              (
                await sql<{
                  n: string;
                }>`select count(*) as n from platform.workflow_run where entity_id = ${thing}`.execute(tx.db)
              ).rows[0],
          )
        )?.n,
      );
    await emit('booking.rescheduled', 'm6_thing', 10);
    await drain();
    expect(await runCount()).toBe(1);
    await emit('booking.rescheduled', 'm6_thing', 9); // 9 < 10 as numbers (as text '9' > '10'): late, skipped
    await drain();
    expect(await runCount()).toBe(1);
    await emit('booking.rescheduled', 'm6_thing', 10); // a tie is not late
    await drain();
    expect(await runCount()).toBe(2);
    await emit('booking.created', 'm6_other', 50); // same id, OTHER entity type, no workflow listens: starts nothing
    await emit('booking.rescheduled', 'm6_thing', 11); // another type's higher version does not make this late
    await drain();
    expect(await runCount()).toBe(3);
  });

  it('a reschedule while paused: nothing goes while paused, and after resume one reminder goes at the NEW time', async () => {
    const fx = await fixture('pause-move');
    const { id } = await publish(fx, 'reminder', 'booking.created', reminder);
    const first = visit(10);
    const moved = visit(12);
    const b = await book(fx, first);
    await drain();
    await pause(fx, id);
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: moved }),
    );
    await drain();
    await advanceTo(new Date(first.getTime() - DAY + 2 * HOUR)); // the OLD due time passes while paused
    expect(deliveredFor(b)).toHaveLength(0);
    expect((await runOf(fx, b))?.state).toBe('waiting');
    await resume(fx, id);
    expect(deliveredFor(b)).toHaveLength(0); // not due at the new time yet: it sleeps again
    await advanceTo(new Date(moved.getTime() - DAY + MIN));
    const sent = deliveredFor(b);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(moved.toISOString());
  });

  it('a breaker trip loses no reminder: held runs are resumed in turn until every one has gone, each once', async () => {
    const fx = await fixture('breaker-resume');
    const { id } = await publish(fx, 'runaway', 'booking.created', sendNow);
    const bookings: string[] = [];
    for (let i = 0; i < BREAKER_CAP + 3; i++) bookings.push(await book(fx, visit(30 + i)));
    await drain();
    expect((await runsOf(fx)).some((r) => r.state === 'waiting')).toBe(true); // the trip held some
    for (let round = 0; round < 6; round++) {
      if ((await runsOf(fx)).every((r) => r.state === 'completed')) break;
      await advanceTo(new Date(clock.now().getTime() + 2 * HOUR)); // the limit counts the last hour only
      const wf = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
        db.selectFrom('platform.workflow').select('status').where('id', '=', id).executeTakeFirstOrThrow(),
      );
      if (wf.status === 'paused') await resume(fx, id);
      else await drain();
    }
    const runs = await runsOf(fx);
    expect(runs.map((r) => r.state)).toEqual(runs.map(() => 'completed')); // none lost, none left waiting
    expect(runs.map((r) => r.reason)).not.toContain('circuit_breaker');
    for (const b of bookings) expect(deliveredFor(b)).toHaveLength(1); // every booking got exactly one
  });

  it('resume right after a pause adds no second timer to a run that already has one, and audits the count', async () => {
    const fx = await fixture('resume-once');
    const { id } = await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, visit(10));
    await drain();
    await pause(fx, id);
    const r = await inTenant(fx, (tx, access) =>
      resumeWorkflow(
        tx,
        { access, actor: fx.admin, correlationId: uuidv7(), automation, clock, registry },
        id,
      ),
    );
    expect(r.wokenRuns).toBe(1);
    const owner = await t.raw('postgres');
    const open = await owner.query(
      `select count(*)::int as n from platform.work_item w join platform.workflow_run r on r.id = w.ref_id
        where w.kind = 'workflow.timer' and r.entity_id = $1 and w.state in ('ready', 'claimed')`,
      [b],
    );
    expect(open.rows[0].n).toBe(1);
    const audit = (await auditsOf(fx, 'workflow.resumed')).filter((x) => x.entity_id === id);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.data).toEqual({ runs: 1 });
  });

  it("tenant A cannot resume or cancel in flight another tenant's workflow, and B's runs are untouched", async () => {
    const a = await fixture('iso-resume-a', { permissions: ['workflows.manage'] });
    const bFx = await fixture('iso-resume-b');
    const { id: idB } = await publish(bFx, 'reminder', 'booking.created', reminder);
    const bb = await book(bFx, visit(10));
    await drain();
    await pause(bFx, idB);
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'accepted',
        (e) => (e as ProblemError).code,
      );
    expect(
      await code(
        inTenant(a, (tx, access) =>
          resumeWorkflow(
            tx,
            { access, actor: a.admin, correlationId: uuidv7(), automation, clock, registry },
            idB,
          ),
        ),
      ),
    ).toBe('not_found');
    expect(
      await code(
        inTenant(a, (tx, access) =>
          publishDraft(tx, { clock, access, automation, actor: a.admin, correlationId: uuidv7() }, idB, {
            cancelInFlight: true,
          }),
        ),
      ),
    ).toBe('not_found');
    const wfB = await t.db.withTenant(bFx.tenant.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow').select('status').where('id', '=', idB).executeTakeFirstOrThrow(),
    );
    expect(wfB.status).toBe('paused'); // still paused: A's resume did nothing
    expect((await runOf(bFx, bb))?.state).toBe('waiting'); // and B's run was not cancelled
  });

  it("cancel in flight stops only this workflow's runs, not another workflow's run on the same booking", async () => {
    const fx = await fixture('cancel-scope', { permissions: ['workflows.manage'] });
    const { id } = await inTenant(fx, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: 'first',
        triggerEvent: 'booking.created',
        definition: reminder,
      }),
    );
    const publishFirst = (cancelInFlight: boolean) =>
      inTenant(fx, (tx, access) =>
        publishDraft(tx, { clock, access, automation, actor: fx.admin, correlationId: uuidv7() }, id, {
          cancelInFlight,
        }),
      );
    await publishFirst(false);
    await publish(fx, 'second', 'booking.created', reminder); // another workflow, same trigger
    const b = await book(fx, visit(10));
    await drain();
    const both = await runsOf(fx);
    expect(both.map((r) => r.state)).toEqual(['waiting', 'waiting']);
    await inTenant(fx, (tx, access) =>
      editDraft(tx, { access, automation }, clock, id, {
        triggerEvent: 'booking.created',
        definition: reminder,
      }),
    );
    expect((await publishFirst(true)).cancelledRuns).toBe(1);
    const after = await runsOf(fx);
    expect(after.find((r) => r.workflow === 'first')).toMatchObject({
      state: 'exited',
      reason: 'cancelled_by_publish',
    });
    expect(after.find((r) => r.workflow === 'second')).toMatchObject({ state: 'waiting' });
    expect(b).toBeDefined();
  });
});

// ---- 10. a business-hours condition in a booking run (M6-04) ---------------------------------------------------------

describe("A4.10 — a business-hours condition reads the booking's own Location (M6-04)", () => {
  const gate = (when: 'open' | 'closed'): WorkflowDefinition => ({
    steps: [
      { id: 'hours', type: 'condition', kind: 'business_hours', when },
      { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'] },
    ],
  });
  /** hours that are open every day from 00:00 to 23:59 in UTC: "open" at any minute but the last of the day */
  async function alwaysOpen(fx: Fx) {
    const owner = await t.raw('postgres');
    await owner.query(`update platform.location set time_zone = 'UTC' where id = $1`, [fx.location]);
    const week = [1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, open: '00:00', close: '23:59' }));
    await owner.query(
      `update platform.location_locale
          set settings = jsonb_set(jsonb_set(settings, '{businessHours}', $2::jsonb), '{holidays}', '[]'::jsonb)
        where location_id = $1`,
      [fx.location, JSON.stringify(week)],
    );
  }

  it('inside the Location\'s hours the run goes on and sends; "closed" ends it without sending', async () => {
    const open = await fixture('hours-open');
    await alwaysOpen(open);
    await publish(open, 'only-open', 'booking.created', gate('open'));
    const b1 = await book(open, new Date(clock.now().getTime() + 5 * DAY));
    await drain();
    expect(deliveredFor(b1)).toHaveLength(1);
    expect((await runsOf(open))[0]).toMatchObject({ state: 'completed' });

    const closed = await fixture('hours-closed');
    await alwaysOpen(closed);
    await publish(closed, 'only-closed', 'booking.created', gate('closed'));
    const b2 = await book(closed, new Date(clock.now().getTime() + 5 * DAY));
    await drain();
    expect(deliveredFor(b2)).toHaveLength(0);
    expect((await runsOf(closed))[0]).toMatchObject({ state: 'exited', reason: 'condition_false' });
  });

  it('a Location with no locale cannot be judged: the run is stopped `blocked_no_location`, audited, and sends nothing', async () => {
    const fx = await fixture('hours-no-locale');
    const owner = await t.raw('postgres');
    await owner.query(`delete from platform.location_locale where location_id = $1`, [fx.location]);
    await publish(fx, 'needs-hours', 'booking.created', gate('open'));
    const b = await book(fx, new Date(clock.now().getTime() + 5 * DAY));
    await drain();
    expect(deliveredFor(b)).toHaveLength(0);
    expect((await runsOf(fx))[0]).toMatchObject({ state: 'blocked', reason: 'blocked_no_location' });
    const blocked = (await auditsOf(fx, 'workflow.run_blocked')).filter(
      (r) => r.data.reason === 'blocked_no_location',
    );
    expect(blocked).toHaveLength(1);
    expect(Object.keys(blocked[0]?.data ?? {}).sort()).toEqual(['reason', 'step']);
  });
});

// ---- 11. the attendee-level cancellation reason (A4 (i), M6-04a) ------------------------------------------------------

describe('A4.(i) — the attendee-level cancellation reason decides a patient message (M6-04a)', () => {
  const GRACE = 15 * MIN;
  // a cancellation notice that must not go to a person whose cancelled seat was a move to another booking
  const notice: WorkflowDefinition = {
    syncGraceMs: GRACE,
    steps: [{ id: 'send', type: 'action', action: 'send_message', guards: ['not_rebooked'] }],
  };
  const owner = () => t.raw('postgres');

  async function groupBook(
    fx: Fx,
    contactIds: string[],
    startsAt: Date,
    origin: BookingEvents['origin'] = 'user',
  ): Promise<{ id: string; seats: string[] }> {
    const res = await resource(fx);
    const id = await inTenant(fx, async (tx, access) => {
      const service = await tx.db
        .insertInto('platform.booking_service')
        .values({ name: `Group ${++seq}`, duration_minutes: 30, group_capacity: 4 })
        .returning('id')
        .executeTakeFirstOrThrow();
      return (
        await createBooking(
          tx,
          { clock, access, events: events(origin) },
          { locationId: fx.location, serviceId: service.id, startsAt, resourceIds: [res], contactIds },
        )
      ).id;
    });
    const seats = await t.db.withTenant(fx.tenant.tenantId, async ({ db }) =>
      (
        await db
          .selectFrom('platform.booking_attendee')
          .select(['id', 'contact_id'])
          .where('booking_id', '=', id)
          .execute()
      ).map((r) => ({ id: r.id, contact: r.contact_id })),
    );
    const order = new Map(seats.map((s) => [s.contact, s.id]));
    return { id, seats: contactIds.map((c) => order.get(c) as string) };
  }
  const newContact = (fx: Fx, name: string) =>
    t.db.withTenant(
      fx.tenant.tenantId,
      async ({ db }) =>
        (
          await db
            .insertInto('contact.contact')
            .values({ name, location_id: fx.location, created_at: new Date(), updated_at: new Date() })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
    );
  const codeOf = (fx: Fx, seat: string) =>
    t.db.withTenant(fx.tenant.tenantId, async (tx) => {
      const r = await sql<{ code: string | null }>`
        select cancel_reason_code as code from platform.booking_attendee where id = ${seat}`.execute(tx.db);
      return r.rows[0]?.code ?? null;
    });
  /** the key pool a hands to `stepStillValid` for ONE seat: run, step, no anchor, seat and the visit's start */
  async function keyFor(fx: Fx, bookingId: string, seat: string): Promise<string> {
    const { runId, startsAt } = await t.db.withTenant(fx.tenant.tenantId, async (tx) => {
      const run = await sql<{ id: string }>`
        select id from platform.workflow_run where entity_id = ${bookingId}`.execute(tx.db);
      const b = await tx.db
        .selectFrom('platform.booking')
        .select('starts_at')
        .where('id', '=', bookingId)
        .executeTakeFirstOrThrow();
      return { runId: run.rows[0]?.id as string, startsAt: new Date(b.starts_at) };
    });
    return `${runId}|send|-|${seat}@${startsAt.toISOString()}`;
  }
  const stillValid = (fx: Fx, key: string) =>
    t.db.withTenant(fx.tenant.tenantId, (tx) => engine.stepStillValid(tx, key));

  it('a whole-booking cancel gives each cancelled seat the code; the seat of a person who moved is dropped from the notice, the others still get theirs', async () => {
    const fx = await fixture('seat-reason');
    await publish(fx, 'cancel-notice', 'booking.cancelled', notice);
    const [x, y, z] = [
      await newContact(fx, 'Reason X'),
      await newContact(fx, 'Reason Y'),
      await newContact(fx, 'Reason Z'),
    ] as [string, string, string];
    const g = await groupBook(fx, [x, y, z], at(50));
    await inTenant(fx, (tx) =>
      cancelBooking(tx, { clock, events: events('user') }, {
        bookingId: g.id,
        reason: 'patient asked',
        reasonCode: 'patient',
      } as never),
    );
    await drain();
    expect(await Promise.all(g.seats.map((s) => codeOf(fx, s)))).toEqual(['patient', 'patient', 'patient']);
    const [kx, ky, kz] = (await Promise.all(g.seats.map((s) => keyFor(fx, g.id, s)))) as [
      string,
      string,
      string,
    ];
    // control: a seat cancelled by the patient is still owed its notice, whatever the code (null, patient or clinic)
    for (const code of [null, 'patient', 'clinic']) {
      await (await owner()).query(
        'update platform.booking_attendee set cancel_reason_code = $2 where id = $1',
        [g.seats[1], code],
      );
      expect(await stillValid(fx, ky), `code ${code}: notice goes`).toBe(true);
    }
    // The seat of a person who moved to another booking. M9-06: the state is reached through the real attendee-level
    // link (M9-04, `linkAttendeeRebooking`, the command behind PATCH /v1/bookings/:id/attendees/:attendeeId), no
    // longer written directly: x takes a seat in another visit and the seat x left is linked to it.
    expect(await stillValid(fx, kx), 'before the link, the seat x left is owed its notice').toBe(true);
    const moved = await groupBook(fx, [x], at(54));
    await inTenant(fx, (tx) =>
      linkAttendeeRebooking(
        tx,
        { clock, canSee: async () => true },
        { bookingId: g.id, attendeeId: g.seats[0] as string, newAttendeeId: moved.seats[0] as string },
      ),
    );
    expect(await codeOf(fx, g.seats[0] as string)).toBe('rebooked');
    expect(await stillValid(fx, kx), 'the moved seat: no notice').toBe(false);
    expect(await stillValid(fx, ky), 'another seat: notice goes').toBe(true);
    expect(await stillValid(fx, kz), 'a seat that never moved: notice goes').toBe(true);
  });

  it('a seat that is booked again but still carries `rebooked` (an older release left it) is not dropped: it gets its send', async () => {
    const fx = await fixture('seat-stale-code');
    // a confirmation-style run: it is about a seat that is coming, so a booked seat is the state it wants
    await publish(fx, 'stale-notice', 'booking.created', {
      steps: [{ id: 'send', type: 'action', action: 'send_message', guards: ['not_rebooked'] }],
    });
    const [x, y] = [await newContact(fx, 'Reason Stale X'), await newContact(fx, 'Reason Stale Y')] as [
      string,
      string,
    ];
    const g = await groupBook(fx, [x, y], at(53));
    await drain();
    // The stale state is written directly, standing in for an older release's writer: the seat is booked again and
    // the code was left behind. The database no longer ties the code to the status, so the reader must.
    await (await owner()).query(
      `update platform.booking_attendee set cancel_reason_code = 'rebooked' where id = $1`,
      [g.seats[0]],
    );
    expect(await codeOf(fx, g.seats[0] as string)).toBe('rebooked');
    expect(await stillValid(fx, await keyFor(fx, g.id, g.seats[0] as string))).toBe(true);
    expect(await stillValid(fx, await keyFor(fx, g.id, g.seats[1] as string))).toBe(true);
  });

  it('a whole-booking rebook link stamps the person who moved, the run ends `rebooked`, nothing is sent; a person who did not move keeps their code', async () => {
    const fx = await fixture('seat-rebook');
    await publish(fx, 'cancel-notice', 'booking.cancelled', notice);
    const [moved, stayed] = [await newContact(fx, 'Reason Moved'), await newContact(fx, 'Reason Stayed')] as [
      string,
      string,
    ];
    const old = await groupBook(fx, [moved, stayed], at(51), 'sync');
    await inTenant(fx, (tx) =>
      recordAttendance(
        tx,
        { clock, sourceOf: () => ({ kind: 'scheduling' }) as never, events: events('user') },
        {
          bookingId: old.id,
          attendeeId: old.seats[1] as string,
          action: 'cancel',
          reasonCode: 'patient',
        } as never,
      ),
    );
    await inTenant(fx, (tx) =>
      cancelBooking(
        tx,
        { clock, events: events('sync') },
        { bookingId: old.id, reason: 'removed in external system' },
      ),
    );
    await drain();
    expect(await runsOf(fx)).toMatchObject([{ state: 'waiting', origin: 'sync' }]); // held by the grace
    const neu = await groupBook(fx, [moved], at(52), 'sync');
    await inTenant(fx, (tx) =>
      linkRebooking(
        tx,
        { events: testEvents(), clock },
        { cancelledBookingId: old.id, newBookingId: neu.id },
      ),
    );
    await advanceTo(new Date(clock.now().getTime() + GRACE + MIN));
    expect(await codeOf(fx, old.seats[0] as string)).toBe('rebooked');
    expect(await codeOf(fx, old.seats[1] as string)).toBe('patient');
    expect(deliveredFor(old.id)).toHaveLength(0);
    expect((await runsOf(fx)).find((r) => r.entity_id === old.id)).toMatchObject({
      state: 'exited',
      reason: 'rebooked',
    });
  });

  // ---- M9-06: gap (i) on product code (M9-04 attendee link through the real route, M9-05 reason on a Unite seat) ----

  /** a visit `days` ahead of the shared clock, at 10:00 UTC (the clock only moves forward, so never a fixed date) */
  const ahead = (days: number) => {
    const d = new Date(clock.now().getTime() + days * DAY);
    d.setUTCHours(10, 0, 0, 0);
    return d;
  };
  /** the first run of the named workflow about this booking */
  const runOfWorkflow = (fx: Fx, name: string, bookingId: string) =>
    t.db.withTenant(fx.tenant.tenantId, async (tx) => {
      const r = await sql<{ id: string; state: string; reason: string | null }>`
        select r.id, r.state, r.reason from platform.workflow_run r
          join platform.workflow w on w.id = r.workflow_id
         where w.name = ${name} and r.entity_id = ${bookingId}
         order by r.created_at, r.id limit 1`.execute(tx.db);
      return r.rows[0] as { id: string; state: string; reason: string | null };
    });
  const DESK = ['bookings.view', 'bookings.manage', 'scheduling.view', 'scheduling.manage', 'locations.view'];

  it('M9-04 through the real route: in a session that goes on, the person linked to a new seat gets no cancellation notice, one who left without moving still does, and the session reminder still goes to the person who stayed', async () => {
    const fx = await fixture('seat-route');
    // the "you cancelled your seat" notice, about the seat that moved (`attendance.seat_cancelled`, seat state cancelled)
    await publish(fx, 'seat-notice', 'attendance.seat_cancelled', {
      steps: [{ id: 'send', type: 'action', action: 'send_message', guards: ['not_rebooked'] }],
    });
    await publish(fx, 'reminder', 'booking.created', reminder);
    const [x, w, y] = [
      await newContact(fx, 'Route Moved X'),
      await newContact(fx, 'Route Left W'),
      await newContact(fx, 'Route Stayed Y'),
    ] as [string, string, string];
    const start = ahead(6);
    const startIso = start.toISOString();
    const g = await groupBook(fx, [x, w, y], start);
    const [xSeat, wSeat, ySeat] = g.seats as [string, string, string];
    await drain();
    const leave = (seat: string) =>
      inTenant(fx, (tx) =>
        recordAttendance(
          tx,
          { clock, sourceOf: () => ({ kind: 'scheduling' }) as never, events: events('user') },
          { bookingId: g.id, attendeeId: seat, action: 'cancel', reasonCode: 'patient' } as never,
        ),
      );
    // each person leaving starts its own notice run; each run's key is checked for the seat it was started for (a key
    // under another seat's run would never reach the send path, so it could not show that seat's own notice is right)
    const noticeRuns = () =>
      t.db.withTenant(fx.tenant.tenantId, async (tx) => {
        const r = await sql<{ id: string; state: string }>`
          select r.id, r.state from platform.workflow_run r
            join platform.workflow w on w.id = r.workflow_id
           where w.name = 'seat-notice' and r.entity_id = ${g.id}
           order by r.created_at, r.id`.execute(tx.db);
        return r.rows;
      });
    await leave(xSeat);
    await drain();
    const [xRun, ...noneYet] = await noticeRuns();
    expect(noneYet).toHaveLength(0);
    await leave(wSeat);
    await drain();
    const all = await noticeRuns();
    expect(all).toHaveLength(2);
    expect(all[0]?.id).toBe(xRun?.id);
    const wRun = all[1];
    expect(all.map((r) => r.state)).toEqual(['completed', 'completed']);
    // both runs really handed their send to the send path
    expect(deliveredFor(g.id)).toEqual(expect.arrayContaining([`${xRun?.id}|send|-`, `${wRun?.id}|send|-`]));
    const noticeKey = (runId: string | undefined, seat: string) => `${runId}|send|-|${seat}@${startIso}`;
    // control, before the link: both people who left are owed the notice, each from the run their leaving started
    expect(await stillValid(fx, noticeKey(xRun?.id, xSeat)), 'x before the link').toBe(true);
    expect(await stillValid(fx, noticeKey(wRun?.id, wSeat)), 'w before the link').toBe(true);

    // x took a seat in another visit; the front desk links it through PATCH /v1/bookings/:id/attendees/:attendeeId
    const later = await groupBook(fx, [x], ahead(9));
    const desk = await addStaffMember(t.db, keys, {
      tenantId: fx.tenant.tenantId,
      email: `a4-desk-${++seq}.example@example.invalid`,
    });
    const cookie = await makeSession(t.db, fx.tenant.tenantId, desk.membershipId, clock.now(), DESK);
    const res = await fetch(`${api.base}/v1/bookings/${g.id}/attendees/${xSeat}`, {
      method: 'PATCH',
      ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: JSON.stringify({ rebooked_attendee_id: later.seats[0] }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ id: xSeat, status: 'cancelled' });

    // `rebooked` on x's seat only; the session goes on and is not itself rebooked
    expect([await codeOf(fx, xSeat), await codeOf(fx, wSeat), await codeOf(fx, ySeat)]).toEqual([
      'rebooked',
      'patient',
      null,
    ]);
    const session = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.booking')
        .select(['status', 'rebooked_booking_id'])
        .where('id', '=', g.id)
        .executeTakeFirstOrThrow(),
    );
    expect(session).toEqual({ status: 'booked', rebooked_booking_id: null });
    expect(await stillValid(fx, noticeKey(xRun?.id, xSeat)), 'x moved: no notice').toBe(false);
    expect(await stillValid(fx, noticeKey(wRun?.id, wSeat)), 'w left without moving: the notice goes').toBe(
      true,
    );

    // the session's own reminder is not touched by a seat link: it fires for the visit, and the per-seat send goes to
    // the person who stayed (x's seat is cancelled, so it gets no reminder either way)
    expect(await runOfWorkflow(fx, 'reminder', g.id)).toMatchObject({ state: 'waiting' });
    await advanceTo(new Date(start.getTime() - DAY + MIN));
    const rem = await runOfWorkflow(fx, 'reminder', g.id);
    expect(rem).toMatchObject({ state: 'completed' });
    const sent = deliveredFor(g.id).filter((k) => k.startsWith(`${rem.id}|`));
    expect(sent).toEqual([`${rem.id}|send|${startIso}`]);
    expect(await stillValid(fx, `${sent[0]}|${ySeat}@${startIso}`), 'y stayed: the reminder goes').toBe(true);
    expect(await stillValid(fx, `${sent[0]}|${xSeat}@${startIso}`), 'x left: no reminder').toBe(false);
  });

  it('M9-05: staff add a reason to a seat Unite cancelled; a later Unite poll never clears it, and the notice still goes after the grace hold', async () => {
    const fx = await fixture('seat-unite-reason');
    await publish(fx, 'cancel-notice', 'booking.cancelled', notice);
    const person = await newContact(fx, 'Reason Unite');
    const start = ahead(7);
    const booked: ExternalBookingState = {
      locationId: fx.location,
      serviceId: fx.service,
      resourceId: await resource(fx),
      startsAt: start,
      endsAt: new Date(start.getTime() + 30 * MIN),
      bookingStatus: 'booked',
      attendeeStatus: 'booked',
    };
    const made = await t.db.withTenant(fx.tenant.tenantId, (tx) =>
      createExternalBooking(tx, { clock, events: events('sync') }, booked, person),
    );
    const poll = (want: ExternalBookingState) =>
      t.db.withTenant(fx.tenant.tenantId, (tx) =>
        updateExternalBooking(tx, { clock, events: events('sync') }, made.bookingId, want),
      );
    // Unite cancels the appointment in a later poll; Unite sends no reason
    const cancelled: ExternalBookingState = {
      ...booked,
      bookingStatus: 'cancelled',
      attendeeStatus: 'cancelled',
    };
    expect((await poll(cancelled)).changed).toBe(true);
    await drain();
    expect(await codeOf(fx, made.attendeeId)).toBeNull();
    expect(await runsOf(fx)).toMatchObject([{ state: 'waiting', origin: 'sync' }]); // held by the grace

    // staff record who cancelled, through the command behind the attendee PATCH (M9-05)
    const setReason = (code: string) =>
      inTenant(fx, (tx) =>
        setAttendeeCancelReason(
          tx,
          { clock },
          { bookingId: made.bookingId, attendeeId: made.attendeeId, code: code as never },
        ),
      );
    await setReason('clinic');
    expect(await codeOf(fx, made.attendeeId)).toBe('clinic');

    // the next poll reports the same cancelled appointment: nothing is written, the staff reason stays
    expect((await poll(cancelled)).changed).toBe(false);
    await drain();
    expect(await codeOf(fx, made.attendeeId)).toBe('clinic');

    // a reason already there is never replaced, and `rebooked` can never be set by hand
    const refusal = async (code: string) =>
      ((await setReason(code).catch((e: unknown) => e)) as ProblemError).extra?.errors?.[0];
    expect(await refusal('patient')).toEqual({ field: 'cancel_reason_code', code: 'already_set' });
    expect(await refusal('rebooked')).toMatchObject({ code: 'invalid' });
    expect(await codeOf(fx, made.attendeeId)).toBe('clinic');

    // the grace is over: the notice goes, once. `clinic` never silences a send (only `rebooked` does)
    await advanceTo(new Date(clock.now().getTime() + GRACE + MIN));
    expect(deliveredFor(made.bookingId)).toHaveLength(1);
    expect(await runsOf(fx)).toMatchObject([{ state: 'completed' }]);
    expect(await stillValid(fx, await keyFor(fx, made.bookingId, made.attendeeId))).toBe(true);

    // a later poll that moves the cancelled appointment's time still leaves the reason alone
    const moved: ExternalBookingState = {
      ...cancelled,
      startsAt: new Date(start.getTime() + HOUR),
      endsAt: new Date(start.getTime() + HOUR + 30 * MIN),
    };
    expect((await poll(moved)).changed).toBe(true);
    await drain();
    expect(await codeOf(fx, made.attendeeId)).toBe('clinic');
    expect(deliveredFor(made.bookingId)).toHaveLength(1);
  });
});

// ---- M9-06: gap (a) on product code (M9-01 anchors, M9-02 trigger filter, M9-03 fast-path exit) ----------------------
// Last in the file: like the blocks above, it moves the shared clock forward, so its dates are relative to the clock.

describe('A4.(a) M9 — attended-time and date-field anchors, the field filter, the fast-path exit (M9-01/02/03)', () => {
  const ahead = (days: number) => {
    const d = new Date(clock.now().getTime() + days * DAY);
    d.setUTCHours(10, 0, 0, 0);
    return d;
  };
  const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);
  const runRows = (fx: Fx) =>
    t.db.withTenant(fx.tenant.tenantId, async (tx) => {
      const r = await sql<{ id: string; state: string; reason: string | null; anchor_value: Date | null }>`
        select id, state, reason, anchor_value from platform.workflow_run order by created_at, id`.execute(
        tx.db,
      );
      return r.rows;
    });
  const pendingTimers = (fx: Fx, runId: string) =>
    t.db.withTenant(fx.tenant.tenantId, async (tx) =>
      (
        await sql<{ not_before: Date }>`
          select not_before from platform.work_item
           where kind = ${WORKFLOW_TIMER_KIND} and ref_id = ${runId} and state in ('ready', 'claimed')`.execute(
          tx.db,
        )
      ).rows.map((r) => new Date(r.not_before).toISOString()),
    );
  const contactCtx = (fx: Fx, tx: TenantTx): ContactCtx => ({
    tx,
    clock,
    registry,
    actor: { actorType: 'membership', actorId: fx.admin.id, correlationId: uuidv7() },
    origin: 'user',
    events: { bus },
  });

  it('M9-01: a reminder anchored on the attended time fires at the time the seat was marked attended, not at the visit start', async () => {
    const fx = await fixture('anchor-attended');
    // "a follow-up one hour after the patient was seen"
    await publish(fx, 'after-visit', 'attendance.attended', {
      steps: [
        { id: 'wait', type: 'wait_anchor', anchor: 'booking_attendee.attended_at', offsetMs: HOUR },
        { id: 'send', type: 'action', action: 'send_message' },
      ],
    });
    const contact = await t.db.withTenant(fx.tenant.tenantId, (tx) =>
      createContact(contactCtx(fx, tx), { name: 'Attended Ottilie', locationId: fx.location }),
    );
    const start = ahead(2);
    const res = await resource(fx);
    const b = await inTenant(
      fx,
      async (tx, access) =>
        (
          await createBooking(
            tx,
            { clock, access, events: events() },
            {
              locationId: fx.location,
              serviceId: fx.service,
              startsAt: start,
              resourceIds: [res],
              contactIds: [contact.id],
            },
          )
        ).id,
    );
    await drain();
    const seat = await t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.booking_attendee')
        .select('id')
        .where('booking_id', '=', b)
        .executeTakeFirstOrThrow(),
    );
    // the patient is marked attended forty minutes after the visit began, through the real attendance command
    const attendedAt = plus(start, 40 * MIN);
    clock.set(attendedAt);
    await inTenant(fx, (tx) =>
      recordAttendance(
        tx,
        { clock, sourceOf: () => ({ kind: 'scheduling' }) as never, events: events() },
        { bookingId: b, attendeeId: seat.id, action: 'attended' },
      ),
    );
    // the run starts ten minutes AFTER the attended time (the worker picks the event up later), so the attended time,
    // the run's start and the event's time are three different instants: an anchor that read the run's start instead of
    // `attended_at` would wait until attendedAt + 70 min and fail below
    const runStart = plus(attendedAt, 10 * MIN);
    await advanceTo(runStart);
    const [run, ...rest] = await runRows(fx);
    expect(rest).toHaveLength(0);
    expect(run?.state).toBe('waiting');
    const created = await t.db.withTenant(fx.tenant.tenantId, async (tx) =>
      (
        await sql<{
          created_at: Date;
        }>`select created_at from platform.workflow_run where id = ${run?.id}`.execute(tx.db)
      ).rows.map((r) => new Date(r.created_at).toISOString()),
    );
    expect(created, 'the run really started after the attended time').toEqual([runStart.toISOString()]);
    expect(new Date(run?.anchor_value as Date).toISOString()).toBe(attendedAt.toISOString());
    expect(await pendingTimers(fx, run?.id as string)).toEqual([plus(attendedAt, HOUR).toISOString()]);
    // the visit start + one hour passes: a start-anchored follow-up would send now; this one does not
    await advanceTo(plus(start, HOUR + MIN));
    expect(deliveredFor(b)).toHaveLength(0);
    // one hour and one minute after the attended time, nine minutes BEFORE a run-start anchor would be due
    await advanceTo(plus(attendedAt, HOUR + MIN));
    const sent = deliveredFor(b);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(attendedAt.toISOString()); // the key carries the attended time it was anchored on
    expect((await runRows(fx)).map((r) => r.state)).toEqual(['completed']);
  });

  it('M9-01 + M9-02: "only when the date field changed" plus a wait on that date — another field starts nothing, the date field starts a run that waits for the date, and a new date re-anchors it', async () => {
    const fx = await fixture('anchor-date-filter');
    const field = (key: string, type: 'datetime' | 'number'): Promise<FieldDefinition> =>
      t.db.withTenant(fx.tenant.tenantId, (tx) =>
        createFieldDefinition(
          tx,
          clock,
          catalogue,
          { actorType: 'system', actorId: null, correlationId: uuidv7() },
          { entityType: 'contact', key, label: key, type, permission: null, filterable: true },
        ),
      );
    const recallDate = await field('recall_due', 'datetime');
    const visits = await field('visit_count', 'number');
    // "remind the patient one day before their recall date, whenever the recall date is set or changed"
    await publish(fx, 'recall', 'contact.field_changed', {
      triggerFilter: { changedField: catalogueId(recallDate) },
      steps: [
        { id: 'wait', type: 'wait_anchor', anchor: catalogueId(recallDate) as never, offsetMs: -DAY },
        { id: 'send', type: 'action', action: 'send_message' },
      ],
    } as WorkflowDefinition);
    const contact = await t.db.withTenant(fx.tenant.tenantId, (tx) =>
      createContact(contactCtx(fx, tx), { name: 'Recall Peregrine', locationId: fx.location }),
    );
    /** one real update command writing these custom values */
    const write = (changes: [FieldDefinition, unknown][]) =>
      t.db.withTenant(fx.tenant.tenantId, async (tx) => {
        await updateContact(contactCtx(fx, tx), contact.id, {
          custom: {
            changes: Object.fromEntries(changes.map(([d, v]) => [d.id, v])),
            grants: new Grants([{ permission: 'locations.view', scope: { type: 'tenant' } }]),
            catalogue: await catalogueFor(tx, catalogue, 'contact'),
          },
        });
      });
    const fieldEvents = () =>
      t.db.withTenant(fx.tenant.tenantId, ({ db }) =>
        db
          .selectFrom('platform.business_event')
          .select('id')
          .where('entity_id', '=', contact.id)
          .where('type', '=', 'contact.field_changed')
          .execute(),
      );

    // (a) a different field on the same contact: the event IS published, and the filtered workflow starts no run at all
    await write([[visits, 3]]);
    await drain();
    expect(await fieldEvents()).toHaveLength(1);
    expect(await runRows(fx)).toEqual([]);

    // (b) the recall date is set: a run starts and waits for the date minus a day, not now
    const first = ahead(12);
    await write([[recallDate, first.toISOString()]]);
    const startedAt = clock.now();
    await drain();
    expect(await fieldEvents()).toHaveLength(2);
    const [run, ...rest] = await runRows(fx);
    expect(rest).toHaveLength(0);
    expect(run?.state).toBe('waiting');
    expect(new Date(run?.anchor_value as Date).toISOString()).toBe(first.toISOString());
    expect(await pendingTimers(fx, run?.id as string)).toEqual([plus(first, -DAY).toISOString()]);
    expect(clock.now()).toEqual(startedAt);
    expect(deliveredFor(contact.id)).toHaveLength(0);

    // (c) the date is moved EARLIER before the wait fires: the sleeping wait follows it (the timer alone would only
    // have looked again at the old, later time)
    const second = ahead(7);
    await write([[recallDate, second.toISOString()]]);
    await drain();
    const [again, ...more] = await runRows(fx);
    expect(more).toHaveLength(0); // the same run, re-anchored; no second run
    expect(again?.id).toBe(run?.id);
    expect(new Date(again?.anchor_value as Date).toISOString()).toBe(second.toISOString());
    expect(await pendingTimers(fx, run?.id as string)).toEqual([plus(second, -DAY).toISOString()]);
    await advanceTo(plus(second, -DAY - MIN));
    expect(deliveredFor(contact.id)).toHaveLength(0);
    await advanceTo(plus(second, -DAY + MIN));
    const sent = deliveredFor(contact.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(second.toISOString());
    // the old time passes: nothing more
    await advanceTo(plus(first, -DAY + MIN));
    expect(deliveredFor(contact.id)).toHaveLength(1);
    expect((await runRows(fx)).map((r) => r.state)).toEqual(['completed']);
  });

  it('M9-03: a booking cancelled before its booking.created event is consumed exits at once, with no wait scheduled', async () => {
    const fx = await fixture('fast-path-exit');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const start = ahead(5);
    const b = await book(fx, start);
    await inTenant(fx, (tx) =>
      cancelBooking(tx, { clock, events: events() }, { bookingId: b, reason: 'patient asked' }),
    );
    const before = clock.now().getTime();
    await drain(); // the booking.created event is consumed now; the clock does NOT move
    expect(clock.now().getTime()).toBe(before);
    const [run, ...rest] = await runRows(fx);
    expect(rest).toHaveLength(0);
    // exited at start, not merely asleep until a wake-up that would find the booking cancelled
    expect(run).toMatchObject({ state: 'exited', reason: 'guard_failed' });
    expect(await pendingTimers(fx, run?.id as string)).toEqual([]);
    expect(deliveredFor(b)).toHaveLength(0);
    await advanceTo(plus(start, -DAY + MIN));
    expect(deliveredFor(b)).toHaveLength(0);
    expect((await runRows(fx)).map((r) => r.state)).toEqual(['exited']);
  });
});
