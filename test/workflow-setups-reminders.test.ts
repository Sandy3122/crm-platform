// M16-08a2 part 2, the opening of a closed business and the reading of runs when an automation has several Setups.
// Written from the task (docs/build/TASKS-M16.md, M16-08a2), amendment 2 to PADR-101 (05f section 39) and the plan's lists
// "MUST IN PART 2" (a, b) and "DECIDED CHANGES", before the code of part 2 exists.
//
//   O1 a closed business opens: only the OVERDUE reminder of a Setup is passed; a later Setup's reminder that is not yet due
//      stays and goes once; a second opening changes nothing                                  -> `only the overdue reminder`
//   O2 a run still in the middle of its pass (its timer was held): its later Setup is not lost  -> `in the middle of a pass`
//   O3 both Setups overdue: both reminders named, both runs ended, nothing sent late            -> `both reminders are overdue`
//   O4 control: an automation with ONE Setup passes its reminder as it always did               -> `one Setup`
//   O5 the opening and the tick of the same run at the same moment (held lock): the later Setup is started once
//   O6 `runsOfBookings` gives each run the steps of ITS OWN Setup                                 -> `its own Setup`
//
// Interface assumed (the plan, MUST a): `passOverdueReminders(tx, now, code, handOn?)` and `passAtOpening(tx, now, opening,
// handOn?)` take the engine's `handOn` as their last argument, as `endReminderRuns` does; `BookingRun` gets `setupId` and
// `nextSetupId`. Not covered here: the opening through `endMaintenance` with a real restore (test/reminders-set-up-setups.test.ts).
// Real PostgreSQL. Synthetic data only; time from the TestClock. Races hold a lock: no timing.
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
  passedAtOpening,
  passOverdueReminders,
  REMINDER_PASSED_AT_OPENING,
  runsOfBookings,
} from '../src/platform/automation/reminders.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { PLANS } from '../src/platform/limits/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };
type Json = Record<string, unknown>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const automation = new AutomationRegistry();

const VISIT = 'm16o.visit_event';
automation.registerGuard({
  name: 'm16o_ok',
  module: 'tests',
  async check() {
    return true;
  },
});
automation.registerTrigger({
  name: 'm16o_visit',
  module: 'tests',
  eventType: VISIT,
  entityType: 'booking',
  guards: ['m16o_ok'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
// a message and a task: what they do is only counted (`acted`, and `workflow_action_log` for what was really done)
for (const [name, kind] of [
  ['m16o_send', 'send_message'],
  ['m16o_assign', 'assign'],
] as const)
  automation.registerAction({
    name,
    module: 'tests',
    kind,
    guards: ['m16o_ok'],
    expiry: { dropAfterMs: 30 * DAY }, // a visit moved days later must not make its reminder "late" (case B)
    idempotencyKey: 'run_step_anchor',
    writesVia: 'tests',
    pool: 'b',
    permissions: [],
    noPermissionReason: 'a test action with no real permission behind it',
    emits: [],
    noEmitReason: 'a test fixture publishes no business event',
    transactional: true,
  });

const acted: { workflowId: string; entityId: string; stepId: string }[] = [];
/** steps that always fail: `<workflow id>|<step id>` */
const failing = new Set<string>();
const executor: ActionExecutor = async (_tx, req) => {
  if (failing.has(`${req.run.workflowId}|${req.stepId}`)) throw new Error('the step always fails');
  acted.push({ workflowId: req.run.workflowId, entityId: req.run.entityId, stepId: req.stepId });
};

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;
let engine: ReturnType<typeof createWorkflowEngine>;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  engine = createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor,
    planFor: async () => ({ ...PLANS.plan1, automation_actions_month: 100 }),
  });
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

// ---- builders of definitions ----------------------------------------------------------------------------------------------
const act = (id: string): Json => ({ id, type: 'action', action: 'assign' });
/** a reminder: a wait before the visit's start, then a transactional message (what `reminderShape` calls one) */
const remind = (id: string, beforeMs: number): Json[] => [
  { id: `w_${id}`, type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -beforeMs },
  { id, type: 'action', action: 'send_message', params: { category: 'transactional' } },
];
const setup = (id: string, steps: Json[]): Json => ({ id, title: '', mode: 'none', conditions: [], steps });
const asDefinition = (d: unknown) => d as WorkflowDefinition;

// ---- fixtures -------------------------------------------------------------------------------------------------------------
interface Fx {
  tenant: Tenant;
  full: Actor;
  locationId: string;
  serviceId: string;
}
const inTenantAs = <R>(
  tenant: Tenant,
  actor: Actor,
  fn: (tx: TenantTx, access: ReturnType<typeof createAccess>) => Promise<R>,
) => t.db.withTenant(tenant.tenantId, (tx) => fn(tx, createAccess({ tx, catalogue, actor, clock })));
async function fixture(name: string): Promise<Fx> {
  const tenant = await makeTenant(t.db, `Setups reminders ${name} ${++seq}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m16o-${seq}.example@example.invalid`,
  });
  const full: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, full, ['workflows.manage', 'workflows.publish']);
  const locationId = (
    await root.query('select id from platform.location where tenant_id = $1', [tenant.tenantId])
  ).rows[0].id as string;
  const serviceId = (
    await root.query(
      `insert into platform.booking_service (tenant_id, name, duration_minutes, group_capacity)
       values ($1, 'Check-up', 30, 4) returning id`,
      [tenant.tenantId],
    )
  ).rows[0].id as string;
  return { tenant, full, locationId, serviceId };
}
/** a coming visit of the tenant, booked, starting `inMs` from now */
async function visit(fx: Fx, inMs: number): Promise<string> {
  const id = uuidv7();
  const starts = new Date(clock.now().getTime() + inMs);
  await root.query(
    `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity, status)
     values ($1, $2, $3, $4, $5, $6, 1, 'booked')`,
    [fx.tenant.tenantId, id, fx.locationId, fx.serviceId, starts, new Date(starts.getTime() + 30 * MIN)],
  );
  return id;
}
const worker = (workerId: string, concurrency = 4) =>
  new WorkerPool(t.db, registry, clock, { pool: 'b', workerId, concurrency, inflightCapPerTenant: 8 });
async function drain(workerId = 'm16o') {
  for (let i = 0; i < 80; i++) if ((await worker(workerId).runOnce()).length === 0) return;
  throw new Error('queue did not drain');
}
const emitNow = (fx: Fx, recordId: string): Promise<string> =>
  t.db.withTenant(fx.tenant.tenantId, (tx) =>
    bus.emit(tx, {
      type: VISIT,
      origin: 'user',
      entityType: 'booking',
      entityId: recordId,
      entityVersion: 1,
      correlationId: uuidv7(),
    }),
  );
async function storeBelow(workflowId: string, definition: unknown) {
  const json = JSON.stringify(definition);
  await root.query('update platform.workflow set definition = $2::jsonb where id = $1', [workflowId, json]);
  await root.query('update platform.workflow_version set definition = $2::jsonb where workflow_id = $1', [
    workflowId,
    json,
  ]);
}
/** an active automation with this definition (several Setups need the gate, which stays closed: stored below) */
async function activate(fx: Fx, definition: unknown): Promise<string> {
  const wf = (
    await inTenantAs(fx.tenant, fx.full, (tx, access) =>
      publishWorkflow(
        tx,
        { clock, access, automation, actor: fx.full, correlationId: uuidv7() },
        {
          name: `m16o-${uuidv7()}`,
          triggerEvent: VISIT,
          definition: asDefinition({ steps: [act('placeholder')] }),
        },
      ),
    )
  ).id;
  await storeBelow(wf, definition);
  return wf;
}
const RUN_COLS = 'id, setup_id, next_setup_id, state, reason, step_index, anchor_value, entity_id';
const runsOf = async (wf: string, rec: string) =>
  (
    await root.query(
      `select ${RUN_COLS} from platform.workflow_run where workflow_id = $1 and entity_id = $2 order by id`,
      [wf, rec],
    )
  ).rows;
const stateOf = (r: { setup_id: string | null; state: string; reason: string | null }) =>
  `${r.setup_id ?? 'null'}:${r.state}:${r.reason}`;
const scalar = async (query: string, args: unknown[] = []) =>
  Number((await root.query(query, args)).rows[0]?.n);
/** what was really done (committed): how often a step of the automation is in the action log */
const done = (wf: string, stepId: string) =>
  scalar('select count(*) as n from platform.workflow_action_log where workflow_id = $1 and step_id = $2', [
    wf,
    stepId,
  ]);
const linesOf = async (runId: string): Promise<string[]> =>
  (
    await root.query(
      'select step_id, outcome_code from platform.workflow_run_step where run_id = $1 order by id',
      [runId],
    )
  ).rows.map((r) => `${r.step_id}:${r.outcome_code}`);
const timerOf = async (runId: string) =>
  (
    await root.query(
      'select state, not_before from platform.work_item where kind = $1 and ref_id = $2 order by created_at desc limit 1',
      [WORKFLOW_TIMER_KIND, runId],
    )
  ).rows[0] as { state: string; not_before: Date } | undefined;
/** the event handler ran once and nothing else: run 1 exists, with its timer ready and nothing worked yet */
async function handleEventOnly(fx: Fx, rec: string) {
  await drain();
  await emitNow(fx, rec);
  await worker('m16o-one', 1).runOnce();
}
/** what the opening does: the engine's own hand-on is the last argument (plan, MUST a) */
const passAtOpening = (fx: Fx, withHandOn = true) =>
  t.db.withTenant(fx.tenant.tenantId, (tx) =>
    // biome-ignore lint/suspicious/noExplicitAny: the fourth argument is the interface the plan gives and the code does not have yet
    (passOverdueReminders as any)(
      tx,
      clock.now(),
      REMINDER_PASSED_AT_OPENING,
      withHandOn ? engine.handOn : undefined,
    ),
  ) as Promise<{ bookingId: string; workflowId: string; stepId: string; startsAt: Date }[]>;
const namesOf = (p: { stepId: string }[]) => p.map((x) => x.stepId).sort();

// ====================================================================================================================
describe('the opening of a closed business, with several Setups', () => {
  it('only the overdue reminder: Setup 1 is passed, Setup 2 (not yet due) stays and goes once; a second opening changes nothing', async () => {
    const fx = await fixture('only-overdue');
    const rec = await visit(fx, 4 * HOUR);
    // Setup 1 reminds 3 hours before (in 1 hour), Setup 2 one hour before (in 3 hours)
    const wf = await activate(fx, {
      setups: [setup('s1', remind('r1', 3 * HOUR)), setup('s2', remind('r2', HOUR))],
    });
    await drain();
    await emitNow(fx, rec);
    await drain();
    const before = await runsOf(wf, rec);
    expect(before.map(stateOf), 'both Setups wait, each on its own reminder').toEqual([
      's1:waiting:null',
      's2:waiting:null',
    ]);
    const s2Timer = await timerOf(before[1]?.id);
    expect(s2Timer?.state).toBe('ready');

    clock.advance(2 * HOUR); // the business was closed: Setup 1's time (+1 h) is over, Setup 2's (+3 h) is not
    const passed = await passAtOpening(fx);
    expect(
      passed.map((p) => [p.bookingId, p.workflowId, p.stepId]),
      'only Setup 1 is named, once',
    ).toEqual([[rec, wf, 'r1']]);
    const after = await runsOf(wf, rec);
    expect(after.map(stateOf)).toEqual([`s1:exited:${REMINDER_PASSED_AT_OPENING}`, 's2:waiting:null']);
    expect(await linesOf(before[0]?.id)).toContain(`r1:${REMINDER_PASSED_AT_OPENING}`);
    expect(
      (await linesOf(before[1]?.id)).filter((l) => l.includes(REMINDER_PASSED_AT_OPENING)),
      'Setup 2 was not touched',
    ).toEqual([]);
    expect(await timerOf(before[1]?.id), 'its timer is the same, at its own time').toEqual(s2Timer);

    // a second opening of the same maintenance finds nothing new
    expect(await passAtOpening(fx)).toEqual([]);
    expect((await runsOf(wf, rec)).map(stateOf)).toEqual(after.map(stateOf));
    const named = await t.db.withTenant(fx.tenant.tenantId, (tx) =>
      passedAtOpening(tx, new Date(clock.now().getTime() - HOUR)),
    );
    expect(
      named.map((x) => x.stepId),
      'the list that is printed again names Setup 1 only',
    ).toEqual(['r1']);

    // Setup 2 sends its reminder once at its own time; Setup 1 never sends late
    clock.advance(HOUR + MIN);
    await drain();
    expect(await done(wf, 'r1'), 'the passed reminder is never sent late').toBe(0);
    expect(await done(wf, 'r2'), 'the later reminder goes once').toBe(1);
    clock.advance(DAY);
    await drain();
    expect(await done(wf, 'r2'), 'and not again').toBe(1);
  });

  it('in the middle of a pass: Setup 1 did not look yet when the business closed; its reminder is passed and the later Setup (no reminder) is still started, once', async () => {
    const fx = await fixture('mid-pass');
    const rec = await visit(fx, 4 * HOUR);
    const wf = await activate(fx, {
      setups: [setup('s1', remind('r1', 3 * HOUR)), setup('s2', [act('task')])],
    });
    await handleEventOnly(fx, rec);
    const [run1] = await runsOf(wf, rec);
    expect(run1).toMatchObject({ setup_id: 's1', state: 'waiting', next_setup_id: 's2', step_index: 0 });
    clock.advance(2 * HOUR); // Setup 1's reminder (+1 h) is over; its first look never happened

    // the business can always open: this must not throw, and it must not lose Setup 2
    const passed = await passAtOpening(fx);
    expect(namesOf(passed)).toEqual(['r1']);
    await drain();
    const runs = await runsOf(wf, rec);
    expect(runs.map((r) => r.setup_id)).toEqual(['s1', 's2']);
    expect(
      runs.filter((r) => r.state === 'waiting'),
      'nothing is left waiting at the passed reminder',
    ).toEqual([]);
    expect(runs[1]?.state).toBe('completed');
    expect(await done(wf, 'task'), 'the later Setup acted once').toBe(1);
    expect(await done(wf, 'r1'), 'the passed reminder was not sent late').toBe(0);
    clock.advance(DAY);
    await drain();
    expect(await done(wf, 'task'), 'and not again').toBe(1);
  });

  it('both reminders are overdue: both are named, both runs end, nothing is sent late; in the middle of a pass too', async () => {
    const fx = await fixture('both');
    const rec = await visit(fx, 4 * HOUR);
    const wf = await activate(fx, {
      setups: [setup('s1', remind('r1', 3 * HOUR)), setup('s2', remind('r2', 2 * HOUR))],
    });
    await drain();
    await emitNow(fx, rec);
    await drain();
    clock.advance(3 * HOUR); // +1 h and +2 h are both over
    expect(namesOf(await passAtOpening(fx))).toEqual(['r1', 'r2']);
    expect((await runsOf(wf, rec)).map(stateOf)).toEqual([
      `s1:exited:${REMINDER_PASSED_AT_OPENING}`,
      `s2:exited:${REMINDER_PASSED_AT_OPENING}`,
    ]);
    clock.advance(HOUR);
    await drain();
    expect([await done(wf, 'r1'), await done(wf, 'r2')]).toEqual([0, 0]);

    // the same, when Setup 2 has not even started: the pass goes on and Setup 2 is passed with it, not lost
    const rec2 = await visit(fx, 4 * HOUR);
    await handleEventOnly(fx, rec2);
    clock.advance(3 * HOUR);
    const passed = await passAtOpening(fx);
    expect(namesOf(passed.filter((p) => p.bookingId === rec2))).toEqual(['r1', 'r2']);
    await drain();
    expect((await runsOf(wf, rec2)).filter((r) => r.state === 'waiting')).toEqual([]);
    expect(await done(wf, 'r2'), 'nothing is sent late').toBe(0);
  });

  it('one Setup (control): an automation of the old form passes its overdue reminder as it always did, with or without a hand-on', async () => {
    for (const withHandOn of [true, false]) {
      const fx = await fixture(`one-${withHandOn}`);
      const rec = await visit(fx, 4 * HOUR);
      const wf = await activate(fx, { steps: remind('r1', 3 * HOUR) });
      await drain();
      await emitNow(fx, rec);
      await drain();
      clock.advance(2 * HOUR);
      expect(namesOf(await passAtOpening(fx, withHandOn))).toEqual(['r1']);
      expect((await runsOf(wf, rec)).map((r) => `${r.state}:${r.reason}`)).toEqual([
        `exited:${REMINDER_PASSED_AT_OPENING}`,
      ]);
      clock.advance(HOUR);
      await drain();
      expect(await done(wf, 'r1')).toBe(0);
    }
  });
});

// ---- the opening and the tick of the same run at the same moment: a held lock makes both certain to be inside ---------------------
async function holdRun(runId: string) {
  const holder = await t.raw('postgres');
  await holder.query('begin');
  await holder.query('select id from platform.workflow_run where id = $1 for update', [runId]);
  let open = true;
  return {
    release: async () => {
      open = false;
      await holder.query('commit');
    },
    close: async () => {
      if (open) await holder.query('rollback');
    },
  };
}
async function untilWaiting(n: number) {
  for (let i = 0; i < 200; i++) {
    const waiting = await scalar(
      `select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (waiting >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${n} sessions are waiting for a lock`);
}

describe('the opening and the first look of the same run at the same moment', () => {
  for (const order of ['look first', 'opening first'] as const)
    it(`${order}: the later Setup is started once, acts once, and nothing is lost`, async () => {
      for (let round = 0; round < 3; round++) {
        const fx = await fixture(`race-${order}-${round}`);
        const rec = await visit(fx, 4 * HOUR);
        const wf = await activate(fx, {
          setups: [setup('s1', remind('r1', 3 * HOUR)), setup('s2', [act('task')])],
        });
        await handleEventOnly(fx, rec);
        const [run1] = await runsOf(wf, rec);
        clock.advance(2 * HOUR);
        const held = await holdRun(run1?.id);
        let opened: Awaited<ReturnType<typeof passAtOpening>> = [];
        try {
          const look = () => worker(`m16o-look-${round}`, 1).runOnce();
          const open = async () => {
            opened = await passAtOpening(fx);
          };
          const [a, b] = order === 'look first' ? [look, open] : [open, look];
          const first = a();
          await untilWaiting(1);
          const second = b();
          await untilWaiting(2);
          await held.release();
          await Promise.all([first, second]);
        } finally {
          await held.close();
        }
        await drain();
        // the opening that came first passed Setup 1's reminder; the one after a look finds it already sent or ended
        if (order === 'opening first')
          expect(namesOf(opened), `round ${round}: it named the reminder`).toEqual(['r1']);
        const runs = await runsOf(wf, rec);
        expect(
          runs.filter((r) => r.setup_id === 's2'),
          `round ${round}: Setup 2 has one run`,
        ).toHaveLength(1);
        expect(
          runs.filter((r) => r.state === 'waiting'),
          `round ${round}: nothing waits`,
        ).toEqual([]);
        expect(await done(wf, 'task'), `round ${round}: the task acted once`).toBe(1);
        // the tick is not held here (the business is not really closed), so it may send Setup 1's reminder once: never twice
        expect(
          await done(wf, 'r1'),
          `round ${round}: Setup 1's reminder goes at most once`,
        ).toBeLessThanOrEqual(1);
      }
    });
});

describe('runsOfBookings reads each run by its own Setup', () => {
  it('a run carries its Setup id, the Setup it still owes, and the steps of ITS Setup only', async () => {
    const fx = await fixture('reads');
    const rec = await visit(fx, 4 * HOUR);
    await activate(fx, {
      setups: [setup('s1', remind('r1', 3 * HOUR)), setup('s2', remind('r2', HOUR))],
    });
    await drain();
    await emitNow(fx, rec);
    await drain();
    const runs = await t.db.withTenant(fx.tenant.tenantId, (tx) => runsOfBookings(tx, [rec]));
    // biome-ignore lint/suspicious/noExplicitAny: `setupId` and `nextSetupId` are the fields the plan adds to BookingRun
    const seen = (runs as any[]).map((r) => ({
      setupId: r.setupId,
      nextSetupId: r.nextSetupId,
      steps: (r.steps as { id: string }[] | null)?.map((s) => s.id),
    }));
    expect(seen).toEqual([
      { setupId: 's1', nextSetupId: null, steps: ['w_r1', 'r1'] },
      { setupId: 's2', nextSetupId: null, steps: ['w_r2', 'r2'] },
    ]);
    // another tenant's record is not here (row level security): the same call for a tenant with no run is empty
    const other = await fixture('reads-other');
    expect(await t.db.withTenant(other.tenant.tenantId, (tx) => runsOfBookings(tx, [rec]))).toEqual([]);
  });
});

// ====================================================================================================================
// Review of part 2, 2026-12-24: a later Setup whose reminder fell due while the business was closed, when the pass had not
// looked yet (the run of Setup 1 is the only one: Setup 2 does not exist yet and is owed).
//   A1 Setup 1 is an action                                -> Setup 2's reminder named once, sent 0 times, its other steps once
//   A2 Setup 1 is a reminder not yet due                   -> the same, and Setup 1's reminder goes once at its time
//   A3 a second opening                                    -> names nothing, changes nothing
//   A4 Setup 1 fails to its last attempt, which hands on   -> the same
//   B1 the visit moves 2 days later while Setup 1 waits    -> Setup 2's reminder is sent once, at its new time, never before
//   B2 the visit moves 1 hour earlier                      -> sent 0 times
// (With ONE Setup a passed reminder stays unsent after a move, as today: not tested as wrong.)
const moveVisit = (rec: string, byMs: number) =>
  root.query(
    `update platform.booking
        set starts_at = starts_at + $2::double precision * interval '1 millisecond',
            ends_at = ends_at + $2::double precision * interval '1 millisecond'
      where id = $1`,
    [rec, byMs],
  );
const startOf = async (rec: string) =>
  new Date(
    (await root.query('select starts_at from platform.booking where id = $1', [rec])).rows[0].starts_at,
  );
/** Setup 2: a reminder 3 hours before the visit, then one more step */
const LATER = (): Json => setup('s2', [...remind('r2', 3 * HOUR), act('after')]);
/** the pass has handled the event and nothing else: Setup 1's run exists and owes Setup 2 */
async function owedPass(label: string, first: Json[]) {
  const fx = await fixture(label);
  const rec = await visit(fx, 4 * HOUR); // Setup 2's reminder is due in 1 hour
  const wf = await activate(fx, { setups: [setup('s1', first), LATER()] });
  await handleEventOnly(fx, rec);
  const [run1] = await runsOf(wf, rec);
  expect(run1, 'Setup 1 has not looked yet and owes Setup 2').toMatchObject({
    setup_id: 's1',
    state: 'waiting',
    next_setup_id: 's2',
    step_index: 0,
  });
  return { fx, rec, wf, run1 };
}

describe('Setup 2 is overdue at the opening and has not started', () => {
  const noReminderSent = async (wf: string) =>
    expect(await done(wf, 'r2'), 'its reminder is never sent late').toBe(0);

  it("A1 Setup 1 is an action: Setup 2's reminder is named once and not sent, its other step runs once, Setup 1 acts once; a second opening names nothing", async () => {
    const { fx, rec, wf } = await owedPass('a1', [act('task')]);
    clock.advance(2 * HOUR); // Setup 2's reminder (+1 h) is over
    const openedAt = clock.now();
    const passed = await passAtOpening(fx);
    expect(
      passed.map((p) => [p.bookingId, p.workflowId, p.stepId]),
      'named once',
    ).toEqual([[rec, wf, 'r2']]);
    await drain();
    await noReminderSent(wf);
    expect([await done(wf, 'task'), await done(wf, 'after')], 'the other steps run once').toEqual([1, 1]);
    expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:completed',
      's2:completed',
    ]);
    // A3 a second opening of the same stay
    expect(await passAtOpening(fx), 'a second opening names nothing').toEqual([]);
    await drain();
    clock.advance(DAY);
    await drain();
    await noReminderSent(wf);
    expect([await done(wf, 'task'), await done(wf, 'after')], 'and changes nothing').toEqual([1, 1]);
    const named = await t.db.withTenant(fx.tenant.tenantId, (tx) => passedAtOpening(tx, openedAt));
    expect(
      named.map((x) => [x.bookingId, x.stepId]),
      'the list that is printed again names it once',
    ).toEqual([[rec, 'r2']]);
  });

  it("A2 Setup 1 is a reminder that is not yet due: Setup 2's overdue reminder is named once and not sent; Setup 1's goes once at its own time", async () => {
    const { fx, rec, wf } = await owedPass('a2', remind('r1', HOUR)); // due in 3 hours
    clock.advance(2 * HOUR);
    const passed = await passAtOpening(fx);
    expect(passed.map((p) => [p.bookingId, p.stepId])).toEqual([[rec, 'r2']]);
    await drain();
    await noReminderSent(wf);
    expect(await done(wf, 'after'), 'Setup 2 goes on after its passed reminder, once').toBe(1);
    expect(await done(wf, 'r1'), 'Setup 1 is not due yet').toBe(0);
    expect((await runsOf(wf, rec)).filter((r) => r.state === 'waiting').map((r) => r.setup_id)).toEqual([
      's1',
    ]);
    expect(await passAtOpening(fx), 'a second opening names nothing').toEqual([]);
    clock.advance(HOUR + MIN);
    await drain();
    expect(await done(wf, 'r1'), 'Setup 1 went once').toBe(1);
    await noReminderSent(wf);
    expect(await done(wf, 'after')).toBe(1);
  });

  it('A4 Setup 1 fails on its last attempt, which hands on: Setup 2 starts once, its reminder is not sent, its other step runs once, the failure stays loud', async () => {
    const { fx, rec, wf, run1 } = await owedPass('a4', [act('boom')]);
    failing.add(`${wf}|boom`);
    try {
      clock.advance(2 * HOUR);
      const passed = await passAtOpening(fx);
      expect(
        passed.map((p) => [p.bookingId, p.stepId]),
        'named once',
      ).toEqual([[rec, 'r2']]);
      await root.query('update platform.work_item set failures = 9 where kind = $1 and ref_id = $2', [
        WORKFLOW_TIMER_KIND,
        run1?.id,
      ]);
      await drain();
      expect((await timerOf(run1?.id))?.state, 'Setup 1 is a dead letter').toBe('dead');
      const runs = await runsOf(wf, rec);
      expect(
        runs.filter((r) => r.setup_id === 's2'),
        'Setup 2 started once',
      ).toHaveLength(1);
      await noReminderSent(wf);
      expect(await done(wf, 'after'), 'its other step ran once').toBe(1);
      expect(await passAtOpening(fx), 'a second opening names nothing').toEqual([]);
      expect(await done(wf, 'after')).toBe(1);
    } finally {
      failing.delete(`${wf}|boom`);
    }
  });
});

describe('the visit moves after the opening, while Setup 1 still waits', () => {
  it("B1 two days later: Setup 2's reminder is sent once, at its new time, never before", async () => {
    const { fx, rec, wf } = await owedPass('b1', remind('r1', HOUR));
    clock.advance(2 * HOUR);
    expect((await passAtOpening(fx)).map((p) => p.stepId)).toEqual(['r2']);
    await moveVisit(rec, 2 * DAY);
    const start = await startOf(rec);
    await drain();
    expect(await done(wf, 'r2'), 'not at the old time').toBe(0);
    clock.advance(start.getTime() - 3 * HOUR - MIN - clock.now().getTime()); // one minute before its new time
    await drain();
    expect(await done(wf, 'r2'), 'never before its new time').toBe(0);
    clock.advance(2 * MIN);
    await drain();
    expect(await done(wf, 'r2'), 'sent at its new time').toBe(1);
    clock.advance(DAY);
    await drain();
    expect(await done(wf, 'r2'), 'once').toBe(1);
  });

  it('B2 one hour earlier: its time is over all the same, and it is sent 0 times', async () => {
    const { fx, rec, wf } = await owedPass('b2', remind('r1', HOUR));
    clock.advance(2 * HOUR);
    expect((await passAtOpening(fx)).map((p) => p.stepId)).toEqual(['r2']);
    await moveVisit(rec, -HOUR);
    await drain();
    clock.advance(DAY);
    await drain();
    expect(await done(wf, 'r2')).toBe(0);
    expect(await done(wf, 'after'), 'Setup 2 went on after the passed reminder').toBe(1);
  });
});
