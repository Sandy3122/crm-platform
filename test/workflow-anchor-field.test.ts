// M9-01 (proof A4 gap a, part 1): a wait anchored on a DATE FIELD of the run's own record (docs/build/TASKS-M9.md).
// Criteria, each with its tests below:
//   1. a workflow anchored on a date field fires at the field's value (plus the offset), not when the run starts
//   2. changing the anchor field before the timer fires re-anchors the wait, later or earlier (same mechanism as a
//      booking reschedule: an event about the record, here `inquiry.field_changed`, moves the sleeping run's timer)
//   3. a null or unreadable anchor field BLOCKS the run with a named `blocked_*` reason: it never crashes and never
//      fires early or at a stale time
//   Isolation: another tenant's custom field is never readable as an anchor; the same test proves tenant B's own
//   field anchors fine, so it cannot pass by seeing nothing.
// The attended-time anchor `booking_attendee.attended_at` (a booking trigger only), each with its tests at the end:
//   4. a workflow anchored on it acts at the time the attendee was marked attended (plus the offset), never at the
//      visit's start time
//   5. a visit nobody attended blocks the run with `blocked_anchor_empty`; only an `attended` seat counts
//   6. in a group visit the LATEST attended seat is the anchor, read at the start and re-read when another seat is
//      marked attended while the run sleeps
//   7. it is refused at publish on a trigger that is not about a booking (never silently ignored)
//   Isolation: another tenant's seats are never read as the attended time, even for the same booking id.
//
// The contract these tests state (the builder may not change it without the criteria changing):
//   * a `wait_anchor` step's `anchor` may be a field catalogue id, `<entity>.cf_<32 hex>` (`catalogueId` in the fields
//     module, the same text a `field` condition uses), of a `datetime` field of the trigger's own record type; the
//     due time is the field's instant plus `offsetMs`;
//   * the value is read from the typed field index, so only a filterable (or unique) field can anchor;
//   * a field change tells the engine through the record's `<entity>.field_changed` event (the one the owning module
//     already publishes); the engine subscribes to it because a trigger for it is registered.
// Not covered here: the other attendee-status anchors (the task file names `checked_in_at` / `completed_at`, which are
// not columns of `booking_attendee`; only `attended_at` exists), an attendee put back after being attended (the
// seat state machine does not allow leaving `attended`), and a date-only (`date` type) field, whose instant needs
// a time-of-day and zone rule the plan does not state yet.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActionExecutor,
  createWorkflowEngine,
  publishWorkflow,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { createBooking, recordAttendance } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import {
  applyFieldValues,
  archiveFieldDefinition,
  catalogueFor,
  catalogueId,
  createFieldDefinition,
  type FieldDefinition,
} from '../src/platform/fields/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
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
const automation = new AutomationRegistry();

const START = 'm9.inquiry_event';
automation.registerTrigger({
  name: 'm9_inquiry_event',
  module: 'tests',
  eventType: START,
  entityType: 'inquiry',
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
// the event the Inquiry module publishes when a custom value really changed; here it only moves sleeping runs
automation.registerTrigger({
  name: 'm9_inquiry_field_changed',
  module: 'tests',
  eventType: 'inquiry.field_changed',
  entityType: 'inquiry',
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
// the visit triggers: a start event of a test's own, and the real attendance event (the one that also re-anchors a
// sleeping run when another seat is marked attended; it is heard because a trigger for it is registered)
const BOOKING_START = 'm9.booking_event';
automation.registerTrigger({
  name: 'm9_booking_event',
  module: 'tests',
  eventType: BOOKING_START,
  entityType: 'booking',
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
automation.registerTrigger({
  name: 'm9_attendance_attended',
  module: 'tests',
  eventType: 'attendance.attended',
  entityType: 'booking',
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
automation.registerAction({
  name: 'm9_assign',
  module: 'tests',
  kind: 'assign',
  guards: ['record_state'],
  expiry: { dropAfterMs: DAY },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'tests',
  pool: 'b',
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  emits: [],
  noEmitReason: 'a test fixture publishes no business event',
});

const acted: { workflowId: string; entityId: string; at: Date }[] = [];
const executor: ActionExecutor = async (_tx, req) => {
  acted.push({ workflowId: req.run.workflowId, entityId: req.run.entityId, at: clock.now() });
};
const actedFor = (entityId: string) => acted.filter((a) => a.entityId === entityId);

let t: TestDb;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  createWorkflowEngine({ clock, registry, bus, automation, executor });
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

// ---- helpers ----------------------------------------------------------------------------------------------------------

interface Fx {
  tenant: Tenant;
  publisher: Actor;
}
async function fixture(name: string): Promise<Fx> {
  const tenant = await makeTenant(t.db, `Anchor ${name}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `anchor-${++seq}.example@example.invalid`,
  });
  const publisher: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, publisher, ['workflows.publish', 'sensitive_data.view']);
  return { tenant, publisher };
}
const inTenant = <R>(fx: Fx, fn: (tx: TenantTx, access: ReturnType<typeof createAccess>) => Promise<R>) =>
  t.db.withTenant(fx.tenant.tenantId, (tx) =>
    fn(tx, createAccess({ tx, catalogue, actor: fx.publisher, clock })),
  );

const newDateField = (fx: Fx, key: string): Promise<FieldDefinition> =>
  inTenant(fx, (tx) =>
    createFieldDefinition(
      tx,
      clock,
      catalogue,
      { actorType: 'system', actorId: null, correlationId: uuidv7() },
      { entityType: 'inquiry', label: key, key, type: 'datetime', permission: null, filterable: true },
    ),
  );
/** Sets (an ISO instant) or clears (`null`) the field on a record, through the real fields module. */
const setField = (fx: Fx, def: FieldDefinition, recordId: string, value: string | null) =>
  inTenant(fx, async (tx, access) => {
    await applyFieldValues(tx, clock, {
      entityType: 'inquiry',
      recordId,
      current: {},
      changes: { [def.id]: value },
      grants: await access.grants(),
      catalogue: await catalogueFor(tx, catalogue, 'inquiry'),
    });
  });
const archiveField = (fx: Fx, def: FieldDefinition) =>
  t.db.withTenant(fx.tenant.tenantId, (tx) =>
    archiveFieldDefinition(
      tx,
      clock,
      { actorType: 'system', actorId: null, correlationId: uuidv7() },
      def.id,
    ),
  );

/** "Send a follow-up one hour after the date in the field." */
const followUpAfter = (def: FieldDefinition, offsetMs = HOUR): WorkflowDefinition => ({
  steps: [
    { id: 'wait', type: 'wait_anchor', anchor: catalogueId(def) as never, offsetMs },
    { id: 'act', type: 'action', action: 'assign' },
  ],
});
const publish = (fx: Fx, definition: WorkflowDefinition, triggerEvent: string = START) =>
  inTenant(fx, (tx, access) =>
    publishWorkflow(
      tx,
      { clock, access, automation, actor: fx.publisher, correlationId: uuidv7() },
      { name: `anchor-${uuidv7()}`, triggerEvent, definition },
    ),
  );
const refusedCode = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e) => (e instanceof ProblemError ? (e.extra?.errors?.[0]?.code ?? e.code) : 'other'),
  );

async function drain() {
  for (let i = 0; i < 60; i++) {
    const got = await new WorkerPool(t.db, registry, clock, {
      pool: 'b',
      workerId: 'm9',
      concurrency: 4,
    }).runOnce();
    if (got.length === 0) return;
  }
  throw new Error('queue did not drain');
}
async function advanceTo(at: Date) {
  clock.set(at);
  await drain();
}
const emit = async (fx: Fx, type: string, recordId: string, version: number, entityType = 'inquiry') => {
  await t.db.withTenant(fx.tenant.tenantId, (tx) =>
    bus.emit(tx, {
      type,
      origin: 'user',
      entityType,
      entityId: recordId,
      entityVersion: version,
      correlationId: uuidv7(),
    }),
  );
  await drain();
};
const startRun = (fx: Fx, recordId: string) => emit(fx, START, recordId, 1);
const fieldChanged = (fx: Fx, recordId: string) => emit(fx, 'inquiry.field_changed', recordId, 2);
const runOf = (fx: Fx, recordId: string) =>
  t.db.withTenant(fx.tenant.tenantId, async ({ db }) =>
    db
      .selectFrom('platform.workflow_run')
      .select(['state', 'reason'])
      .where('entity_id', '=', recordId)
      .executeTakeFirstOrThrow(),
  );
/** `days` from now at 10:00 UTC. */
const inDays = (days: number): Date => {
  const d = new Date(clock.now().getTime() + days * DAY);
  d.setUTCHours(10, 0, 0, 0);
  return d;
};
const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);

// ---- criterion 1 ------------------------------------------------------------------------------------------------------

describe('M9-01 a workflow anchored on a date field fires at the field value, not at the start', () => {
  it('sleeps from the start, does nothing before value + offset, acts once after it', async () => {
    const fx = await fixture('fires');
    const def = await newDateField(fx, 'follow_up_on');
    const rec = uuidv7();
    const value = inDays(3);
    await setField(fx, def, rec, value.toISOString());
    await publish(fx, followUpAfter(def));

    await startRun(fx, rec);
    // the run started now; the field says three days from now: it waits, it does not act at the start
    expect(await runOf(fx, rec)).toEqual({ state: 'waiting', reason: null });
    expect(actedFor(rec)).toHaveLength(0);

    await advanceTo(plus(value, HOUR - MIN)); // one minute before value + offset
    expect(actedFor(rec)).toHaveLength(0);
    expect((await runOf(fx, rec)).state).toBe('waiting');

    await advanceTo(plus(value, HOUR + MIN));
    expect(actedFor(rec)).toHaveLength(1);
    expect((await runOf(fx, rec)).state).toBe('completed');
    await advanceTo(plus(value, 10 * DAY)); // later wake-ups add nothing
    expect(actedFor(rec)).toHaveLength(1);
  });
});

// M9-02 criterion 2: the relative offset is symmetric. The same field, the same distance, before and after.
describe('M9-02 a wait relative to a date field is the same forward and backward from its value', () => {
  it('-2h acts two hours BEFORE the value and +2h two hours AFTER it, never at the value itself', async () => {
    const fx = await fixture('symmetric');
    const def = await newDateField(fx, 'visit_on');
    const rec = uuidv7();
    const value = inDays(4);
    await setField(fx, def, rec, value.toISOString());
    const before = await publish(fx, followUpAfter(def, -2 * HOUR));
    const after = await publish(fx, followUpAfter(def, 2 * HOUR));
    await startRun(fx, rec);
    const count = (id: string) => acted.filter((x) => x.workflowId === id && x.entityId === rec).length;

    await advanceTo(plus(value, -2 * HOUR - MIN));
    expect([count(before.id), count(after.id)]).toEqual([0, 0]);
    await advanceTo(plus(value, -2 * HOUR + MIN)); // the backward wait ends first
    expect([count(before.id), count(after.id)]).toEqual([1, 0]);
    expect(acted.find((x) => x.workflowId === before.id)?.at.getTime()).toBeLessThan(value.getTime());
    await advanceTo(plus(value, 2 * HOUR - MIN)); // the value itself passed: still only the backward one
    expect([count(before.id), count(after.id)]).toEqual([1, 0]);
    await advanceTo(plus(value, 2 * HOUR + MIN));
    expect([count(before.id), count(after.id)]).toEqual([1, 1]);
    await advanceTo(plus(value, 10 * DAY)); // nothing acts twice
    expect([count(before.id), count(after.id)]).toEqual([1, 1]);
  });
});

// ---- criterion 2 ------------------------------------------------------------------------------------------------------

describe('M9-01 changing the anchor field before the timer fires re-anchors the wait', () => {
  it('moved LATER: nothing at the old time, one action at the new one', async () => {
    const fx = await fixture('later');
    const def = await newDateField(fx, 'follow_up_later');
    const rec = uuidv7();
    const first = inDays(2);
    const second = inDays(5);
    await setField(fx, def, rec, first.toISOString());
    await publish(fx, followUpAfter(def));
    await startRun(fx, rec);

    await setField(fx, def, rec, second.toISOString());
    await fieldChanged(fx, rec);

    await advanceTo(plus(first, HOUR + MIN)); // the old time has passed
    expect(actedFor(rec)).toHaveLength(0);
    expect((await runOf(fx, rec)).state).toBe('waiting');
    await advanceTo(plus(second, HOUR + MIN));
    expect(actedFor(rec)).toHaveLength(1);
  });

  it('moved EARLIER: the action comes at the new, earlier time and only once', async () => {
    const fx = await fixture('earlier');
    const def = await newDateField(fx, 'follow_up_earlier');
    const rec = uuidv7();
    const first = inDays(6);
    const second = inDays(2);
    await setField(fx, def, rec, first.toISOString());
    await publish(fx, followUpAfter(def));
    await startRun(fx, rec);

    await setField(fx, def, rec, second.toISOString());
    await fieldChanged(fx, rec);

    await advanceTo(plus(second, HOUR - MIN));
    expect(actedFor(rec)).toHaveLength(0);
    await advanceTo(plus(second, HOUR + MIN));
    expect(actedFor(rec)).toHaveLength(1);
    await advanceTo(plus(first, DAY)); // the old, later time passes: no second action
    expect(actedFor(rec)).toHaveLength(1);
  });
});

// ---- criterion 3 ------------------------------------------------------------------------------------------------------

describe('M9-01 a null or unreadable anchor field blocks the run with a named reason', () => {
  const named = /^blocked_[a-z_]+$/;

  it('a record whose field was never set: blocked at once, nothing sent, not even much later', async () => {
    const fx = await fixture('null');
    const def = await newDateField(fx, 'never_set');
    const rec = uuidv7();
    await publish(fx, followUpAfter(def));

    await startRun(fx, rec);
    const run = await runOf(fx, rec);
    expect(run.state).toBe('blocked');
    expect(run.reason).toMatch(named);
    await advanceTo(plus(clock.now(), 40 * DAY));
    expect(actedFor(rec)).toHaveLength(0);
    expect((await runOf(fx, rec)).state).toBe('blocked');
  });

  it('a value cleared while the run sleeps: blocked, the old time never acts', async () => {
    const fx = await fixture('cleared');
    const def = await newDateField(fx, 'cleared_later');
    const rec = uuidv7();
    const value = inDays(3);
    await setField(fx, def, rec, value.toISOString());
    await publish(fx, followUpAfter(def));
    await startRun(fx, rec);
    expect((await runOf(fx, rec)).state).toBe('waiting');

    await setField(fx, def, rec, null);
    await fieldChanged(fx, rec);
    await advanceTo(plus(value, HOUR + 5 * MIN)); // past the time the cleared value used to give
    const run = await runOf(fx, rec);
    expect(run.state).toBe('blocked');
    expect(run.reason).toMatch(named);
    expect(actedFor(rec)).toHaveLength(0);
  });

  it('a field archived after publish: blocked as an unknown field, nothing sent', async () => {
    const fx = await fixture('archived');
    const def = await newDateField(fx, 'archived_after');
    const rec = uuidv7();
    await setField(fx, def, rec, inDays(2).toISOString());
    await publish(fx, followUpAfter(def));
    await archiveField(fx, def);

    await startRun(fx, rec);
    // the same code a `field` condition gives an archived field (conditions.ts): one word for "unreadable"
    expect(await runOf(fx, rec)).toEqual({ state: 'blocked', reason: 'blocked_unknown_field' });
    await advanceTo(plus(clock.now(), 10 * DAY));
    expect(actedFor(rec)).toHaveLength(0);
  });
});

// ---- isolation --------------------------------------------------------------------------------------------------------

describe("M9-01 another tenant's custom field is never readable as an anchor", () => {
  it("B cannot publish an anchor on A's field; B's own field anchors and fires on B's value for the same record id", async () => {
    const a = await fixture('iso-a');
    const b = await fixture('iso-b');
    const fieldA = await newDateField(a, 'iso_field_a');
    const fieldB = await newDateField(b, 'iso_field_b');
    const shared = uuidv7(); // the SAME record id in both tenants, with different values
    const valueA = inDays(2);
    const valueB = inDays(4);
    await setField(a, fieldA, shared, valueA.toISOString());
    await setField(b, fieldB, shared, valueB.toISOString());

    // B names A's field: refused like any unknown field (never "found but forbidden")
    expect(await refusedCode(publish(b, followUpAfter(fieldA)))).toBe('unknown_field');

    // the control: each tenant anchors on its own field and acts at its own value, from the same record id
    const wfA = await publish(a, followUpAfter(fieldA));
    const wfB = await publish(b, followUpAfter(fieldB));
    await startRun(a, shared);
    await startRun(b, shared);

    await advanceTo(plus(valueA, HOUR + MIN)); // A's time has passed, B's has not
    expect(acted.filter((x) => x.workflowId === wfA.id)).toHaveLength(1);
    expect(acted.filter((x) => x.workflowId === wfB.id)).toHaveLength(0);
    await advanceTo(plus(valueB, HOUR + MIN));
    expect(acted.filter((x) => x.workflowId === wfB.id)).toHaveLength(1);
    expect(acted.filter((x) => x.workflowId === wfA.id)).toHaveLength(1); // still exactly one
  });
});

// ---- the attended-time anchor `booking_attendee.attended_at` -----------------------------------------------------------

const ATTENDED = 'booking_attendee.attended_at' as const;
/** "Ask for a review two hours after the patient was marked attended." */
const afterAttended = (offsetMs = 2 * HOUR): WorkflowDefinition => ({
  steps: [
    { id: 'wait', type: 'wait_anchor', anchor: ATTENDED, offsetMs },
    { id: 'act', type: 'action', action: 'assign' },
  ],
});
const bookingEvents = () => ({ bus, origin: 'user' as const, correlationId: uuidv7() });

/** A visit with `seats` attendees (invented contact ids), starting `startsAt`, made through the real booking module. */
async function visitWithSeats(
  fx: Fx,
  startsAt: Date,
  seats: number,
): Promise<{ id: string; seats: string[] }> {
  const { location, service } = await t.db.withTenant(fx.tenant.tenantId, async ({ db }) => {
    const l = await db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const s = await db
      .insertInto('platform.booking_service')
      .values({ name: `Group ${++seq}`, duration_minutes: 30, group_capacity: 5 })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { location: l.id, service: s.id };
  });
  const resource = await t.db.withTenant(
    fx.tenant.tenantId,
    async ({ db }) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ location_id: location, name: `Chair ${++seq}` })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  const id = await inTenant(
    fx,
    async (tx, access) =>
      (
        await createBooking(
          tx,
          { clock, access, events: bookingEvents() },
          {
            locationId: location,
            serviceId: service,
            startsAt,
            resourceIds: [resource],
            contactIds: Array.from({ length: seats }, () => uuidv7()),
          },
        )
      ).id,
  );
  return { id, seats: await seatsOf(fx, id) };
}
const seatsOf = (fx: Fx, bookingId: string) =>
  t.db.withTenant(fx.tenant.tenantId, async (tx) =>
    (
      await sql<{ id: string }>`
        select id from platform.booking_attendee where booking_id = ${bookingId} order by id`.execute(tx.db)
    ).rows.map((r) => r.id),
  );
/** Marks one seat (`attended`, `no_show`, ...) at the platform clock's NOW, through the real command. */
const markSeat = (
  fx: Fx,
  bookingId: string,
  attendeeId: string,
  action: 'attended' | 'no_show' | 'confirm' = 'attended',
) =>
  inTenant(fx, (tx) =>
    recordAttendance(
      tx,
      { clock, sourceOf: () => ({ kind: 'scheduling' }), events: bookingEvents() },
      { bookingId, attendeeId, action },
    ),
  );
const bookingRunOf = (fx: Fx, bookingId: string) =>
  t.db.withTenant(fx.tenant.tenantId, async ({ db }) =>
    db
      .selectFrom('platform.workflow_run')
      .select(['state', 'reason', 'anchor_value'])
      .where('entity_id', '=', bookingId)
      .executeTakeFirstOrThrow(),
  );
/** The one refusal a publish gives: where and why (`accepted` when it was not refused). */
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => ({ field: 'accepted', code: 'accepted' }),
    (e) =>
      e instanceof ProblemError
        ? { field: e.extra?.errors?.[0]?.field ?? e.code, code: e.extra?.errors?.[0]?.code ?? e.code }
        : { field: 'other', code: 'other' },
  );

describe('M9-01 a workflow anchored on the attended time acts when the patient was marked attended', () => {
  it('acts once, at attended time + offset, not at the visit start + offset', async () => {
    const fx = await fixture('att-fires');
    const start = inDays(1);
    const visit = await visitWithSeats(fx, start, 1);
    const wf = await publish(fx, afterAttended(HOUR), 'attendance.attended');

    // the patient is marked attended twenty minutes after the visit began
    const attendedAt = plus(start, 20 * MIN);
    clock.set(attendedAt);
    await markSeat(fx, visit.id, visit.seats[0] as string);
    await drain();
    expect(await bookingRunOf(fx, visit.id)).toMatchObject({ state: 'waiting', reason: null });
    expect(new Date((await bookingRunOf(fx, visit.id)).anchor_value as Date).toISOString()).toBe(
      attendedAt.toISOString(),
    );

    // the visit start + offset has passed (it would send now if the anchor were the start): nothing
    await advanceTo(plus(start, HOUR + MIN));
    expect(acted.filter((a) => a.workflowId === wf.id)).toHaveLength(0);
    await advanceTo(plus(attendedAt, HOUR - MIN));
    expect(acted.filter((a) => a.workflowId === wf.id)).toHaveLength(0);

    await advanceTo(plus(attendedAt, HOUR + MIN));
    expect(acted.filter((a) => a.workflowId === wf.id)).toHaveLength(1);
    expect((await bookingRunOf(fx, visit.id)).state).toBe('completed');
    await advanceTo(plus(attendedAt, 10 * DAY)); // later wake-ups add nothing
    expect(acted.filter((a) => a.workflowId === wf.id)).toHaveLength(1);
  });
});

describe('M9-01 a visit nobody attended blocks the run with blocked_anchor_empty', () => {
  it('seats booked, confirmed or no_show only: blocked at once, nothing sent, not even much later', async () => {
    const fx = await fixture('att-empty');
    const visit = await visitWithSeats(fx, inDays(1), 3);
    const [noShow, confirmed] = [visit.seats[0] as string, visit.seats[1] as string];
    await markSeat(fx, visit.id, noShow, 'no_show'); // a seat that moved, but did not attend
    await markSeat(fx, visit.id, confirmed, 'confirm');
    const wf = await publish(fx, afterAttended(HOUR), BOOKING_START);

    await emit(fx, BOOKING_START, visit.id, 1, 'booking');
    expect(await bookingRunOf(fx, visit.id)).toMatchObject({
      state: 'blocked',
      reason: 'blocked_anchor_empty',
    });
    await advanceTo(plus(clock.now(), 40 * DAY));
    expect(acted.filter((a) => a.workflowId === wf.id)).toHaveLength(0);
    expect((await bookingRunOf(fx, visit.id)).state).toBe('blocked');
  });
});

describe('M9-01 in a group visit the attended anchor is the LATEST attended seat', () => {
  it('two seats attended before the run reads it: acts at the later seat + offset, not the earlier', async () => {
    const fx = await fixture('att-group-start');
    const visit = await visitWithSeats(fx, inDays(1), 2);
    const wf = await publish(fx, afterAttended(2 * HOUR), BOOKING_START);
    const first = plus(inDays(1), 10 * MIN);
    const second = plus(first, 30 * MIN);
    clock.set(first);
    await markSeat(fx, visit.id, visit.seats[0] as string);
    clock.set(second);
    await markSeat(fx, visit.id, visit.seats[1] as string);

    await emit(fx, BOOKING_START, visit.id, 1, 'booking');
    expect(new Date((await bookingRunOf(fx, visit.id)).anchor_value as Date).toISOString()).toBe(
      second.toISOString(),
    );
    await advanceTo(plus(first, 2 * HOUR + MIN)); // the earlier seat's time + offset: nothing
    expect(acted.filter((a) => a.workflowId === wf.id)).toHaveLength(0);
    await advanceTo(plus(second, 2 * HOUR + MIN));
    expect(acted.filter((a) => a.workflowId === wf.id)).toHaveLength(1);
  });

  it('a second seat marked attended while the run sleeps moves the wait later, and it acts once', async () => {
    const fx = await fixture('att-group-moves');
    const visit = await visitWithSeats(fx, inDays(1), 2);
    const wf = await publish(fx, afterAttended(2 * HOUR), 'attendance.attended');
    const first = plus(inDays(1), 10 * MIN);
    const second = plus(first, 30 * MIN);

    clock.set(first);
    await markSeat(fx, visit.id, visit.seats[0] as string);
    await drain();
    expect(new Date((await bookingRunOf(fx, visit.id)).anchor_value as Date).toISOString()).toBe(
      first.toISOString(),
    );

    clock.set(second);
    await markSeat(fx, visit.id, visit.seats[1] as string);
    await drain();
    expect(new Date((await bookingRunOf(fx, visit.id)).anchor_value as Date).toISOString()).toBe(
      second.toISOString(),
    );

    await advanceTo(plus(first, 2 * HOUR + MIN)); // the first seat's time has passed: still asleep
    expect(acted.filter((a) => a.workflowId === wf.id)).toHaveLength(0);
    expect((await bookingRunOf(fx, visit.id)).state).toBe('waiting');
    await advanceTo(plus(second, 2 * HOUR + MIN));
    expect(acted.filter((a) => a.workflowId === wf.id)).toHaveLength(1);
    await advanceTo(plus(second, 10 * DAY));
    expect(acted.filter((a) => a.workflowId === wf.id)).toHaveLength(1);
  });
});

describe('M9-01 the attended anchor is for booking triggers only', () => {
  it('refused at publish on an Inquiry trigger, named by field and code; accepted on a booking trigger', async () => {
    const fx = await fixture('att-entity');
    const onInquiry = await refusal(publish(fx, afterAttended(), START));
    expect(onInquiry.field).toBe('steps.anchor');
    expect(onInquiry.code).not.toBe('accepted');
    expect(onInquiry.code).not.toBe('other');

    // the control: the same definition on a visit trigger publishes, so the refusal above is about the trigger
    expect(await refusal(publish(fx, afterAttended(), BOOKING_START))).toEqual({
      field: 'accepted',
      code: 'accepted',
    });
    expect(await refusal(publish(fx, afterAttended(), 'attendance.attended'))).toEqual({
      field: 'accepted',
      code: 'accepted',
    });
  });
});

describe("M9-01 another tenant's seats are never read as the attended time", () => {
  /** The same booking id in tenant B, as a second tenant's own visit with `seats` seats (the key is tenant + id). */
  async function sameIdVisit(b: Fx, like: string, seats: number): Promise<string[]> {
    await t.db.withTenant(b.tenant.tenantId, async (tx) => {
      const l = await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
      const s = await tx.db
        .insertInto('platform.booking_service')
        .values({ name: `Iso ${++seq}`, duration_minutes: 30 })
        .returning('id')
        .executeTakeFirstOrThrow();
      const at = inDays(1);
      await sql`insert into platform.booking (id, location_id, service_id, starts_at, ends_at, capacity)
                values (${like}, ${l.id}, ${s.id}, ${at}, ${plus(at, 30 * MIN)}, 5)`.execute(tx.db);
      for (let i = 0; i < seats; i++)
        await sql`insert into platform.booking_attendee (booking_id, contact_id)
                  values (${like}, ${uuidv7()})`.execute(tx.db);
    });
    return seatsOf(b, like);
  }

  it("B's visit with the same id as A's attended visit is blocked; B's own attended seat anchors B at B's time", async () => {
    const a = await fixture('att-iso-a');
    const b = await fixture('att-iso-b');
    const wfA = await publish(a, afterAttended(HOUR), BOOKING_START);
    const wfB = await publish(b, afterAttended(HOUR), BOOKING_START);

    // phase 1: A's visit has an attended seat; B's visit, with the SAME id, has none
    const visitA = await visitWithSeats(a, inDays(1), 1);
    await sameIdVisit(b, visitA.id, 1);
    const attendedA = plus(inDays(1), 5 * MIN);
    clock.set(attendedA);
    await markSeat(a, visitA.id, visitA.seats[0] as string);
    await emit(a, BOOKING_START, visitA.id, 1, 'booking');
    await emit(b, BOOKING_START, visitA.id, 1, 'booking');
    expect((await bookingRunOf(a, visitA.id)).state).toBe('waiting');
    expect(await bookingRunOf(b, visitA.id)).toMatchObject({
      state: 'blocked',
      reason: 'blocked_anchor_empty',
    });

    // phase 2, the control: another shared id where BOTH tenants attended, B hours later than A
    const visitA2 = await visitWithSeats(a, inDays(2), 1);
    const seatsB2 = await sameIdVisit(b, visitA2.id, 1);
    const atA = plus(clock.now(), 10 * MIN);
    const atB = plus(atA, 3 * HOUR);
    clock.set(atA);
    await markSeat(a, visitA2.id, visitA2.seats[0] as string);
    await emit(a, BOOKING_START, visitA2.id, 1, 'booking');
    clock.set(atB);
    await markSeat(b, visitA2.id, seatsB2[0] as string);
    await emit(b, BOOKING_START, visitA2.id, 1, 'booking');
    expect(new Date((await bookingRunOf(a, visitA2.id)).anchor_value as Date).toISOString()).toBe(
      atA.toISOString(),
    );
    expect(new Date((await bookingRunOf(b, visitA2.id)).anchor_value as Date).toISOString()).toBe(
      atB.toISOString(),
    );

    // the clock is now at B's attended time: A's time + offset has passed, B's has not
    const sentBy = (id: string, entity: string) =>
      acted.filter((x) => x.workflowId === id && x.entityId === entity);
    expect(sentBy(wfA.id, visitA2.id)).toHaveLength(1);
    expect(sentBy(wfB.id, visitA2.id)).toHaveLength(0);
    await advanceTo(plus(atB, HOUR + MIN));
    expect(sentBy(wfB.id, visitA2.id)).toHaveLength(1);
    expect(sentBy(wfA.id, visitA2.id)).toHaveLength(1);
    expect(sentBy(wfB.id, visitA.id)).toHaveLength(0); // B never acted for the visit it never attended
  });
});
