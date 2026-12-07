// M6-04d (PADR-051 `05d` 97-100): a wait anchored on the visit's END, a fixed wait, and a wait until an event about
// the same record with a timeout. Patient-message code: a message never goes out twice, late, or for a moved visit.
// The clock starts years BEFORE the database's own time and the last test moves it years AFTER it: the engine must
// order an event against a wait on one time source, never the platform clock against `business_event.created_at`.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActionExecutor,
  createWorkflowEngine,
  publishWorkflow,
  type Step,
  validateDefinition,
  WORKFLOW_EVENT_KIND,
  WORKFLOW_TIMER_KIND,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { archiveWorkflow, pauseWorkflow, resumeWorkflow } from '../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { type BookingEvents, createBooking, rescheduleBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import type { ProblemError } from '../src/platform/http/problems.ts';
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
// years before any database clock this suite runs against; the last test jumps years after it
const clock = new TestClock('2021-03-01T06:00:00Z');
const FAR_FUTURE = new Date('2041-03-01T06:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);

const automation = new AutomationRegistry();
for (const [eventType, entityType] of [
  ['booking.created', 'booking'],
  ['booking.rescheduled', 'booking'],
  ['booking.confirmed', 'booking'],
  ['contact.created', 'contact'],
] as const)
  automation.registerTrigger({
    name: eventType,
    module: 'scheduling',
    eventType,
    entityType,
    guards: ['record_state'],
    expiry: { dropAfterMs: 30 * DAY },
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
// the Contact module's merge guard holds a step (it waits and looks again): the way a later step is held below. Since
// the M6-04 fix "hold a run only while a merge is open", the engine holds only when the guard's `waitFor` says the
// failure is temporary (an open proposal); without it a failed guard is final and the run exits. This stand-in models
// an open proposal, as the real guard in src/modules/contact/merge.ts answers it.
const merging = new Set<string>();
automation.registerGuard({
  name: 'contact_not_merging',
  module: 'contacts',
  check: async (_tx, entity) => !merging.has(entity.id),
  waitFor: async (_tx, entity) => merging.has(entity.id),
});

// the vendor dedupes on the key; `attempts` counts every time the engine called it
const delivered = new Map<string, string>(); // key -> entity id
const attempts: string[] = [];
const executor: ActionExecutor = async (_tx, req) => {
  attempts.push(req.key);
  if (req.action !== 'send_message') throw new Error(`no test double for ${req.action}`);
  delivered.set(req.key, req.run.entityId);
};

let t: TestDb;
let engine: ReturnType<typeof createWorkflowEngine>;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  engine = createWorkflowEngine({ clock, registry, bus, automation, executor });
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

async function fixture(name: string, permissions: string[] = []): Promise<Fx> {
  const tenant = await makeTenant(t.db, `Waits ${name}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `waits-${++seq}.example@example.invalid`,
  });
  const admin: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, admin, ['workflows.publish', ...permissions]);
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

async function book(fx: Fx, startsAt: Date): Promise<string> {
  const res = await t.db.withTenant(fx.tenant.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ location_id: fx.location, name: `Chair ${++seq}` })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
  return inTenant(
    fx,
    async (tx, access) =>
      (
        await createBooking(
          tx,
          { clock, access, events: events() },
          { locationId: fx.location, serviceId: fx.service, startsAt, resourceIds: [res] },
        )
      ).id,
  );
}

const publish = (
  fx: Fx,
  name: string,
  definition: WorkflowDefinition,
  trigger = 'booking.created',
  allowChained = false,
) =>
  inTenant(fx, (tx, access) =>
    publishWorkflow(
      tx,
      { clock, access, automation, actor: fx.admin, correlationId: uuidv7() },
      { name, triggerEvent: trigger, definition, allowChained },
    ),
  );

/** An event about the booking, as a module would emit it after a change to the record. */
const emit = (
  fx: Fx,
  bookingId: string,
  type = 'booking.confirmed',
  origin: 'user' | 'automation' = 'user',
  chainDepth = 1,
) =>
  t.db.withTenant(fx.tenant.tenantId, (tx) =>
    bus.emit(tx, {
      type,
      origin,
      entityType: 'booking',
      entityId: bookingId,
      entityVersion: 2,
      correlationId: uuidv7(),
      ...(origin === 'automation' ? { chainDepth } : {}),
    }),
  );

const pool = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'waits', concurrency: 4 });
async function drain(): Promise<void> {
  for (let i = 0; i < 200; i++) if ((await pool().runOnce()).length === 0) return;
  throw new Error('queue did not drain');
}
async function advance(ms: number): Promise<void> {
  clock.set(new Date(clock.now().getTime() + ms));
  await drain();
}
/** Days from now, at 10:00 UTC (a visit time a test can name). */
const visitIn = (days: number) => {
  const d = new Date(clock.now().getTime() + days * DAY);
  d.setUTCHours(10, 0, 0, 0);
  return d;
};

/** Hold an event back from the consumer (a lagging consumer), or let it through again. */
const holdEvent = (fx: Fx, eventId: string, until: Date) =>
  t.db.withTenant(fx.tenant.tenantId, (tx) =>
    sql`update platform.work_item set not_before = ${until}
         where kind = ${WORKFLOW_EVENT_KIND} and ref_id = ${eventId}`.execute(tx.db),
  );
const sentFor = (entityId: string) => [...delivered].filter(([, e]) => e === entityId).map(([k]) => k);
/** Every time the engine called the vendor for this run's step (a dedupe at the vendor would hide a second call). */
const attemptsFor = (runId: string, stepId: string) =>
  attempts.filter((k) => k.startsWith(`${runId}|${stepId}|`));
const runOf = (fx: Fx) =>
  t.db.withTenant(fx.tenant.tenantId, async ({ db }) =>
    db
      .selectFrom('platform.workflow_run')
      .select(['id', 'state', 'reason', 'step_index', 'chain_depth', 'deadline'])
      .orderBy('id')
      .executeTakeFirstOrThrow(),
  );
const linesOf = (fx: Fx, runId: string) =>
  t.db.withTenant(fx.tenant.tenantId, async (tx) =>
    (
      await sql<{ step_id: string; outcome_code: string }>`
        select step_id, outcome_code from platform.workflow_run_step where run_id = ${runId} order by id`.execute(
        tx.db,
      )
    ).rows.map((r) => `${r.step_id}:${r.outcome_code}`),
  );
const stillValid = (fx: Fx, key: string) =>
  t.db.withTenant(fx.tenant.tenantId, (tx) => engine.stepStillValid(tx, key));

const waitForConfirm = (onTimeout: 'continue' | 'exit', timeoutMs = 2 * HOUR): WorkflowDefinition => ({
  steps: [
    { id: 'confirm', type: 'wait_event', event: 'booking.confirmed', timeoutMs, onTimeout },
    { id: 'send', type: 'action', action: 'send_message' },
  ],
});

// ---- the anchor `booking.ends_at` -------------------------------------------------------------------------------------

describe('a wait anchored on the end of the visit', () => {
  const followUp: WorkflowDefinition = {
    steps: [
      { id: 'after', type: 'wait_anchor', anchor: 'booking.ends_at', offsetMs: 2 * HOUR },
      { id: 'send', type: 'action', action: 'send_message' },
    ],
  };

  it('moves with a reschedule and never sends at the old time', async () => {
    const fx = await fixture('ends-at-moves');
    await publish(fx, 'follow-up', followUp);
    const b = await book(fx, visitIn(5));
    await drain();
    const oldEnd = new Date(visitIn(5).getTime() + 30 * MIN);
    const newEnd = new Date(visitIn(7).getTime() + 30 * MIN);
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: visitIn(7) }),
    );
    await drain();
    clock.set(new Date(oldEnd.getTime() + 2 * HOUR + MIN)); // the old follow-up time passes
    await drain();
    expect(sentFor(b)).toHaveLength(0);
    clock.set(new Date(newEnd.getTime() + 2 * HOUR + MIN));
    await drain();
    const sent = sentFor(b);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(newEnd.toISOString()); // the key carries the END of the visit, as moved
    expect((await runOf(fx)).state).toBe('completed');
  });

  it('a send whose visit end moved after the step acted is no longer valid (stale execution key)', async () => {
    const fx = await fixture('ends-at-stale');
    await publish(fx, 'follow-up', followUp);
    const b = await book(fx, visitIn(3));
    await drain();
    clock.set(new Date(visitIn(3).getTime() + 30 * MIN + 2 * HOUR + MIN));
    await drain();
    const [key] = sentFor(b);
    expect(key).toBeDefined();
    expect(await stillValid(fx, key as string)).toBe(true); // compared with ends_at, not starts_at
    await inTenant(fx, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: visitIn(9) }),
    );
    expect(await stillValid(fx, key as string)).toBe('visit_moved');
  });
});

// ---- the fixed wait ---------------------------------------------------------------------------------------------------

describe('a fixed wait', () => {
  it('sends once after the duration, and a re-delivered timer does not restart the wait', async () => {
    const fx = await fixture('fixed');
    await publish(fx, 'later', {
      steps: [
        { id: 'pause', type: 'wait', durationMs: 3 * HOUR },
        { id: 'send', type: 'action', action: 'send_message' },
      ],
    });
    const b = await book(fx, visitIn(10));
    await drain();
    const reached = clock.now().getTime();
    await advance(2 * HOUR);
    // a second timer for the same run arrives (a re-delivery, a reschedule race): it must not count from now
    const waiting = await runOf(fx);
    await t.db.withTenant(fx.tenant.tenantId, (tx) =>
      sql`update platform.work_item set not_before = ${clock.now()}
           where kind = ${WORKFLOW_TIMER_KIND} and ref_id = ${waiting.id} and state = 'ready'`.execute(tx.db),
    );
    await drain();
    expect(sentFor(b)).toHaveLength(0);
    clock.set(new Date(reached + 3 * HOUR + MIN)); // three hours after the step was FIRST reached
    await drain();
    const sent = sentFor(b);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(new Date(reached).toISOString()); // the wait's start, the same at every wake-up
    // the fixed wait's key is not a visit time: the send is still valid (change 3)
    expect(await stillValid(fx, sent[0] as string)).toBe(true);
    await advance(DAY);
    expect(sentFor(b)).toHaveLength(1);
    expect((await runOf(fx)).state).toBe('completed');
  });

  it('never lengthens the deadline of a reminder before the visit: a send that would fall after the start is dropped', async () => {
    const fx = await fixture('fixed-after-anchor');
    await publish(fx, 'reminder-then-more', {
      steps: [
        { id: 'before', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -HOUR },
        { id: 'first', type: 'action', action: 'send_message' },
        { id: 'pause', type: 'wait', durationMs: 2 * HOUR },
        { id: 'second', type: 'action', action: 'send_message' },
      ],
    });
    const start = visitIn(4);
    const b = await book(fx, start);
    await drain();
    clock.set(new Date(start.getTime() - HOUR + MIN));
    await drain();
    expect(sentFor(b)).toHaveLength(1); // the reminder an hour before
    clock.set(new Date(start.getTime() + HOUR + 2 * MIN)); // the second step's time is after the visit started
    await drain();
    expect(sentFor(b)).toHaveLength(1);
    expect(await runOf(fx)).toMatchObject({ state: 'dropped', reason: 'expired' });
  });
});

// ---- wait until an event ----------------------------------------------------------------------------------------------

describe('wait until an event about the same record', () => {
  it('goes on once when the event arrives; a second event does nothing', async () => {
    const fx = await fixture('event-arrives');
    await publish(fx, 'on-confirm', waitForConfirm('exit'));
    const b = await book(fx, visitIn(6));
    await drain();
    await advance(10 * MIN);
    await emit(fx, b);
    await drain();
    expect(sentFor(b)).toHaveLength(1);
    expect(sentFor(b)[0]).toMatch(/\|send\|-$/);
    await emit(fx, b);
    await drain();
    await advance(3 * HOUR); // past the timeout too
    expect(sentFor(b)).toHaveLength(1);
    const run = await runOf(fx);
    expect(run.state).toBe('completed');
    expect(await linesOf(fx, run.id)).toEqual([
      'confirm:wait_started',
      'confirm:event_received',
      'send:done',
    ]);
  });

  it('on timeout with exit: the run ends and nothing is sent', async () => {
    const fx = await fixture('timeout-exit');
    await publish(fx, 'on-confirm', waitForConfirm('exit'));
    const b = await book(fx, visitIn(6));
    await drain();
    await advance(2 * HOUR + MIN);
    expect(sentFor(b)).toHaveLength(0);
    expect(await runOf(fx)).toMatchObject({ state: 'exited', reason: 'wait_timeout' });
  });

  it('on timeout with continue: the run goes on and sends once', async () => {
    const fx = await fixture('timeout-continue');
    await publish(fx, 'on-confirm', waitForConfirm('continue'));
    const b = await book(fx, visitIn(6));
    await drain();
    await advance(2 * HOUR + MIN);
    expect(sentFor(b)).toHaveLength(1);
    const run = await runOf(fx);
    expect(run.state).toBe('completed');
    expect(await linesOf(fx, run.id)).toEqual(['confirm:wait_started', 'confirm:wait_timeout', 'send:done']);
  });

  it('change 1: timeout-continue, a later step held, then the late event arrives: nothing is sent twice', async () => {
    const fx = await fixture('no-double-send');
    await publish(fx, 'on-confirm', {
      steps: [
        {
          id: 'confirm',
          type: 'wait_event',
          event: 'booking.confirmed',
          timeoutMs: HOUR,
          onTimeout: 'continue',
        },
        { id: 'first', type: 'action', action: 'send_message' },
        { id: 'second', type: 'action', action: 'send_message', guards: ['contact_not_merging'] },
      ],
    });
    const b = await book(fx, visitIn(6));
    await drain();
    merging.add(b); // the second step will be held
    await advance(HOUR + MIN);
    expect(sentFor(b).filter((k) => k.includes('|first|'))).toHaveLength(1);
    expect(sentFor(b).filter((k) => k.includes('|second|'))).toHaveLength(0);
    // the timeout passed the wait in its own transaction: the held run is already on the step after it
    expect(await runOf(fx)).toMatchObject({ state: 'waiting', step_index: 1 });
    await emit(fx, b); // the event arrives after the timeout already moved the run on
    await drain();
    merging.delete(b);
    await advance(10 * MIN);
    expect(sentFor(b).filter((k) => k.includes('|first|'))).toHaveLength(1);
    expect(sentFor(b).filter((k) => k.includes('|second|'))).toHaveLength(1);
    // the first step's action was never called again: not once more to the vendor, not even deduped
    const run = await runOf(fx);
    expect(attemptsFor(run.id, 'first')).toHaveLength(1);
    expect(run.state).toBe('completed');
    expect(await linesOf(fx, run.id)).not.toContain('confirm:event_received');
  });

  it('an event from before the step was reached does not wake it', async () => {
    const fx = await fixture('event-before');
    await publish(fx, 'later-confirm', {
      steps: [
        { id: 'pause', type: 'wait', durationMs: HOUR },
        { id: 'confirm', type: 'wait_event', event: 'booking.confirmed', timeoutMs: HOUR, onTimeout: 'exit' },
        { id: 'send', type: 'action', action: 'send_message' },
      ],
    });
    const b = await book(fx, visitIn(6));
    await drain();
    // the event happens while the run is still in its first wait, but the consumer only sees it AFTER the run has
    // reached the event wait (a lagging consumer): it is older than the step and must not wake it
    const eventId = await emit(fx, b);
    await t.db.withTenant(fx.tenant.tenantId, (tx) =>
      sql`update platform.work_item set not_before = ${FAR_FUTURE}
           where kind = ${WORKFLOW_EVENT_KIND} and ref_id = ${eventId}`.execute(tx.db),
    );
    await advance(HOUR + MIN); // the run reaches the event wait; the clock here is years before the database's
    await t.db.withTenant(fx.tenant.tenantId, (tx) =>
      sql`update platform.work_item set not_before = ${clock.now()}
           where kind = ${WORKFLOW_EVENT_KIND} and ref_id = ${eventId}`.execute(tx.db),
    );
    await drain();
    expect(sentFor(b)).toHaveLength(0);
    let run = await runOf(fx);
    expect(run.state).toBe('waiting');
    await advance(HOUR + MIN);
    run = await runOf(fx);
    expect(run).toMatchObject({ state: 'exited', reason: 'wait_timeout' });
    expect(await linesOf(fx, run.id)).not.toContain('confirm:event_received');
  });

  it('an automation-made event wakes it only when the workflow allows chained events', async () => {
    const fx = await fixture('event-automation');
    await publish(fx, 'on-confirm', waitForConfirm('exit'));
    const b = await book(fx, visitIn(6));
    await drain();
    await emit(fx, b, 'booking.confirmed', 'automation');
    await drain();
    expect(sentFor(b)).toHaveLength(0);
    await advance(2 * HOUR + MIN);
    expect(await runOf(fx)).toMatchObject({ state: 'exited', reason: 'wait_timeout' });
  });

  it('a pause holds the event wait; resume goes on; nothing is sent while paused', async () => {
    const fx = await fixture('event-pause');
    const wf = await publish(fx, 'on-confirm', waitForConfirm('exit'));
    const b = await book(fx, visitIn(6));
    await drain();
    await inTenant(fx, (tx, access) =>
      pauseWorkflow(tx, { access, actor: fx.admin, correlationId: uuidv7() }, wf.id),
    );
    await emit(fx, b);
    await drain();
    expect(sentFor(b)).toHaveLength(0);
    expect((await runOf(fx)).state).toBe('waiting');
    await inTenant(fx, (tx, access) =>
      resumeWorkflow(
        tx,
        { access, actor: fx.admin, correlationId: uuidv7(), automation, clock, registry },
        wf.id,
      ),
    );
    await drain();
    expect(sentFor(b)).toHaveLength(1);
    expect((await runOf(fx)).state).toBe('completed');
  });

  it('archive ends the event wait; a later event sends nothing', async () => {
    const fx = await fixture('event-archive');
    const wf = await publish(fx, 'on-confirm', waitForConfirm('continue'));
    const b = await book(fx, visitIn(6));
    await drain();
    await inTenant(fx, (tx, access) =>
      archiveWorkflow(tx, { access, actor: fx.admin, correlationId: uuidv7(), clock }, wf.id),
    );
    await emit(fx, b);
    await drain();
    await advance(3 * HOUR);
    expect(sentFor(b)).toHaveLength(0);
    expect(await runOf(fx)).toMatchObject({ state: 'exited', reason: 'workflow_archived' });
  });

  it("isolation: another tenant's event about the same record id never wakes this tenant's run", async () => {
    const mine = await fixture('iso-mine');
    const other = await fixture('iso-other');
    await publish(mine, 'on-confirm', waitForConfirm('exit'));
    const b = await book(mine, visitIn(6));
    await drain();
    await emit(other, b); // the other tenant emits an event naming this tenant's booking id
    await drain();
    expect(sentFor(b)).toHaveLength(0);
    let run = await runOf(mine);
    expect(run.state).toBe('waiting');
    await advance(2 * HOUR + MIN);
    run = await runOf(mine);
    expect(run).toMatchObject({ state: 'exited', reason: 'wait_timeout' });
    expect(await linesOf(mine, run.id)).not.toContain('confirm:event_received');
  });
});

// ---- isolation review of M6-04d: what the first build missed -----------------------------------------------------------

describe('a visit moved earlier, a lagging consumer, a chained event', () => {
  const reminderThen = (wait: Step): WorkflowDefinition => ({
    steps: [
      { id: 'before', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -DAY },
      { id: 'first', type: 'action', action: 'send_message' },
      wait,
      { id: 'second', type: 'action', action: 'send_message' },
    ],
  });

  for (const [label, wait] of [
    [
      'an event wait, then the late event',
      {
        id: 'hold',
        type: 'wait_event',
        event: 'booking.confirmed',
        timeoutMs: 12 * HOUR,
        onTimeout: 'continue',
      },
    ],
    ['a fixed wait', { id: 'hold', type: 'wait', durationMs: 12 * HOUR }],
  ] as const)
    it(`finding 1: the visit moved EARLIER during ${label}: the step after it is dropped, never sent`, async () => {
      const fx = await fixture(`moved-earlier-${wait.type}`);
      await publish(fx, 'reminder-then-more', reminderThen(wait as Step));
      const start = visitIn(5);
      const b = await book(fx, start);
      await drain();
      clock.set(new Date(start.getTime() - DAY + MIN));
      await drain(); // the reminder goes; the run now sits in the wait
      expect(sentFor(b).filter((k) => k.includes('|first|'))).toHaveLength(1);
      const moved = new Date(start.getTime() - 22 * HOUR); // two hours from now
      await inTenant(fx, (tx) =>
        rescheduleBooking(tx, { clock, events: events() }, { bookingId: b, startsAt: moved }),
      );
      await drain();
      // the reschedule cut the run's deadline to the new start (never longer)
      expect(new Date((await runOf(fx)).deadline as Date).toISOString()).toBe(moved.toISOString());
      await advance(3 * HOUR); // the new visit has started
      if (wait.type === 'wait_event') {
        await emit(fx, b); // the event the run waited for arrives, before its own timeout
        await drain();
      } else await advance(10 * HOUR); // the fixed wait ends
      expect(sentFor(b).filter((k) => k.includes('|second|'))).toHaveLength(0);
      expect(await runOf(fx)).toMatchObject({ state: 'dropped', reason: 'expired' });
    });

  it('finding 3: an event committed but not yet consumed when the timeout fires takes the event path, once', async () => {
    const fx = await fixture('lagging-consumer');
    await publish(fx, 'on-confirm', waitForConfirm('exit', HOUR));
    const b = await book(fx, visitIn(6));
    await drain();
    await advance(10 * MIN);
    const eventId = await emit(fx, b);
    await holdEvent(fx, eventId, FAR_FUTURE); // the consumer lags behind
    await advance(HOUR); // the timeout fires first
    expect(sentFor(b)).toHaveLength(1);
    const run = await runOf(fx);
    expect(run.state).toBe('completed');
    expect(await linesOf(fx, run.id)).toEqual([
      'confirm:wait_started',
      'confirm:event_received',
      'send:done',
    ]);
    await holdEvent(fx, eventId, clock.now()); // the consumer catches up: nothing more
    await drain();
    expect(sentFor(b)).toHaveLength(1);
    expect(await linesOf(fx, run.id)).toEqual([
      'confirm:wait_started',
      'confirm:event_received',
      'send:done',
    ]);
  });

  it('re-review: a lagging timer never takes an event committed after the timeout (database clock); one inside still goes', async () => {
    // No consumer sees these events (no work item): only the late timer's own look can find them. The ids carry the
    // database time of the insert; `uuidv7(shift)` places one after the one-hour timeout and one inside it.
    for (const [shift, expected] of [
      ['2 hours', 0],
      ['30 minutes', 1],
    ] as const) {
      const fx = await fixture(`late-timer-${expected}`);
      await publish(fx, 'on-confirm', waitForConfirm('exit', HOUR));
      const b = await book(fx, visitIn(6));
      await drain();
      await t.db.withTenant(fx.tenant.tenantId, (tx) =>
        sql`insert into platform.business_event
              (id, type, origin, entity_type, entity_id, entity_version, correlation_id, chain_depth)
            values (uuidv7(${shift}::interval), 'booking.confirmed', 'user', 'booking', ${b}, 2, ${uuidv7()}, 0)`.execute(
          tx.db,
        ),
      );
      await advance(3 * HOUR); // the timer runs, late
      expect(sentFor(b)).toHaveLength(expected);
      const run = await runOf(fx);
      expect(run).toMatchObject(
        expected === 0 ? { state: 'exited', reason: 'wait_timeout' } : { state: 'completed' },
      );
      expect(await linesOf(fx, run.id)).toContain(
        expected === 0 ? 'confirm:wait_timeout' : 'confirm:event_received',
      );
    }
  });

  it('finding 4: a chained workflow woken by an automation event carries its chain depth on', async () => {
    const fx = await fixture('chain-depth', ['workflows.publish_chained']);
    await publish(fx, 'on-confirm', waitForConfirm('exit'), 'booking.created', true);
    const b = await book(fx, visitIn(6));
    await drain();
    expect((await runOf(fx)).chain_depth).toBe(0);
    await emit(fx, b, 'booking.confirmed', 'automation', 2);
    await drain();
    expect(sentFor(b)).toHaveLength(1);
    expect(await runOf(fx)).toMatchObject({ state: 'completed', chain_depth: 2 });
  });
});

// ---- the event and the timer race, as two concurrent transactions on PostgreSQL ---------------------------------------

describe('the event and the timer race (two concurrent transactions)', () => {
  /** Claims the event's work item and the run's timer in ONE round, so they run at the same time. */
  async function race(fx: Fx, b: string): Promise<void> {
    await emit(fx, b);
    const got = await pool().runOnce();
    expect(got.map((g) => g.kind).sort()).toEqual([WORKFLOW_EVENT_KIND, WORKFLOW_TIMER_KIND].sort());
    await drain();
  }

  it('at the timeout instant, an event already committed is not lost to the timeout: it wins once, every time', async () => {
    // The consumer refuses the event (its timeout has passed); the timer, running at the same time, finds the
    // committed event before giving up and takes the event path. With `exit` a lost event would send nothing.
    for (let i = 0; i < 5; i++) {
      const fx = await fixture(`race-timeout-${i}`);
      await publish(fx, 'on-confirm', waitForConfirm('exit', HOUR));
      const b = await book(fx, visitIn(6));
      await drain();
      clock.set(new Date(clock.now().getTime() + HOUR)); // the timeout is due now, and so is the event
      await race(fx, b);
      const run = await runOf(fx);
      const lines = await linesOf(fx, run.id);
      const outcomes = lines.filter((l) => l === 'confirm:event_received' || l === 'confirm:wait_timeout');
      expect(outcomes).toEqual(['confirm:event_received']);
      expect(sentFor(b)).toHaveLength(1);
      expect(run.state).toBe('completed');
    }
  }, 180_000); // five fixtures each: a loaded machine needs more than the default 30 s

  it('before the timeout, with the timer woken at the same moment, the event wins once and sends once', async () => {
    for (let i = 0; i < 5; i++) {
      const fx = await fixture(`race-event-${i}`);
      await publish(fx, 'on-confirm', waitForConfirm('exit', HOUR));
      const b = await book(fx, visitIn(6));
      await drain();
      await advance(30 * MIN);
      const run0 = await runOf(fx);
      // an extra wake-up of the run's timer, due at the same moment the event is consumed
      await t.db.withTenant(fx.tenant.tenantId, (tx) =>
        sql`update platform.work_item set not_before = ${clock.now()}
             where kind = ${WORKFLOW_TIMER_KIND} and ref_id = ${run0.id} and state = 'ready'`.execute(tx.db),
      );
      await race(fx, b);
      await advance(2 * HOUR);
      const run = await runOf(fx);
      const lines = await linesOf(fx, run.id);
      expect(lines.filter((l) => l === 'confirm:event_received')).toHaveLength(1);
      expect(lines).not.toContain('confirm:wait_timeout');
      expect(sentFor(b)).toHaveLength(1);
      expect(run.state).toBe('completed');
    }
  }, 180_000); // five fixtures each: a loaded machine needs more than the default 30 s
});

// ---- what a definition may say ----------------------------------------------------------------------------------------

describe('validateDefinition refuses', () => {
  const check = (steps: unknown[], trigger = 'booking.created') => {
    try {
      validateDefinition({ steps } as WorkflowDefinition, trigger, automation);
      return null;
    } catch (e) {
      return (e as ProblemError).extra?.errors?.[0];
    }
  };
  const send = { id: 'send', type: 'action', action: 'send_message' };

  it('an unknown anchor, a bad duration, an event of another record type and a bad onTimeout', () => {
    expect(
      check([{ id: 'w', type: 'wait_anchor', anchor: 'booking.attended_at', offsetMs: 0 }, send]),
    ).toEqual({
      field: 'steps.anchor',
      code: 'unknown',
    });
    // at most 60 days: the step lines a wait relies on are kept 90 days (isolation review, finding 2)
    for (const durationMs of [0, 59_999, 60 * DAY + 1, 61 * DAY, 366 * DAY, 1.5 * HOUR + 0.5, '3600000'])
      expect(check([{ id: 'w', type: 'wait', durationMs }, send])).toEqual({
        field: 'steps.duration_ms',
        code: 'invalid',
      });
    // a Contact event is not about the booking the run follows; an unregistered event no module emits
    for (const event of ['contact.created', 'booking.nothing'])
      expect(
        check([{ id: 'w', type: 'wait_event', event, timeoutMs: HOUR, onTimeout: 'exit' }, send]),
      ).toEqual({ field: 'steps.event', code: 'unknown' });
    expect(
      check([
        { id: 'w', type: 'wait_event', event: 'booking.confirmed', timeoutMs: HOUR, onTimeout: 'retry' },
        send,
      ]),
    ).toEqual({ field: 'steps.on_timeout', code: 'invalid' });
    expect(
      check([
        { id: 'w', type: 'wait_event', event: 'booking.confirmed', timeoutMs: 0, onTimeout: 'exit' },
        send,
      ]),
    ).toEqual({ field: 'steps.timeout_ms', code: 'invalid' });
    expect(
      check([
        { id: 'w', type: 'wait_event', event: 'booking.confirmed', timeoutMs: 61 * DAY, onTimeout: 'exit' },
        send,
      ]),
    ).toEqual({ field: 'steps.timeout_ms', code: 'invalid' });
    // and accepts the good ones, up to 60 days
    expect(check([{ id: 'w', type: 'wait', durationMs: 60 * DAY }, send])).toBeNull();
    expect(
      check([
        { id: 'w', type: 'wait_event', event: 'booking.confirmed', timeoutMs: 60 * DAY, onTimeout: 'exit' },
        send,
      ]),
    ).toBeNull();
    expect(
      check([{ id: 'w', type: 'wait_anchor', anchor: 'booking.ends_at', offsetMs: HOUR }, send]),
    ).toBeNull();
    expect(check([{ id: 'w', type: 'wait', durationMs: HOUR }, send])).toBeNull();
    expect(
      check([
        { id: 'w', type: 'wait_event', event: 'booking.confirmed', timeoutMs: HOUR, onTimeout: 'continue' },
        send,
      ]),
    ).toBeNull();
  });
});

// ---- one time source: the clock far AFTER the database's time (keep last: the test clock only moves forward) -------

describe('one time source (change 5)', () => {
  it('with the platform clock years after the database clock, an event after the step still wakes it', async () => {
    clock.set(FAR_FUTURE);
    const fx = await fixture('far-future');
    await publish(fx, 'on-confirm', waitForConfirm('exit'));
    const b = await book(fx, visitIn(6));
    await drain();
    await advance(10 * MIN);
    await emit(fx, b);
    await drain();
    expect(sentFor(b)).toHaveLength(1);
    const run = await runOf(fx);
    expect(await linesOf(fx, run.id)).toContain('confirm:event_received');
  });
});
