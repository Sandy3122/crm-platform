// M9-03 (A4 gap a, part 3): a run started by `booking.created` judges its trigger's exit guards (`booking_active`,
// `not_rebooked`) AT START, so a booking cancelled or rebooked between the trigger and the run's first wait ends the run
// at once, instead of sleeping to the first wake-up (which for a reminder is days away) and only noticing then.
//
// The gap is made real the way production makes it: the booking changes while its `booking.created` event is still
// waiting in the queue (a lagging consumer), and the event is consumed afterwards. The clock never moves in the
// fast-path tests, so "caught at start" cannot be mistaken for "caught at wake-up".
//
// Closes: a booking cancelled (or rebooked) before its run starts never schedules a wait; an active booking runs
// exactly as before; no other trigger is touched. Does NOT cover: the exit location inside the engine (start of the
// run or top of the timer), a trigger that is not `booking.created`, or the A4 proof file itself (M9-06 extends it).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActionExecutor,
  createWorkflowEngine,
  publishWorkflow,
  WORKFLOW_TIMER_KIND,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import {
  type BookingEvents,
  cancelBooking,
  createBooking,
  linkRebooking,
} from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);

// The triggers carry the same guards production declares (src/app/workflow-triggers.ts), not the `record_state` label
// the older fixtures use: that label is filtered out of the guard list, so it would test nothing here.
const automation = new AutomationRegistry();
automation.registerTrigger({
  name: 'booking_created',
  module: 'scheduling',
  eventType: 'booking.created',
  entityType: 'booking',
  guards: ['booking_active', 'not_rebooked'],
  expiry: { dropAfterMs: 90 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
automation.registerTrigger({
  name: 'booking_cancelled',
  module: 'scheduling',
  eventType: 'booking.cancelled',
  entityType: 'booking',
  // as in production: this trigger is about a visit that is no longer active, so `booking_active` is NOT a guard
  guards: ['not_rebooked'],
  expiry: { dropAfterMs: 14 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'skip',
});
// A trigger of ANOTHER type that declares the same two guards. If the fast path were applied to every trigger that
// declares them, this one would change behaviour. `start` so the late-event rule never hides the run.
automation.registerTrigger({
  name: 'booking_confirmed',
  module: 'scheduling',
  eventType: 'booking.confirmed',
  entityType: 'booking',
  guards: ['booking_active', 'not_rebooked'],
  expiry: { dropAfterMs: 90 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
automation.registerAction({
  name: 'send_reminder',
  module: 'scheduling',
  kind: 'send_message',
  guards: ['record_state'],
  expiry: { dropAfterMs: DAY },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'scheduling',
  pool: 'b',
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  emits: [],
  noEmitReason: 'a test fixture that sends nothing real',
});

const delivered = new Map<string, string>(); // key -> entity id
const executor: ActionExecutor = async (_tx, req) => {
  if (req.action !== 'send_message') throw new Error(`no test double for ${req.action}`);
  delivered.set(req.key, req.run.entityId);
};
const sentFor = (entityId: string) => [...delivered].filter(([, e]) => e === entityId).map(([k]) => k);

let t: TestDb;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  createWorkflowEngine({ clock, registry, bus, automation, executor });
});
afterAll(async () => {
  await t?.dispose();
});

// ---- helpers ----------------------------------------------------------------------------------------------------------

interface Fx {
  tenant: Tenant;
  location: string;
  service: string;
  admin: Actor;
}

async function fixture(name: string): Promise<Fx> {
  const tenant = await makeTenant(t.db, `FastPath ${name}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `fast-path-${++seq}.example@example.invalid`,
  });
  const admin: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, admin, ['workflows.publish']);
  const { location, service } = await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const l = await db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const s = await db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { location: l.id, service: s.id };
  });
  return { tenant, location, service, admin };
}

const inTenant = <T>(fx: Fx, fn: (tx: TenantTx, access: ReturnType<typeof createAccess>) => Promise<T>) =>
  t.db.withTenant(fx.tenant.tenantId, (tx) =>
    fn(tx, createAccess({ tx, catalogue, actor: fx.admin, clock })),
  );
const events = (): BookingEvents => ({ bus, origin: 'user', correlationId: uuidv7() });

// fixed dates: the clock does not move in the fast-path tests, and a visit a week away leaves a wake-up days off
const BASE = clock.now().getTime();
const at = (days: number, hour = 10) => {
  const d = new Date(BASE + days * DAY);
  d.setUTCHours(hour, 0, 0, 0);
  return d;
};

async function book(fx: Fx, startsAt: Date): Promise<string> {
  const resource = await t.db.withTenant(
    fx.tenant.tenantId,
    async ({ db }) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ location_id: fx.location, name: `Chair ${++seq}` })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  return inTenant(
    fx,
    async (tx, access) =>
      (
        await createBooking(
          tx,
          { clock, access, events: events() },
          { locationId: fx.location, serviceId: fx.service, startsAt, resourceIds: [resource] },
        )
      ).id,
  );
}
const cancel = (fx: Fx, bookingId: string) =>
  inTenant(fx, (tx) => cancelBooking(tx, { clock, events: events() }, { bookingId, reason: 'asked' }));

const publish = (fx: Fx, name: string, triggerEvent: string, definition: WorkflowDefinition) =>
  inTenant(fx, (tx, access) =>
    publishWorkflow(
      tx,
      { clock, access, automation, actor: fx.admin, correlationId: uuidv7() },
      { name, triggerEvent, definition, allowChained: false },
    ),
  );

const pool = () =>
  new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'fast-path', concurrency: 4 });
async function drain(): Promise<void> {
  for (let i = 0; i < 200; i++) if ((await pool().runOnce()).length === 0) return;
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
      .select(['r.id', 'w.name as workflow', 'r.state', 'r.reason', 'r.entity_id'])
      .orderBy('r.created_at')
      .orderBy('r.id')
      .execute(),
  );
/** A timer still to fire for this run: a wait that was scheduled. `not_before` says when it would wake the run. */
const pendingTimers = (fx: Fx, runId: string) =>
  t.db.withTenant(fx.tenant.tenantId, async (tx) =>
    (
      await sql<{ not_before: Date }>`
        select not_before from platform.work_item
         where kind = ${WORKFLOW_TIMER_KIND} and ref_id = ${runId} and state in ('ready', 'claimed')`.execute(
        tx.db,
      )
    ).rows.map((r) => new Date(r.not_before)),
  );
const stepLines = (fx: Fx, runId: string) =>
  t.db.withTenant(fx.tenant.tenantId, async (tx) =>
    (
      await sql<{ step_id: string; outcome_code: string }>`
        select step_id, outcome_code from platform.workflow_run_step where run_id = ${runId} order by id`.execute(
        tx.db,
      )
    ).rows.map((r) => `${r.step_id}:${r.outcome_code}`),
  );

/** A reminder a day before the visit: its first step is a wait, so a gap before it is what the fast path closes. */
const reminder: WorkflowDefinition = {
  steps: [
    { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -DAY },
    { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'] },
  ],
};
const sendNow: WorkflowDefinition = {
  steps: [{ id: 'send', type: 'action', action: 'send_message' }],
};

// ---- the criterion: a booking changed before its run starts never schedules a wait -------------------------------------

describe('M9-03 fast-path exit on booking.created', () => {
  it('a booking cancelled before its run starts exits at once and never schedules a wait', async () => {
    const fx = await fixture('cancelled-at-start');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(7));
    await cancel(fx, b); // the booking.created event has not been consumed yet
    const before = clock.now().getTime();
    await drain(); // the event is consumed now; the clock does NOT move
    expect(clock.now().getTime()).toBe(before);

    const [run, ...rest] = await runsOf(fx);
    expect(rest).toHaveLength(0);
    // the same exit a guard that fails at wake-up records today (`booking_active` has no code of its own)
    expect(run).toMatchObject({ state: 'exited', reason: 'guard_failed', entity_id: b });
    expect(await pendingTimers(fx, run?.id as string)).toEqual([]); // no wake-up days away, no wait scheduled
    expect(await stepLines(fx, run?.id as string)).not.toContain('wait:wait_over');
    expect(sentFor(b)).toHaveLength(0);
    // and nothing is left to find it later: the visit's reminder time passes and nothing happens
    await advanceTo(new Date(at(7).getTime() - DAY + MIN));
    expect(sentFor(b)).toHaveLength(0);
    expect((await runsOf(fx)).map((r) => r.state)).toEqual(['exited']);
  });

  it('a booking that was rebooked before its run starts exits at once too', async () => {
    const fx = await fixture('rebooked-at-start');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const old = await book(fx, at(8));
    const moved = await book(fx, at(9));
    // an external move: the old booking is cancelled and linked to the new one before either created-event is consumed
    await cancel(fx, old);
    await inTenant(fx, (tx) =>
      linkRebooking(tx, { clock, events: events() }, { cancelledBookingId: old, newBookingId: moved }),
    );
    await drain();

    const runs = await runsOf(fx);
    const ofOld = runs.find((r) => r.entity_id === old);
    const ofNew = runs.find((r) => r.entity_id === moved);
    // the old booking is both cancelled and rebooked; `booking_active` is the first guard, so the code is the same one a
    // wake-up check gives. `rebooked` is the other existing code and is accepted rather than invented anew.
    expect(ofOld).toMatchObject({ state: 'exited' });
    expect(['guard_failed', 'rebooked']).toContain(ofOld?.reason);
    expect(await pendingTimers(fx, ofOld?.id as string)).toEqual([]);
    expect(sentFor(old)).toHaveLength(0);
    // the booking it moved to is live: its run waits for its own reminder time, with a timer, untouched
    expect(ofNew).toMatchObject({ state: 'waiting' });
    expect(await pendingTimers(fx, ofNew?.id as string)).toEqual([new Date(at(9).getTime() - DAY)]);
  });

  it('the exit uses the trigger own guards: a booking.cancelled workflow on the same cancelled booking still runs', async () => {
    // negative case: a blanket "is the booking active?" at start would also kill this run, and the clinic would never
    // send the cancellation notice the workflow exists for (that trigger deliberately omits `booking_active`)
    const fx = await fixture('trigger-own-guards');
    await publish(fx, 'reminder', 'booking.created', reminder);
    await publish(fx, 'cancel-notice', 'booking.cancelled', sendNow);
    const b = await book(fx, at(10));
    await cancel(fx, b);
    await drain();

    const byName = Object.fromEntries((await runsOf(fx)).map((r) => [r.workflow, r]));
    expect(byName.reminder).toMatchObject({ state: 'exited', reason: 'guard_failed' });
    expect(byName['cancel-notice']).toMatchObject({ state: 'completed' });
    expect(sentFor(b)).toHaveLength(1); // the notice, once; the reminder sent nothing
  });
});

// ---- regressions: what must not change ---------------------------------------------------------------------------------

describe('M9-03 what the fast path leaves alone', () => {
  it('an active booking starts its run and schedules its wait exactly as before, then sends once', async () => {
    const fx = await fixture('active-unchanged');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(11));
    await drain();

    const [run, ...rest] = await runsOf(fx);
    expect(rest).toHaveLength(0);
    expect(run).toMatchObject({ state: 'waiting', reason: null, entity_id: b });
    expect(await pendingTimers(fx, run?.id as string)).toEqual([new Date(at(11).getTime() - DAY)]);
    expect(sentFor(b)).toHaveLength(0);

    await advanceTo(new Date(at(11).getTime() - DAY - MIN)); // a minute too early: still asleep
    expect(sentFor(b)).toHaveLength(0);
    await advanceTo(new Date(at(11).getTime() - DAY + MIN));
    expect(sentFor(b)).toHaveLength(1);
    expect((await runsOf(fx)).map((r) => r.state)).toEqual(['completed']);
  });

  it('a booking cancelled AFTER its run started is still caught at wake-up, as before', async () => {
    const fx = await fixture('cancelled-later');
    await publish(fx, 'reminder', 'booking.created', reminder);
    const b = await book(fx, at(12));
    await drain(); // the run starts on a live booking and goes to sleep
    await cancel(fx, b);
    await drain();
    await advanceTo(new Date(at(12).getTime() - DAY + MIN));
    expect(sentFor(b)).toHaveLength(0);
    expect(await runsOf(fx)).toMatchObject([{ state: 'exited', reason: 'guard_failed' }]);
  });

  it('a trigger of another type is not fast-pathed: its guards are still judged at wake-up', async () => {
    const fx = await fixture('other-trigger');
    await publish(fx, 'on-confirm', 'booking.confirmed', reminder);
    const b = await book(fx, at(13));
    await cancel(fx, b);
    // an event about the booking of a type that is not `booking.created`, consumed after the cancel
    await t.db.withTenant(fx.tenant.tenantId, (tx) =>
      bus.emit(tx, {
        type: 'booking.confirmed',
        origin: 'user',
        entityType: 'booking',
        entityId: b,
        entityVersion: 3,
        correlationId: uuidv7(),
      }),
    );
    await drain(); // the clock does not move: only a start-time check could have ended this run

    const [run] = await runsOf(fx);
    expect(run).toMatchObject({ state: 'waiting', reason: null });
    expect(await pendingTimers(fx, run?.id as string)).toEqual([new Date(at(13).getTime() - DAY)]);
    // the existing wake-up check still ends it, with nothing sent
    await advanceTo(new Date(at(13).getTime() - DAY + MIN));
    expect(sentFor(b)).toHaveLength(0);
    expect(await runsOf(fx)).toMatchObject([{ state: 'exited', reason: 'guard_failed' }]);
  });

  it('one tenant cancelled booking exits at once while another tenant live booking, drained together, keeps its wait', async () => {
    // isolation: the exit is per run and per tenant, and tenant B's own data is visible (so this cannot pass by seeing
    // nothing)
    const a = await fixture('tenant-a');
    const b = await fixture('tenant-b');
    await publish(a, 'reminder', 'booking.created', reminder);
    await publish(b, 'reminder', 'booking.created', reminder);
    const bookingA = await book(a, at(14));
    const bookingB = await book(b, at(14));
    await cancel(a, bookingA);
    await drain();

    const [runA] = await runsOf(a);
    const [runB] = await runsOf(b);
    expect(runA).toMatchObject({ state: 'exited', reason: 'guard_failed', entity_id: bookingA });
    expect(await pendingTimers(a, runA?.id as string)).toEqual([]);
    expect(runB).toMatchObject({ state: 'waiting', entity_id: bookingB });
    expect(await pendingTimers(b, runB?.id as string)).toEqual([new Date(at(14).getTime() - DAY)]);
  });
});
