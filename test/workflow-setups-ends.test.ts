// M16-08a2 part 1, the fix round: the ways a pass is ended or cut short from OUTSIDE the timer, and what happens when the
// next Setup cannot be started. The cases come from the coordinator's list; the fixes (the uncommitted changes in
// src/platform/automation) were read to know the function names and what the notice and the history line are called.
// Every race holds a lock, so both sides are certain to be inside at once (`racers`); no test waits for luck.
//
//   E1 a move of the business (`endRunsOfComingBookings`) while a run's tick is handing on -> `a move of the business`
//   E2 a visit given to a person (`endReminderRuns`) while a run hands on                  -> `a visit given to a person`
//   E3 the next Setup cannot be found at the hand-on                                       -> `the next Setup cannot be found`
//   E4 the last attempt times out / its item's details fail / the hand-on fails            -> `the last attempt`
//
// What this file does NOT cover: the end of waiting runs by erasure, merge, archive and cancel at publish (their cases are in
// test/workflow-setups-run.test.ts). What happens to a later Setup that is no reminder when a visit is given to a person is
// written down below as it is (E2), not decided here.
// Real PostgreSQL. Synthetic data only; time from the TestClock.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActionExecutor,
  createWorkflowEngine,
  publishWorkflow,
  WORKFLOW_TIMER_KIND,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { endRunsOfComingBookings } from '../src/platform/automation/moved-out.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { endReminderRuns } from '../src/platform/automation/reminders.ts';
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
const CAP = 4; // the breaker's hourly cap of this file: no ordinary test acts more than four times for one automation
const PLAN_MAX = 100;
const TITLE = 'Okapi Quartz Title'; // tenant text: it must not reach a run, a line, a log, a notice or an audit row
const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const automation = new AutomationRegistry();

const VISIT = 'm16e.visit_event'; // about a coming visit
const PAST = 'm16e.past_visit_event'; // about a visit that is over
const PERSON = 'm16e.person_event'; // about a person
automation.registerGuard({
  name: 'm16e_ok',
  module: 'tests',
  async check() {
    return true;
  },
});
for (const [name, eventType, entityType] of [
  ['m16e_visit', VISIT, 'booking'],
  ['m16e_past_visit', PAST, 'booking'],
  ['m16e_person', PERSON, 'contact'],
] as const)
  automation.registerTrigger({
    name,
    module: 'tests',
    eventType,
    entityType,
    guards: ['m16e_ok'],
    expiry: { dropAfterMs: 30 * DAY },
    idempotencyKey: 'run_step_anchor',
    onLateEvent: 'start',
  });
automation.registerAction({
  name: 'm16e_assign',
  module: 'tests',
  kind: 'assign',
  guards: ['m16e_ok'],
  expiry: { dropAfterMs: DAY },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'tests',
  pool: 'b',
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  emits: [],
  noEmitReason: 'a test fixture publishes no business event',
  transactional: true,
});

// What a step does is the test's own choice: by workflow and step id. An executor call is counted when it STARTS, so a call
// that is rolled back with its transaction still shows in `acted`; what really happened is `workflow_action_log` (see `done`).
type Effect = (tx: TenantTx, req: Parameters<ActionExecutor>[1]) => Promise<void>;
const effects = new Map<string, Effect>();
const onStep = (workflowId: string, stepId: string, fn: Effect) => effects.set(`${workflowId}|${stepId}`, fn);
const acted: { workflowId: string; entityId: string; stepId: string }[] = [];
const executor: ActionExecutor = async (tx, req) => {
  acted.push({ workflowId: req.run.workflowId, entityId: req.run.entityId, stepId: req.stepId });
  await effects.get(`${req.run.workflowId}|${req.stepId}`)?.(tx, req);
};

const notices: { code: string; workflowId: string; runId?: string; key?: string; data?: unknown }[] = [];
const logLines: string[] = [];
const captureLog = Object.fromEntries(
  ['debug', 'info', 'warn', 'error'].map((level) => [
    level,
    (code: string, fields?: unknown) => logLines.push(`${level} ${code} ${JSON.stringify(fields ?? {})}`),
  ]),
) as never;

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;
let engine: ReturnType<typeof createWorkflowEngine>; // the end of a given visit hands on through the engine

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  engine = createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor,
    log: captureLog,
    notify: async (_tx, notice) => {
      notices.push(notice as never);
    },
    breaker: { fixedCapPerHour: CAP, baselineMultiplier: 10, softFraction: 1 },
    planFor: async () => ({ ...PLANS.plan1, automation_actions_month: PLAN_MAX }),
  });
}, 60_000);
afterAll(async () => {
  await root?.query('drop trigger if exists m16e_crash_trg on platform.work_item').catch(() => undefined);
  await t?.dispose();
});

// ---- builders of definitions ----------------------------------------------------------------------------------------------
const act = (id: string, action = 'assign'): Json => ({ id, type: 'action', action });
const wait = (id: string, durationMs: number): Json => ({ id, type: 'wait', durationMs });
const setup = (
  id: string,
  steps: Json[],
  o: { conditions?: Json[]; mode?: 'all' | 'any' | 'none'; title?: string } = {},
): Json => ({
  id,
  title: o.title ?? '',
  mode: o.mode ?? ((o.conditions ?? []).length > 0 ? 'all' : 'none'),
  conditions: o.conditions ?? [],
  steps,
});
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
  const tenant = await makeTenant(t.db, `Setups run ${name} ${++seq}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m16e-${seq}.example@example.invalid`,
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
/** a visit of the tenant: a row of the visits, booked, starting `inMs` from now (a negative number: it is over) */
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
// ---- the queue, events and runs -------------------------------------------------------------------------------------------
// the in-flight cap per tenant is raised, so that two single-slot workers really do hold two items of one tenant at once
const worker = (workerId: string, concurrency = 4) =>
  new WorkerPool(t.db, registry, clock, { pool: 'b', workerId, concurrency, inflightCapPerTenant: 8 });
async function drain(workerId = 'm16e') {
  for (let i = 0; i < 80; i++) if ((await worker(workerId).runOnce()).length === 0) return;
  throw new Error('queue did not drain');
}
const emitNow = (
  fx: Fx,
  recordId: string,
  type = VISIT,
  entityType: 'booking' | 'contact' = 'booking',
  version = 1,
): Promise<string> =>
  t.db.withTenant(fx.tenant.tenantId, (tx) =>
    bus.emit(tx, {
      type,
      origin: 'user',
      entityType,
      entityId: recordId,
      entityVersion: version,
      correlationId: uuidv7(),
    }),
  );
/** the application's own publish of a straight automation; its stored definition is then replaced below the application */
const publishStraight = (fx: Fx, steps: Json[] = [act('placeholder')], trigger = VISIT) =>
  inTenantAs(fx.tenant, fx.full, (tx, access) =>
    publishWorkflow(
      tx,
      { clock, access, automation, actor: fx.full, correlationId: uuidv7() },
      { name: `m16e-${uuidv7()}`, triggerEvent: trigger, definition: asDefinition({ steps }) },
    ),
  );
async function storeBelow(workflowId: string, definition: unknown, o: { liveToo?: boolean } = {}) {
  const json = JSON.stringify(definition);
  if (o.liveToo !== false)
    await root.query('update platform.workflow set definition = $2::jsonb where id = $1', [workflowId, json]);
  await root.query('update platform.workflow_version set definition = $2::jsonb where workflow_id = $1', [
    workflowId,
    json,
  ]);
}
/** an active automation with this definition (several Setups need the gate, which stays closed: stored below) */
async function activate(fx: Fx, definition: unknown, trigger = VISIT): Promise<string> {
  const wf = (await publishStraight(fx, [act('placeholder')], trigger)).id;
  await storeBelow(wf, definition);
  return wf;
}
const RUN_COLS = `id, setup_id, next_setup_id, state, reason, step_index, setup_checked_at, trigger_event_id,
  workflow_version, correlation_id, origin, chain_depth, created_at, deadline, grace_pending, entity_id`;
const runsOf = async (wf: string, rec: string) =>
  (
    await root.query(
      `select ${RUN_COLS} from platform.workflow_run where workflow_id = $1 and entity_id = $2 order by id`,
      [wf, rec],
    )
  ).rows;
const linesOf = async (runId: string): Promise<string[]> =>
  (
    await root.query(
      'select step_id, outcome_code from platform.workflow_run_step where run_id = $1 order by id',
      [runId],
    )
  ).rows.map((r) => `${r.step_id}:${r.outcome_code}`);
const scalar = async (query: string, args: unknown[] = []) =>
  Number((await root.query(query, args)).rows[0]?.n);
/** what was really done (committed): how often a step of the automation is in the action log */
const done = (wf: string, stepId: string) =>
  scalar('select count(*) as n from platform.workflow_action_log where workflow_id = $1 and step_id = $2', [
    wf,
    stepId,
  ]);
const noticesFor = (wf: string) => notices.filter((n) => n.workflowId === wf);
/** the event handler ran once and nothing else: run 1 exists and waits for its timer (the queue is emptied first) */
async function handleEventOnly(fx: Fx, rec: string) {
  await drain();
  const eventId = await emitNow(fx, rec);
  await worker('m16e-one', 1).runOnce();
  return eventId;
}
// ---- races: a held row lock makes both sides certain to be inside at once ----------------------------------------------------
async function holdRun(runId: string, whole = false) {
  const holder = await t.raw('postgres');
  await holder.query('begin');
  if (whole) await holder.query('lock table platform.workflow_run in access exclusive mode');
  else await holder.query('select id from platform.workflow_run where id = $1 for update', [runId]);
  let open = true;
  return {
    release: async () => {
      open = false;
      await holder.query('commit');
    },
    close: async () => {
      if (open) await holder.query('rollback'); // a failed test must not leave the run locked
    },
  };
}
/**
 * Two things that are certain to be inside at the same moment: `held` is a lock that both must wait for. The second starts only
 * once the first is really waiting for that lock, and the lock is released once both wait. No timing: every step waits for a
 * fact of the database, not for luck.
 */
async function racers(
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
  held: { release: () => Promise<void> },
) {
  const a = first();
  await untilWaiting(1);
  const b = second();
  await untilWaiting(2);
  await held.release();
  return Promise.all([a, b]);
}
/** a worker with one slot: it takes the next ready item */
const oneWorker = (name: string) => () => worker(name, 1).runOnce();
/** real time until at least `n` sessions of this database are really waiting for a lock */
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

// ====================================================================================================================
const DEF = {
  setups: [
    setup('s1', [act('a1'), wait('w1', HOUR), act('a2')]),
    setup('s2', [act('b1'), wait('w2', HOUR), act('b2')]),
  ],
};
const stateOf = (r: { setup_id: string | null; state: string; reason: string | null }) =>
  `${r.setup_id}:${r.state}:${r.reason}`;
const readyTimers = (ids: string[]) =>
  scalar(
    "select count(*) as n from platform.work_item where kind = $1 and state = 'ready' and ref_id = any($2::uuid[])",
    [WORKFLOW_TIMER_KIND, ids],
  );

describe('E1 a move of the business while a run of a coming visit hands on', () => {
  it('the run of the later Setup ends `tenant_moved` too: nothing about a coming visit waits and no timer of it is ready; runs about a past visit or a person stay waiting', async () => {
    const fx = await fixture('move');
    // what a move must leave alone: one run about a visit that is over, one about a person. Each waits at a wait.
    const keep = [wait('w', DAY), act('x')];
    const pastWf = (await publishStraight(fx, keep, PAST)).id;
    const personWf = (await publishStraight(fx, keep, PERSON)).id;
    const past = await visit(fx, -2 * HOUR);
    const person = uuidv7();
    await emitNow(fx, past, PAST);
    await emitNow(fx, person, PERSON, 'contact');
    await drain();
    expect((await runsOf(pastWf, past)).map((r) => r.state)).toEqual(['waiting']);
    expect((await runsOf(personWf, person)).map((r) => r.state)).toEqual(['waiting']);

    const wf = await activate(fx, DEF);
    const coming = await visit(fx, 2 * DAY);
    await handleEventOnly(fx, coming);
    const [run1] = await runsOf(wf, coming);
    expect(run1, 'run 1 waits for its first look, with Setup 2 still to start').toMatchObject({
      setup_id: 's1',
      state: 'waiting',
      next_setup_id: 's2',
    });
    const held = await holdRun(run1?.id);
    let moved = -1;
    try {
      await racers(
        oneWorker('m16e-tick'), // the tick of run 1 takes the lock queue first
        async () => {
          moved = await t.db.withTenant(fx.tenant.tenantId, (tx) => endRunsOfComingBookings(tx, clock));
        },
        held,
      );
    } finally {
      await held.close();
    }
    const runs = await runsOf(wf, coming);
    expect(runs.map((r) => `${r.setup_id}:${r.state}:${r.reason}:${r.next_setup_id}`)).toEqual([
      's1:exited:tenant_moved:null',
      's2:exited:tenant_moved:null',
    ]);
    expect(moved, 'both runs were counted').toBe(2);
    expect(await readyTimers([runs[1]?.id]), 'no timer of the later Setup is ready').toBe(0);
    // run 1's own timer is put back by the queue just after its look committed, so it may still be ready; when it comes it finds
    // the run ended and does nothing (an hour later: the wait of Setup 1 is over)
    clock.advance(2 * HOUR);
    await drain();
    expect(await done(wf, 'b1'), 'Setup 2 never acted in the old tenant').toBe(0);
    expect(await done(wf, 'a2'), 'nor did Setup 1 after its wait').toBe(0);
    expect((await runsOf(wf, coming)).map(stateOf), 'nothing changed or started').toEqual([
      's1:exited:tenant_moved',
      's2:exited:tenant_moved',
    ]);
    expect(
      (await runsOf(wf, coming)).filter((r) => r.state === 'waiting'),
      'nothing about the coming visit waits',
    ).toEqual([]);
    // control: what must stay, stays
    expect((await runsOf(pastWf, past)).map((r) => r.state)).toEqual(['waiting']);
    expect((await runsOf(personWf, person)).map((r) => r.state)).toEqual(['waiting']);
  });
});

describe('E2 a visit given to a person while a run of its pass hands on', () => {
  // The rule (the coordinator's, 2026-12-24): the given reminder runs end, and of the later Setups only those that are
  // themselves reminders about the same visit; a later Setup that is no reminder goes on, once.
  const reason = 'called_by_hand';
  const endGiven = (fx: Fx, ids: string[]) =>
    t.db.withTenant(fx.tenant.tenantId, (tx) => endReminderRuns(tx, clock.now(), ids, reason, engine.handOn));
  /** a reminder: a wait before the visit's start, then a transactional message (what `reminderShape` calls one) */
  const remind = (id: string, beforeMs: number): Json[] => [
    { id: `w_${id}`, type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -beforeMs },
    { id, type: 'action', action: 'send_message', params: { category: 'transactional' } },
  ];
  const THREE = {
    setups: [
      setup('s1', remind('r1', 2 * HOUR)),
      setup('s2', remind('r2', HOUR)),
      setup('s3', [act('task')]), // "make a task": no reminder, acts at once
    ],
  };
  const settledAfter = async (wf: string, rec: string) => {
    await drain();
    return runsOf(wf, rec);
  };

  it('the hand-on at the same moment: both reminder runs end with the same reason; the task Setup is started once and acts once', async () => {
    const fx = await fixture('given-race');
    const rec = await visit(fx, 2 * DAY);
    const wf = await activate(fx, THREE);
    await handleEventOnly(fx, rec);
    const [run1] = await runsOf(wf, rec);
    const held = await holdRun(run1?.id);
    let returned: string[] = [];
    try {
      await racers(
        oneWorker('m16e-tick'),
        async () => {
          returned = await endGiven(fx, [run1?.id]);
        },
        held,
      );
    } finally {
      await held.close();
    }
    const runs = await settledAfter(wf, rec);
    const of = (id: string) => runs.filter((r) => r.setup_id === id);
    expect(of('s1').map(stateOf)).toEqual([`s1:exited:${reason}`]);
    expect(of('s2').map(stateOf), 'the later reminder ended with it').toEqual([`s2:exited:${reason}`]);
    expect(returned, 'the given run is named, for the list staff act on').toContain(run1?.id);
    expect(of('s3'), 'the task Setup is started once').toHaveLength(1);
    expect(of('s3')[0]?.state).toBe('completed');
    expect(await done(wf, 'task'), 'and acts once').toBe(1);
    expect(runs.filter((r) => r.state === 'waiting')).toEqual([]);
    // the timer of the run that was ticked is put back by the queue after its look: it may be ready, and does nothing when it comes
    expect(await readyTimers(runs.filter((r) => r.setup_id !== 's1').map((r) => r.id))).toBe(0);
    clock.advance(3 * HOUR);
    await drain();
    expect(await done(wf, 'task'), 'a late timer starts and does nothing').toBe(1);
    expect((await runsOf(wf, rec)).map(stateOf), 'nothing changed').toEqual([
      `s1:exited:${reason}`,
      `s2:exited:${reason}`,
      's3:completed:null',
    ]);
  });

  it('control: ended first, the tick finds its run ended: no reminder runs on, and the task Setup is still started once', async () => {
    const fx = await fixture('given-first');
    const rec = await visit(fx, 2 * DAY);
    const wf = await activate(fx, THREE);
    await handleEventOnly(fx, rec);
    const [run1] = await runsOf(wf, rec);
    const held = await holdRun(run1?.id);
    try {
      await racers(() => endGiven(fx, [run1?.id]), oneWorker('m16e-late-tick'), held);
    } finally {
      await held.close();
    }
    const runs = await settledAfter(wf, rec);
    const of = (id: string) => runs.filter((r) => r.setup_id === id);
    expect(of('s1').map(stateOf)).toEqual([`s1:exited:${reason}`]);
    for (const r of of('s2'))
      expect(stateOf(r), 'a later reminder is never left running').toBe(`s2:exited:${reason}`);
    expect(of('s3'), 'the task Setup is started once').toHaveLength(1);
    expect(await done(wf, 'task')).toBe(1);
    expect(runs.filter((r) => r.state === 'waiting')).toEqual([]);
  });

  it('everything already waits: the two reminders end with the same reason, the task Setup keeps waiting and acts once when its time comes; another automation on the visit is left', async () => {
    const fx = await fixture('given-later');
    const rec = await visit(fx, 2 * DAY);
    const wf = await activate(fx, {
      setups: [
        setup('s1', remind('r1', 2 * HOUR)),
        setup('s2', remind('r2', HOUR)),
        setup('s3', [wait('w3', HOUR), act('task')]),
      ],
    });
    const other = await activate(fx, { setups: [setup('o1', remind('ro', HOUR))] });
    await handleEventOnly(fx, rec);
    const before = await settledAfter(wf, rec);
    expect(before.map((r) => `${r.setup_id}:${r.state}`)).toEqual(['s1:waiting', 's2:waiting', 's3:waiting']);
    expect((await runsOf(other, rec)).map((r) => r.state)).toEqual(['waiting']);
    const ended = await endGiven(fx, [before[0]?.id]);
    expect([...ended].sort(), 'the two reminders, not the task').toEqual(
      [before[0]?.id, before[1]?.id].sort(),
    );
    expect((await runsOf(wf, rec)).map(stateOf)).toEqual([
      `s1:exited:${reason}`,
      `s2:exited:${reason}`,
      's3:waiting:null',
    ]);
    expect(
      (await runsOf(other, rec)).map((r) => r.state),
      'another automation is left alone',
    ).toEqual(['waiting']);
    expect(await done(wf, 'task'), 'not yet').toBe(0);
    clock.advance(HOUR + MIN);
    await drain();
    expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:exited',
      's2:exited',
      's3:completed',
    ]);
    expect(await done(wf, 'task'), 'the task acted once').toBe(1);
  });

  it('the end does not touch the next_setup_id of a run that is no longer waiting', async () => {
    const fx = await fixture('given-untouched');
    const rec = await visit(fx, 2 * DAY);
    const wf = await activate(fx, THREE);
    await handleEventOnly(fx, rec);
    const [run1] = await runsOf(wf, rec);
    // a run that already ended, still holding the Setup it owes: the end of another run of the visit leaves it as it is
    await root.query(
      "update platform.workflow_run set state = 'exited', reason = 'completed_elsewhere' where id = $1",
      [run1?.id],
    );
    const before = (await runsOf(wf, rec))[0]?.next_setup_id;
    expect(before).toBe('s2');
    await endGiven(fx, [run1?.id]);
    expect((await runsOf(wf, rec))[0]?.next_setup_id).toBe(before);
  });
});

describe('E3 the next Setup cannot be found at the hand-on', () => {
  it('one history line on the run, one notice for staff, no new run, nothing but codes', async () => {
    const fx = await fixture('ghost');
    const rec = await visit(fx, 2 * DAY);
    const wf = await activate(fx, {
      setups: [setup('s1', [act('a1')], { title: TITLE }), setup('s2', [act('b1')], { title: TITLE })],
    });
    await handleEventOnly(fx, rec);
    const [run1] = await runsOf(wf, rec);
    // the pinned version has no Setup of this id: the pass was told to start one that is not there
    await root.query("update platform.workflow_run set next_setup_id = 'ghost_setup' where id = $1", [
      run1?.id,
    ]);
    const told = noticesFor(wf).length;
    await drain();
    const runs = await runsOf(wf, rec);
    expect(
      runs.map((r) => `${r.setup_id}:${r.state}:${r.next_setup_id}`),
      'no new run',
    ).toEqual(['s1:completed:null']);
    expect(await done(wf, 'a1')).toBe(1);
    expect(await done(wf, 'b1'), 'Setup 2 did not run on a guess').toBe(0);
    const lines = await linesOf(run1?.id);
    expect(
      lines.filter((l) => l === 'ghost_setup:setup_not_found'),
      'one line, by the id of the missing Setup',
    ).toHaveLength(1);
    const fresh = noticesFor(wf).slice(told);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({
      code: 'automation.setups_not_started',
      workflowId: wf,
      runId: run1?.id,
      data: { reason: 'setup_not_found' },
    });
    expect(
      logLines.filter((l) => l.includes('automation.setups_not_started') && l.includes('setup_not_found')),
    ).toHaveLength(1);
    // codes and ids only: a Setup's title is in none of it
    const everything = JSON.stringify([
      fresh,
      lines,
      logLines,
      await root.query('select * from platform.workflow_run_step where run_id = $1', [run1?.id]),
    ]);
    expect(everything).not.toContain(TITLE);
    // control: a pass whose next Setup IS there hands on and says nothing of the kind
    const rec2 = await visit(fx, 3 * DAY);
    await emitNow(fx, rec2);
    await drain();
    expect((await runsOf(wf, rec2)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:completed',
      's2:completed',
    ]);
    expect(noticesFor(wf).slice(told)).toHaveLength(1);
  });
});

// ====================================================================================================================
describe('E4 the last attempt of a run that cannot go on still hands on, once', () => {
  const LAST = 9; // `failures` of an item whose next failure is its tenth, and last, attempt (maxAttempts 10)
  const two = { setups: [setup('s1', [act('a1')]), setup('s2', [act('b1')])] };
  const timerOf = async (runId: string) =>
    (
      await root.query(
        'select id, state, last_error_code, failures from platform.work_item where kind = $1 and ref_id = $2',
        [WORKFLOW_TIMER_KIND, runId],
      )
    ).rows[0] as { id: string; state: string; last_error_code: string | null; failures: number };
  const lastAttempt = (runId: string) =>
    root.query('update platform.work_item set failures = $3 where kind = $1 and ref_id = $2', [
      WORKFLOW_TIMER_KIND,
      runId,
      LAST,
    ]);
  const staffRetry = (runId: string) =>
    root.query(
      "update platform.work_item set state = 'ready', failures = 0, finished_at = null, not_before = $2 where kind = $3 and ref_id = $1",
      [runId, clock.now(), WORKFLOW_TIMER_KIND],
    );
  /** until a fact shows in the database (the work happens in the handler after the pool has given up on it) */
  async function untilTrue(what: string, fact: () => Promise<boolean>) {
    for (let i = 0; i < 400; i++) {
      if (await fact()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`never became true: ${what}`);
  }
  /** the work queue's own limit for one look at an item is 20 seconds of real time: here a short one, for the timer only */
  const realSetTimeout = globalThis.setTimeout;
  const shortLimits = () => {
    globalThis.setTimeout = ((fn: () => void, ms?: number) =>
      realSetTimeout(fn, ms === 20_000 ? 150 : ms)) as typeof setTimeout;
    return () => {
      globalThis.setTimeout = realSetTimeout;
    };
  };
  afterAll(() => {
    globalThis.setTimeout = realSetTimeout;
  });

  it('the last attempt TIMES OUT: the pool gives the item up as dead, and when the handler ends the next Setup starts, once; a staff retry afterwards starts nothing twice', async () => {
    const fx = await fixture('timeout');
    const rec = await visit(fx, 2 * DAY);
    const wf = await activate(fx, two);
    let hang = true;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    onStep(wf, 'a1', async () => {
      if (!hang) return;
      await gate; // the look at the run takes longer than the queue allows
      throw new Error('the look ended too late');
    });
    await handleEventOnly(fx, rec);
    const [run1] = await runsOf(wf, rec);
    await lastAttempt(run1?.id);
    const restore = shortLimits();
    try {
      await worker('m16e-slow', 1).runOnce();
    } finally {
      restore();
    }
    expect(await timerOf(run1?.id), 'the pool recorded the timeout as the last attempt').toMatchObject({
      state: 'dead',
      last_error_code: 'timeout',
    });
    expect(await runsOf(wf, rec), 'nothing was handed on while the handler still hangs').toHaveLength(1);
    open(); // the handler ends: its transaction is rolled back, and it hands on in one of its own
    await untilTrue('Setup 2 has its run', async () => (await runsOf(wf, rec)).length === 2);
    await drain();
    expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:waiting',
      's2:completed',
    ]);
    expect(await done(wf, 'b1'), 'Setup 2 ran once').toBe(1);
    expect(await done(wf, 'a1'), 'the rolled-back look left no log row').toBe(0);
    // staff mend and retry: Setup 1 finishes, and Setup 2 is not started a second time
    hang = false;
    await staffRetry(run1?.id);
    await drain();
    expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:completed',
      's2:completed',
    ]);
    expect(await done(wf, 'a1')).toBe(1);
    expect(await done(wf, 'b1'), 'still once').toBe(1);
    const run2 = (await runsOf(wf, rec))[1];
    expect(
      await scalar('select count(*) as n from platform.work_item where kind = $1 and ref_id = $2', [
        WORKFLOW_TIMER_KIND,
        run2?.id,
      ]),
      'one timer for Setup 2',
    ).toBe(1);
  });

  it('the hand-on FAILS on the last attempt: the item is dead, one history line and one notice say that Setup 2 was not started (codes only); a staff retry then starts it, once', async () => {
    const fx = await fixture('hand-on-fails');
    const rec = await visit(fx, 2 * DAY);
    const wf = await activate(fx, {
      setups: [setup('s1', [act('boom')], { title: TITLE }), setup('s2', [act('b1')], { title: TITLE })],
    });
    let broken = true;
    onStep(wf, 'boom', async () => {
      if (broken) throw new Error('the step always fails');
    });
    // a database trigger refuses the run of Setup 2 of this tenant: the hand-on cannot be written
    await root.query('create table if not exists public.m16e_block (tenant_id uuid primary key)');
    await root.query(`
      create or replace function public.m16e_block_fn() returns trigger language plpgsql security definer as $fn$
      begin
        if new.setup_id = 's2' and exists (select 1 from public.m16e_block b where b.tenant_id = new.tenant_id) then
          raise exception 'm16e: the run of Setup 2 cannot be written';
        end if;
        return new;
      end $fn$`);
    await root.query('drop trigger if exists m16e_block_trg on platform.workflow_run');
    await root.query(
      'create trigger m16e_block_trg before insert on platform.workflow_run for each row execute function public.m16e_block_fn()',
    );
    await root.query('insert into public.m16e_block (tenant_id) values ($1)', [fx.tenant.tenantId]);
    const told = noticesFor(wf).length;
    try {
      await handleEventOnly(fx, rec);
      const [run1] = await runsOf(wf, rec);
      await lastAttempt(run1?.id);
      await drain();
      expect(await timerOf(run1?.id), 'the failure stays loud').toMatchObject({ state: 'dead' });
      const runs = await runsOf(wf, rec);
      expect(
        runs.map((r) => `${r.setup_id}:${r.state}:${r.next_setup_id}`),
        'no run for Setup 2; Setup 1 still holds it',
      ).toEqual(['s1:waiting:s2']);
      const lines = await linesOf(run1?.id);
      expect(
        lines.filter((l) => l === 's2:hand_on_failed'),
        'one history line',
      ).toHaveLength(1);
      const fresh = noticesFor(wf).slice(told);
      expect(fresh).toHaveLength(1);
      expect(fresh[0]).toMatchObject({
        code: 'automation.setups_not_started',
        workflowId: wf,
        runId: run1?.id,
        data: { reason: 'hand_on_failed' },
      });
      expect(JSON.stringify([fresh, lines, logLines])).not.toContain(TITLE);
      // staff retry once the cause is gone: Setup 1 finishes and Setup 2 starts, once
      broken = false;
      await root.query('delete from public.m16e_block where tenant_id = $1', [fx.tenant.tenantId]);
      await staffRetry(run1?.id);
      await drain();
      expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
        's1:completed',
        's2:completed',
      ]);
      expect(await done(wf, 'b1')).toBe(1);
    } finally {
      await root.query('delete from public.m16e_block where tenant_id = $1', [fx.tenant.tenantId]);
      await root.query('drop trigger if exists m16e_block_trg on platform.workflow_run');
    }
  });
});
