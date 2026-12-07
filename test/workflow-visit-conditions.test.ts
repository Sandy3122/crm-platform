// M6-04b: the workflow `visit` condition (PADR-051 `05d` 97-100, PADR-065 `05e` 296, PADR-034 `05b` 441-458).
// Real engine, real PostgreSQL, the real published view `platform.rv_contact_visit`. Synthetic data only.
//
// Criteria, each with its tests below:
//   1. `upcoming_booking` present/absent decides whether the step after it runs (the send is skipped when the person
//      has another visit to come); the run's own booking never counts; a cancelled visit, a cancelled or no-show seat
//      and a past visit are not "upcoming"
//   2. `days_since_attended` gte/lt counts whole 24-hour periods from the START of the latest ATTENDED visit; only an
//      attended seat counts; someone who never attended answers false for both operators
//   3. a booking run asks about the seats its TRIGGER is about (`seatStates`): a no-show run about the person who did
//      not come, a cancellation run about the person whose seat was cancelled
//   4. fail closed: no port, no Contact, an erased Contact, a group whose people disagree -> blocked, nothing runs
//   5. isolation: the view shows a tenant only its own rows (security_invoker), and crm_app may only SELECT it
//   6. publish refuses a malformed condition and one on a record that reaches no Contact
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerWorkflowTriggers } from '../src/app/workflow-triggers.ts';
import { registerWorkflowVisits } from '../src/app/workflow-visits.ts';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
  registerContactGuards,
  registerContactPermissions,
} from '../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import {
  type ConditionStep,
  conditionShapeError,
  evaluateCondition,
} from '../src/platform/automation/conditions.ts';
import {
  createWorkflowEngine,
  publishWorkflow,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
interface World {
  tn: Tenant;
  admin: { kind: 'membership'; id: string };
  serviceId: string;
}
const DAY = 86_400_000;
const clock = new TestClock('2026-12-07T09:00:00Z');
const catalogue = registerContactPermissions(platformPermissions());
const keys = testKeys();
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);
const automation = new AutomationRegistry();
const fpKeys = fingerprintKeys(randomBytes(32));
const ERASE_GRANTS = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
    permission,
    scope: { type: 'tenant' as const },
  })),
);

registerWorkflowTriggers(automation);
registerContactGuards(automation);
registerWorkflowVisits(automation);
automation.registerTrigger({
  name: 'm604b.task_event',
  module: 'tests',
  eventType: 'm604b.task_event',
  entityType: 'task',
  guards: ['record_state'],
  expiry: { dropAfterMs: DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
// the stand-in for the patient-facing send: the engine runs it only when every condition before it was true
automation.registerAction({
  name: 'm604b_send',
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
/** the records the stand-in send ran for */
const sent: string[] = [];

let t: TestDb;
let seq = 0;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(contactErasureKind(t.db));
  createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor: async (_tx, req) => {
      sent.push(req.run.entityId);
    },
  });
}, 60_000);
afterAll(async () => t?.dispose());

const run = <R>(tn: Tenant, fn: (tx: TenantTx) => Promise<R>) => t.db.withTenant(tn.tenantId, fn);
const root = () => t.raw('postgres');
const contactCtx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e) => {
      if (!(e instanceof ProblemError)) return `other:${(e as Error).message}`;
      const f = e.extra?.errors?.[0];
      return f ? `${e.code}:${f.field}:${f.code}` : e.code;
    },
  );

async function world(label: string): Promise<World> {
  const tn = await makeTenant(t.db, `M604B ${label}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tn.tenantId,
    email: `m604b-${++seq}.example@example.invalid`,
  });
  const admin = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tn.tenantId, admin, [
    'workflows.publish',
    'contacts.view',
    'contacts.manage',
    'locations.view',
    'scheduling.overbook',
  ]);
  const serviceId = await run(
    tn,
    async (tx) =>
      (
        await tx.db
          .insertInto('platform.booking_service')
          .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 6 })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  return { tn, admin, serviceId };
}
const newContact = (w: World) =>
  run(w.tn, (tx) =>
    createContact(contactCtx(tx), {
      name: `Visitcond Person ${++seq}`,
      locationId: w.tn.locationIds[0] as string,
    }),
  ).then((c) => c.id);

let resourceSeq = 0;
/** A visit `inDays` from now (the clock), with these people booked (its booking.created event is published). */
async function book(w: World, contactIds: string[], inDays = 2): Promise<string> {
  const resource = await run(
    w.tn,
    async ({ db }) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ location_id: w.tn.locationIds[0] as string, name: `Chair ${++resourceSeq}` })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  const startsAt = new Date(clock.now().getTime() + Math.max(inDays, 1) * DAY);
  startsAt.setUTCMinutes(0, 0, 0);
  const id = await run(
    w.tn,
    async (tx) =>
      (
        await createBooking(
          tx,
          {
            clock,
            access: createAccess({ tx, catalogue, actor: w.admin, clock }),
            events: { bus, origin: 'user', correlationId: uuidv7() },
          },
          {
            locationId: w.tn.locationIds[0] as string,
            serviceId: w.serviceId,
            startsAt,
            resourceIds: [resource],
            contactIds,
          },
        )
      ).id,
  );
  // a visit in the past is not something a booking command makes: move it there as the database owner
  if (inDays < 1) await moveTo(id, new Date(clock.now().getTime() + inDays * DAY));
  return id;
}
async function moveTo(bookingId: string, startsAt: Date) {
  const db = await root();
  await db.query(
    `update platform.booking set starts_at = $2, ends_at = $2::timestamptz + interval '30 minutes' where id = $1`,
    [bookingId, startsAt],
  );
}
/** set a seat's state as the database owner (the commands are tested elsewhere; here only the answer matters) */
async function seat(bookingId: string, contactId: string, status: string) {
  const db = await root();
  await db.query(
    `update platform.booking_attendee
        set status = $3, attended_at = case when $3 = 'attended' then now() else null end
      where booking_id = $1 and contact_id = $2`,
    [bookingId, contactId, status],
  );
}
async function cancelVisit(bookingId: string) {
  const db = await root();
  await db.query(`update platform.booking set status = 'cancelled', cancel_reason = 'test' where id = $1`, [
    bookingId,
  ]);
}

const upcoming = (is: 'present' | 'absent') =>
  ({ id: 'c', type: 'condition', kind: 'visit', test: 'upcoming_booking', is }) as ConditionStep;
const since = (op: 'gte' | 'lt', days: number) =>
  ({ id: 'c', type: 'condition', kind: 'visit', test: 'days_since_attended', op, days }) as ConditionStep;
const ask = (
  w: World,
  step: ConditionStep,
  entityType: string,
  entityId: string,
  o: { port?: boolean; seatStates?: readonly string[] } = {},
) =>
  run(w.tn, (tx) =>
    evaluateCondition(
      tx,
      step,
      { entityType, entityId },
      {
        clock,
        locationId: async () => null,
        ...(o.port === false
          ? {}
          : { visits: automation.visits() as NonNullable<ReturnType<typeof automation.visits>> }),
        ...(o.seatStates ? { seatStates: o.seatStates } : {}),
      },
    ),
  );

const publish = (w: World, triggerEvent: string, definition: WorkflowDefinition, reg = automation) =>
  run(w.tn, (tx) =>
    publishWorkflow(
      tx,
      {
        clock,
        access: createAccess({ tx, catalogue, actor: w.admin, clock }),
        automation: reg,
        actor: w.admin,
        correlationId: uuidv7(),
      },
      { name: `wf-${++seq}`, triggerEvent, definition, allowChained: false },
    ),
  );
const SEND = { id: 'send', type: 'action', action: 'assign' } as const;
const flow = (...steps: unknown[]): WorkflowDefinition => ({ steps }) as unknown as WorkflowDefinition;

async function drain() {
  for (let i = 0; i < 60; i++) {
    let got = 0;
    for (const pool of ['b', 'a'] as const)
      got += (
        await new WorkerPool(t.db, registry, clock, { pool, workerId: 'm604b', concurrency: 4 }).runOnce()
      ).length;
    if (got === 0) return;
  }
  throw new Error('queue did not drain');
}
const runsOf = (w: World, entityId: string) =>
  run(w.tn, async (tx) =>
    (
      await sql<{ state: string; reason: string | null }>`
        select state, reason from platform.workflow_run where entity_id = ${entityId} order by created_at`.execute(
        tx.db,
      )
    ).rows.map((r) => `${r.state}:${r.reason}`),
  );

// =====================================================================================================================

describe('the shape and the publish check', () => {
  it('accepts the two tests in their exact shapes and refuses everything else', () => {
    const ok = [
      { id: 'c', type: 'condition', kind: 'visit', test: 'upcoming_booking', is: 'present' },
      { id: 'c', type: 'condition', kind: 'visit', test: 'upcoming_booking', is: 'absent' },
      { id: 'c', type: 'condition', kind: 'visit', test: 'days_since_attended', op: 'gte', days: 180 },
      { id: 'c', type: 'condition', kind: 'visit', test: 'days_since_attended', op: 'lt', days: 0 },
      { id: 'c', type: 'condition', kind: 'visit', test: 'days_since_attended', op: 'lt', days: 3650 },
    ];
    for (const s of ok) expect(conditionShapeError(s), JSON.stringify(s)).toBeNull();
    const base = { id: 'c', type: 'condition', kind: 'visit' };
    const bad: [Record<string, unknown>, string][] = [
      [{ ...base, test: 'next_visit', is: 'present' }, 'unknown_key'],
      [{ ...base, test: 'next_visit', op: 'gte', days: 1 }, 'unknown_test'],
      [{ ...base, test: 'upcoming_booking', is: 'yes' }, 'invalid'],
      [{ ...base, test: 'upcoming_booking', is: 'present', days: 3 }, 'unknown_key'],
      [{ ...base, test: 'days_since_attended', op: 'eq', days: 30 }, 'unknown_operator'],
      [{ ...base, test: 'days_since_attended', op: 'gte', days: 1.5 }, 'value_invalid'],
      [{ ...base, test: 'days_since_attended', op: 'gte', days: -1 }, 'value_invalid'],
      [{ ...base, test: 'days_since_attended', op: 'gte', days: 3651 }, 'value_invalid'],
      [{ ...base, test: 'days_since_attended', op: 'gte', days: '30' }, 'value_invalid'],
      [{ ...base, test: 'days_since_attended', op: 'gte' }, 'value_invalid'],
    ];
    for (const [s, code] of bad) expect(conditionShapeError(s), JSON.stringify(s)).toBe(code);
  });

  it('publishes on a Contact, Inquiry or booking trigger; refuses a record with no Contact, and refuses when no port is wired', async () => {
    const w = await world('Publish');
    for (const trigger of ['contact.created', 'inquiry.created', 'booking.created', 'attendance.no_show'])
      expect(await refusal(publish(w, trigger, flow(upcoming('absent'), SEND))), trigger).toBe('accepted');
    expect(await refusal(publish(w, 'm604b.task_event', flow(since('gte', 180), SEND)))).toBe(
      'bad_request:steps.condition:not_available',
    );
    // a process with the same triggers but without the visit port cannot publish the condition at all
    const bare = new AutomationRegistry();
    registerWorkflowTriggers(bare);
    bare.registerAction({
      ...(automation.actions().find((a) => a.name === 'm604b_send') as Parameters<
        typeof bare.registerAction
      >[0]),
    });
    expect(await refusal(publish(w, 'contact.created', flow(upcoming('absent'), SEND), bare))).toBe(
      'bad_request:steps.condition:not_available',
    );
    expect(
      await refusal(publish(w, 'contact.created', flow({ ...since('gte', 30), days: 99_999 }, SEND))),
    ).toBe('bad_request:steps.condition:value_invalid');
  });
});

describe('upcoming_booking', () => {
  it('a real booking.created run: the send is skipped when the person has ANOTHER visit to come; its own visit never counts', async () => {
    const w = await world('Run upcoming');
    await publish(w, 'booking.created', flow(upcoming('absent'), SEND));
    const busy = await newContact(w);
    const free = await newContact(w);
    await book(w, [busy], 20); // already booked further ahead (its own run sees the 3-day visit: not asserted)
    const busyVisit = await book(w, [busy], 3);
    const freeVisit = await book(w, [free], 3);
    await drain();
    expect(await runsOf(w, busyVisit)).toEqual(['exited:condition_false']);
    expect(sent).not.toContain(busyVisit);
    // the only upcoming visit `free` has is the run's own: it is excluded, so "absent" is true and the send runs
    expect(await runsOf(w, freeVisit)).toEqual(['completed:null']);
    expect(sent).toContain(freeVisit);
  });

  it('a cancelled visit, a cancelled or no-show seat, and a past visit are not upcoming; a booked or confirmed one is', async () => {
    const w = await world('Upcoming states');
    const c = await newContact(w);
    const v1 = await book(w, [c], 5);
    expect(await ask(w, upcoming('present'), 'contact', c)).toBe('true');
    await seat(v1, c, 'confirmed');
    expect(await ask(w, upcoming('present'), 'contact', c)).toBe('true');
    await seat(v1, c, 'cancelled');
    expect(await ask(w, upcoming('present'), 'contact', c)).toBe('false');
    await seat(v1, c, 'no_show');
    expect(await ask(w, upcoming('present'), 'contact', c)).toBe('false');
    await seat(v1, c, 'booked');
    await cancelVisit(v1);
    expect(await ask(w, upcoming('present'), 'contact', c)).toBe('false');
    await book(w, [c], -3); // in the past, seat still booked
    expect(await ask(w, upcoming('present'), 'contact', c)).toBe('false');
    expect(await ask(w, upcoming('absent'), 'contact', c)).toBe('true');
    // an Inquiry answers for its Contact
    await book(w, [c], 9);
    const inq = await run(w.tn, (tx) =>
      createInquiry(
        { ...(contactCtx(tx) as InquiryCtx) },
        { contactId: c, locationId: w.tn.locationIds[0] as string },
      ),
    );
    expect(await ask(w, upcoming('present'), 'inquiry', inq.id)).toBe('true');
  });
});

describe('days_since_attended', () => {
  it('counts whole 24-hour periods from the start of the latest ATTENDED visit; no-show and booked seats do not count', async () => {
    const w = await world('Days');
    const c = await newContact(w);
    const old = await book(w, [c], -40);
    await seat(old, c, 'attended');
    const recent = await book(w, [c], -10);
    await seat(recent, c, 'attended');
    await moveTo(recent, new Date(clock.now().getTime() - 10 * DAY - 3_600_000)); // 10 days and an hour ago
    const missed = await book(w, [c], -2);
    await seat(missed, c, 'no_show'); // newer, but not attended: it is not the last visit
    expect(await ask(w, since('gte', 10), 'contact', c)).toBe('true');
    expect(await ask(w, since('gte', 11), 'contact', c)).toBe('false'); // 10 whole days, not 11
    expect(await ask(w, since('lt', 11), 'contact', c)).toBe('true');
    expect(await ask(w, since('lt', 10), 'contact', c)).toBe('false');
    // the clock moves on a day: the same visit is now 11 days ago
    clock.advance(DAY);
    expect(await ask(w, since('gte', 11), 'contact', c)).toBe('true');
  });

  it('a person who never attended answers FALSE for both operators (a recall never goes to someone who never came)', async () => {
    const w = await world('Never');
    const c = await newContact(w);
    const v = await book(w, [c], -30);
    await seat(v, c, 'no_show');
    expect(await ask(w, since('gte', 0), 'contact', c)).toBe('false');
    expect(await ask(w, since('lt', 3650), 'contact', c)).toBe('false');
    const none = await newContact(w); // no visit at all
    expect(await ask(w, since('gte', 0), 'contact', none)).toBe('false');
    expect(await ask(w, since('lt', 3650), 'contact', none)).toBe('false');
  });
});

describe("a booking run asks about the seats its trigger is about (the trigger's seatStates)", () => {
  it('a real attendance.no_show run asks about the person who did not come, not the one still booked', async () => {
    const w = await world('No-show run');
    await publish(w, 'attendance.no_show', flow(upcoming('absent'), SEND));
    const missed = await newContact(w);
    const other = await newContact(w);
    const visit = await book(w, [missed, other], 2);
    await book(w, [other], 30); // the person still booked has another visit; the one who did not come has none
    await seat(visit, missed, 'no_show');
    await run(w.tn, (tx) =>
      bus.emit(tx, {
        type: 'attendance.no_show',
        origin: 'user',
        entityType: 'booking',
        entityId: visit,
        entityVersion: 2,
        correlationId: uuidv7(),
      }),
    );
    await drain();
    // read as booked/confirmed seats it would ask about `other` (has one: false); it asks about `missed`: none, true
    expect(await runsOf(w, visit)).toEqual(['completed:null']);
    expect(sent).toContain(visit);
  });

  it('a cancellation run reaches the cancelled seat; with the default states the same booking has nobody to ask about', async () => {
    const w = await world('Cancel seats');
    const c = await newContact(w);
    const visit = await book(w, [c], 4);
    await book(w, [c], 40);
    await seat(visit, c, 'cancelled');
    expect(await ask(w, upcoming('present'), 'booking', visit, { seatStates: ['cancelled'] })).toBe('true');
    expect(await ask(w, upcoming('present'), 'booking', visit)).toEqual({ blocked: 'blocked_no_contact' });
  });
});

describe('fails closed', () => {
  it('no port, no Contact, a gone Inquiry, a Task, an erased Contact, and a group that disagrees are all blocked', async () => {
    const w = await world('Closed');
    const c = await newContact(w);
    await book(w, [c], 6);
    expect(await ask(w, upcoming('absent'), 'contact', c, { port: false })).toEqual({
      blocked: 'blocked_no_contact',
    });
    expect(await ask(w, upcoming('absent'), 'contact', uuidv7())).toEqual({ blocked: 'blocked_no_contact' });
    expect(await ask(w, upcoming('absent'), 'inquiry', uuidv7())).toEqual({ blocked: 'blocked_no_contact' });
    expect(await ask(w, upcoming('absent'), 'task', uuidv7())).toEqual({ blocked: 'blocked_no_contact' });
    // a family visit: one has another visit to come, the other has not; there is no single answer
    const kid = await newContact(w);
    const family = await book(w, [c, kid], 3);
    expect(await ask(w, upcoming('absent'), 'booking', family)).toEqual({ blocked: 'blocked_no_contact' });
    await book(w, [kid], 12);
    expect(await ask(w, upcoming('absent'), 'booking', family)).toBe('false'); // now both agree
    // an erased person: their visits are not read as "none"
    const gone = await newContact(w);
    const goneVisit = await book(w, [gone], 3);
    await run(w.tn, (tx) => eraseContact(contactCtx(tx), gone, { keys: fpKeys, grants: ERASE_GRANTS }));
    expect(await ask(w, upcoming('absent'), 'contact', gone)).toEqual({ blocked: 'blocked_record_gone' });
    expect(await ask(w, upcoming('absent'), 'booking', goneVisit)).toEqual({
      blocked: 'blocked_record_gone',
    });
  });

  it('a real run that cannot be judged is blocked and sends nothing', async () => {
    const w = await world('Closed run');
    await publish(w, 'booking.created', flow(upcoming('absent'), SEND));
    const a = await newContact(w);
    const b = await newContact(w);
    await book(w, [a], 15);
    const family = await book(w, [a, b], 3);
    await drain();
    expect(await runsOf(w, family)).toEqual(['blocked:blocked_no_contact']);
    expect(sent).not.toContain(family);
  });
});

describe('a merged Contact, and an Inquiry run', () => {
  it('a merged Contact blocks a contact run and an inquiry run; an Inquiry of a live Contact is decided, not blocked', async () => {
    const w = await world('Merged');
    const loser = await newContact(w);
    const survivor = await newContact(w);
    await book(w, [loser], 8);
    const loserInquiry = await run(w.tn, (tx) =>
      createInquiry(
        { ...(contactCtx(tx) as InquiryCtx) },
        { contactId: loser, locationId: w.tn.locationIds[0] as string },
      ),
    );
    // before the merge: the Inquiry's Contact has a visit to come, so the condition DECIDES both ways
    expect(await ask(w, upcoming('present'), 'inquiry', loserInquiry.id)).toBe('true');
    expect(await ask(w, upcoming('absent'), 'inquiry', loserInquiry.id)).toBe('false');
    const p = await run(w.tn, (tx) => proposeMerge(contactCtx(tx), { loserId: loser, survivorId: survivor }));
    await run(w.tn, (tx) => confirmMerge(contactCtx(tx), p.id));
    // after it: the merged record is not read as "no visits"; the run stops instead of guessing
    expect(await ask(w, upcoming('absent'), 'contact', loser)).toEqual({ blocked: 'blocked_no_contact' });
    // the Inquiry still points at the merged Contact (the merge does not move it): blocked, not "no visits"
    expect(await ask(w, upcoming('absent'), 'inquiry', loserInquiry.id)).toEqual({
      blocked: 'blocked_no_contact',
    });
    // and the survivor's Inquiry is decided, not blocked: the merge moved the loser's visit to the survivor
    const live = await run(w.tn, (tx) =>
      createInquiry(
        { ...(contactCtx(tx) as InquiryCtx) },
        { contactId: survivor, locationId: w.tn.locationIds[0] as string },
      ),
    );
    expect(await ask(w, upcoming('present'), 'inquiry', live.id)).toBe('true');
    expect(await ask(w, upcoming('absent'), 'inquiry', live.id)).toBe('false');
  });
});

describe('isolation and grants', () => {
  it("tenant A never sees tenant B's visit for the same contact id; the view shows each tenant only its own rows", async () => {
    const A = await world('Iso A');
    const B = await world('Iso B');
    const ca = await newContact(A);
    const cb = await newContact(B);
    const bVisit = await book(B, [cb], 5);
    // put A's contact id on B's seat (no foreign key stops the owner): the same id, in another tenant
    await (await root()).query('update platform.booking_attendee set contact_id = $2 where booking_id = $1', [
      bVisit,
      ca,
    ]);
    expect(await ask(A, upcoming('present'), 'contact', ca)).toBe('false');
    const rowsIn = (w: World) =>
      run(w.tn, (tx) =>
        tx.db.selectFrom('platform.rv_contact_visit').select(['tenant_id', 'contact_id']).execute(),
      );
    expect(await rowsIn(A)).toEqual([]);
    const inB = await rowsIn(B);
    expect(inB).toEqual([{ tenant_id: B.tn.tenantId, contact_id: ca }]);
    // without a tenant context the view returns nothing at all
    const none = await t.db.withPlatform((tx) =>
      sql<{ n: number }>`select count(*)::int as n from platform.rv_contact_visit`.execute(tx.db),
    );
    expect(none.rows[0]?.n).toBe(0);
  });

  it('the view is security_invoker and crm_app may only SELECT it', async () => {
    const db = await root();
    const opts = await db.query(
      `select reloptions from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'platform' and c.relname = 'rv_contact_visit'`,
    );
    expect(opts.rows[0]?.reloptions).toContain('security_invoker=true');
    const grants = await db.query(
      `select privilege_type from information_schema.role_table_grants
        where grantee = 'crm_app' and table_schema = 'platform' and table_name = 'rv_contact_visit'
        order by privilege_type`,
    );
    expect(grants.rows.map((r: { privilege_type: string }) => r.privilege_type)).toEqual(['SELECT']);
    const w = await world('Grant');
    await expect(
      run(w.tn, (tx) =>
        sql`update platform.rv_contact_visit set booking_status = 'cancelled'`.execute(tx.db),
      ),
    ).rejects.toThrow(/permission denied|cannot update/);
  });
});
