// M16-08a2 part 1 (PADR-051, PADR-101 amendment 2): the engine runs an automation Setup by Setup. Written before the code,
// from the task's criteria, the approved plan and its DECIDED CHANGES (docs/build/TASKS-M16.md, M16-08a2).
//
//   One run per Setup. `platform.workflow_run` gets `setup_id` (null: written before this, read as the first Setup),
//   `next_setup_id` (the Setup this run must still start; null: nothing to hand on) and `setup_checked_at`. The run of a
//   Setup that reaches its first pause (a wait, a hold) or its end starts the NEXT Setup in the same transaction.
//   Conditions of a Setup are judged once, in its first tick, before step 1. The publish gate stays CLOSED in this part, so
//   every definition with several Setups is stored below the application (root SQL), as `storeBelow` does.
//
// Criteria (task file) and the plan's test list, and where each is proved:
//   C1 "two matching Setups run in order, the second sees the first one's field change"      -> `order`
//   C2 "a wait in Setup 1 does not delay Setup 2"                                            -> `a wait or a hold`
//   C3 "any runs once, all needs every one"                                                  -> `conditions`
//   C4 "a stop between two Setups is finished by the next try, nothing done twice"           -> `a crash`
//   C5 "the same event twice or two workers start each Setup once"                           -> `the same event`, `two workers`
//   C6 "a six-month recall waiting since before the migration ends after it, once"           -> `a run from before`
//   plan 4  a Setup whose own action makes its condition false still finishes its steps       -> `judged once`
//   plan 7  a second event while a pass is handing on, and while only Setup 1 waits            -> `a second event`
//   plan 10 erasure, merge, archive, cancel at publish at the same moment as a hand-on         -> `ended from outside`
//   plan 11 pause and breaker in the middle of a pass; a late step is dropped                  -> `pause and breaker`
//   plan 12 Setup 1 fails on every attempt: Setup 2 still runs, Setup 1 is a dead letter      -> `a Setup that fails`
//   plan 15 a planted Setup title appears in no run, line, log, notice or audit row            -> `no Setup title`
//   (plan 9 is dropped by the orchestrator; plan 13 and 14 and the hourly marketing cap are in
//    test/workflow-setups-run-visits.test.ts, which needs bookings and the real send path.)
//
// What this file does NOT cover: the publish gate (part 3), reminders set up again and reports (part 2), the HTTP contract of
// `setup_id` (test/workflow-api.test.ts), the late-event / trigger-filter / chain-depth judgement "once per event for all
// Setups" (no test of its own), and a crash INSIDE the one transaction before the hand-on is written (a rollback is proved by a
// database trigger that fails the completion of the tick, which comes last in the transaction).
//
// Assumptions the plan leaves open (said in the report): a run of the FIRST Setup written by the new code carries that Setup's
// id (not null); a Setup's condition lines are named by the condition's id with `condition_true` / `condition_false` (`setup_condition_false` since M16-08d B4) /
// `blocked_*`; the work item of a run whose Setup keeps failing is `dead` after 10 attempts.
//
// Races use separate connections and a held row lock, so both sides are certain to be inside at once; a few are repeated.
// Real PostgreSQL. Synthetic data only; time from the TestClock.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActionExecutor,
  createWorkflowEngine,
  publishWorkflow,
  WORKFLOW_EVENT_KIND,
  WORKFLOW_TIMER_KIND,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import {
  archiveWorkflow,
  editDraft,
  pauseWorkflow,
  publishDraft,
  resumeWorkflow,
} from '../src/platform/automation/lifecycle.ts';
import { exitRunsOfRecord } from '../src/platform/automation/records.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { periodOf } from '../src/platform/automation/usage.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import {
  applyFieldValues,
  catalogueFor,
  catalogueId,
  createFieldDefinition,
  type FieldDefinition,
} from '../src/platform/fields/index.ts';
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

const INQ = 'm16r.inquiry_event';
automation.registerTrigger({
  name: 'm16r_inquiry_event',
  module: 'tests',
  eventType: INQ,
  entityType: 'inquiry',
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
for (const [name, kind, transactional] of [
  ['m16r_assign', 'assign', false], // held by an exhausted allowance
  ['m16r_note', 'notify_staff', true], // never held by it
  ['m16r_field', 'change_field', false],
] as const)
  automation.registerAction({
    name,
    module: 'tests',
    kind,
    guards: ['record_state'],
    expiry: { dropAfterMs: DAY },
    idempotencyKey: 'run_step_anchor',
    writesVia: 'tests',
    pool: 'b',
    permissions: [],
    noPermissionReason: 'a test action with no real permission behind it',
    emits: [],
    noEmitReason: 'a test fixture publishes no business event',
    transactional,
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
const order = (workflowId: string, entityId: string) =>
  acted.filter((a) => a.workflowId === workflowId && a.entityId === entityId).map((a) => a.stepId);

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

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  createWorkflowEngine({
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
  await root?.query('drop trigger if exists m16r_crash_trg on platform.work_item').catch(() => undefined);
  await t?.dispose();
});

// ---- builders of definitions ----------------------------------------------------------------------------------------------
const act = (id: string, action = 'assign'): Json => ({ id, type: 'action', action });
const note = (id: string): Json => act(id, 'notify_staff'); // transactional: the allowance never holds it
const wait = (id: string, durationMs: number): Json => ({ id, type: 'wait', durationMs });
const ZERO_FIELD = `inquiry.cf_${'0'.repeat(32)}`; // a field that exists nowhere
const fieldCondition = (id: string, field: string, op = 'is_set'): Json => ({
  id,
  type: 'condition',
  kind: 'field',
  field,
  op,
});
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
  seg: FieldDefinition;
  flag: FieldDefinition;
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
    email: `m16r-${seq}.example@example.invalid`,
  });
  const full: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, full, ['workflows.manage', 'workflows.publish']);
  const field = (key: string) =>
    inTenantAs(tenant, full, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        catalogue,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        { entityType: 'inquiry', label: key, key, type: 'text', permission: null, filterable: true },
      ),
    );
  return { tenant, full, seg: await field('segment'), flag: await field('flag') };
}
/** one field value of one record, through the real fields module (so the typed index row is the real one) */
async function setValue(tx: TenantTx, fx: Fx, def: FieldDefinition, recordId: string, value: string) {
  const access = createAccess({ tx, catalogue, actor: fx.full, clock });
  await applyFieldValues(tx, clock, {
    entityType: def.entityType,
    recordId,
    current: {},
    changes: { [def.id]: value },
    grants: await access.grants(),
    catalogue: await catalogueFor(tx, catalogue, def.entityType),
  });
}
const writeValue = (fx: Fx, def: FieldDefinition, recordId: string, value: string) =>
  t.db.withTenant(fx.tenant.tenantId, (tx) => setValue(tx, fx, def, recordId, value));

// ---- the queue, events and runs -------------------------------------------------------------------------------------------
// the in-flight cap per tenant is raised, so that two single-slot workers really do hold two items of one tenant at once
const worker = (workerId: string, concurrency = 4) =>
  new WorkerPool(t.db, registry, clock, {
    pool: 'b',
    workerId,
    concurrency,
    inflightCapPerTenant: 8,
    // the longest wait after a failure, never a random one: a draw of zero would run two attempts in one drain
    random: (max) => max - 1,
  });
async function drain(workerId = 'm16r') {
  for (let i = 0; i < 80; i++) if ((await worker(workerId).runOnce()).length === 0) return;
  throw new Error('queue did not drain');
}
const emitNow = (fx: Fx, recordId: string, version = 1): Promise<string> =>
  t.db.withTenant(fx.tenant.tenantId, (tx) =>
    bus.emit(tx, {
      type: INQ,
      origin: 'user',
      entityType: 'inquiry',
      entityId: recordId,
      entityVersion: version,
      correlationId: uuidv7(),
    }),
  );
/** the application's own publish of a straight automation; its stored definition is then replaced below the application */
const publishStraight = (fx: Fx, steps: Json[] = [act('placeholder')]) =>
  inTenantAs(fx.tenant, fx.full, (tx, access) =>
    publishWorkflow(
      tx,
      { clock, access, automation, actor: fx.full, correlationId: uuidv7() },
      { name: `m16r-${uuidv7()}`, triggerEvent: INQ, definition: asDefinition({ steps }) },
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
async function activate(fx: Fx, definition: unknown): Promise<string> {
  const wf = (await publishStraight(fx)).id;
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
const bySetup = async (wf: string, rec: string) => {
  const rows = await runsOf(wf, rec);
  return Object.fromEntries(rows.map((r) => [r.setup_id ?? 'null', r])) as Record<
    string,
    (typeof rows)[number]
  >;
};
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
const loggedTotal = (wf: string) =>
  scalar('select count(*) as n from platform.workflow_action_log where workflow_id = $1', [wf]);
const timerItems = (runId: string) =>
  root
    .query(
      'select state, last_error_code, failures from platform.work_item where kind = $1 and ref_id = $2',
      [WORKFLOW_TIMER_KIND, runId],
    )
    .then((r) => r.rows);
const noticesFor = (wf: string) => notices.filter((n) => n.workflowId === wf);
/** the event handler ran once and nothing else: run 1 exists and waits for its timer (the queue is emptied first) */
async function handleEventOnly(fx: Fx, rec: string, version = 1) {
  await drain();
  const eventId = await emitNow(fx, rec, version);
  await worker('m16r-one', 1).runOnce();
  return eventId;
}
/** the allowance is used up and its grace is over: a step of a kind that is not transactional is held */
async function exhaustAllowance(fx: Fx) {
  await root.query(
    `insert into platform.usage_counter (tenant_id, name, period, used, warned, over_since, updated_at)
     values ($1, 'automation_actions_month', $2::date, $3, 100, $4, $5)
     on conflict (tenant_id, name, period) do update set used = excluded.used, warned = 100, over_since = excluded.over_since`,
    [
      fx.tenant.tenantId,
      periodOf(clock.now()),
      PLAN_MAX,
      new Date(clock.now().getTime() - 8 * DAY),
      clock.now(),
    ],
  );
}
const liftAllowance = (fx: Fx) =>
  root.query(
    'update platform.usage_counter set used = 0, warned = 0, over_since = null where tenant_id = $1',
    [fx.tenant.tenantId],
  );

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
 * Two single-slot workers that are certain to be inside their handlers at the same moment: `held` is a lock that both of them
 * must wait for. The second worker starts only once the first one is really waiting for that lock (so it has claimed its item
 * and the second cannot pick the same one); when the second waits too, the lock is released and both go on together. No timing:
 * every step waits for a fact of the database, not for luck.
 */
async function racers(names: [string, string], held: { release: () => Promise<void> }) {
  const first = worker(names[0], 1).runOnce();
  await untilWaiting(1);
  const second = worker(names[1], 1).runOnce();
  await untilWaiting(2);
  await held.release();
  return Promise.all([first, second]);
}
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
/** a second copy of a ready timer item of the run: what a resume, a lease that ran out or an operator can leave */
async function copyTimerItem(runId: string) {
  await root.query(
    `insert into platform.work_item (tenant_id, kind, pool, priority, ordering_key, dedupe_key, runs_in_maintenance,
                                    runs_when_suspended, not_before, ref_type, ref_id, correlation_id)
     select tenant_id, kind, pool, priority, ordering_key, null, runs_in_maintenance, runs_when_suspended,
            not_before, ref_type, ref_id, correlation_id
       from platform.work_item where kind = $1 and ref_id = $2 and state = 'ready' limit 1`,
    [WORKFLOW_TIMER_KIND, runId],
  );
}

// ====================================================================================================================
describe('order: one run per Setup, each started when the one before has paused or ended', () => {
  it('two matching Setups run in order, and the second is judged AFTER the first, on what the first did', async () => {
    const fx = await fixture('order');
    const rec = uuidv7();
    const wf = await activate(fx, {
      setups: [
        setup('s1', [act('set_seg')], { title: 'First' }),
        // true only once Setup 1 has set the field: judged before Setup 1 it would be false
        setup('s2', [act('after_seg')], { conditions: [fieldCondition('seg_set', catalogueId(fx.seg))] }),
      ],
    });
    onStep(wf, 'set_seg', (tx) => setValue(tx, fx, fx.seg, rec, 'vip'));
    const eventId = await emitNow(fx, rec);
    await drain();

    const runs = await bySetup(wf, rec);
    expect(Object.keys(runs).sort()).toEqual(['s1', 's2']);
    expect(runs.s1).toMatchObject({ state: 'completed', reason: null, next_setup_id: null });
    expect(runs.s2).toMatchObject({ state: 'completed', reason: null, next_setup_id: null });
    expect(runs.s2?.setup_checked_at, 'its conditions were judged, once').not.toBeNull();
    expect(order(wf, rec)).toEqual(['set_seg', 'after_seg']); // in order, each once
    expect(await done(wf, 'set_seg')).toBe(1);
    expect(await done(wf, 'after_seg')).toBe(1);
    // both runs are about the same event: what the first one knew, the second one has too
    for (const col of [
      'trigger_event_id',
      'workflow_version',
      'correlation_id',
      'origin',
      'chain_depth',
      'entity_id',
    ])
      expect(runs.s2?.[col], col).toEqual(runs.s1?.[col]);
    expect(runs.s1?.trigger_event_id).toBe(eventId);
    // the clock the step windows and the deadline count from is the event's, not the moment Setup 2 started
    expect(new Date(runs.s2?.created_at).getTime()).toBe(new Date(runs.s1?.created_at).getTime());
    expect(new Date(runs.s2?.deadline).getTime()).toBe(new Date(runs.s1?.deadline).getTime());
  });

  it('the same two Setups where Setup 1 does NOT change the field: Setup 2 is not matched and its step never runs (the condition is live)', async () => {
    const fx = await fixture('order-control');
    const rec = uuidv7();
    const wf = await activate(fx, {
      setups: [
        setup('s1', [act('set_nothing')]),
        setup('s2', [act('after_seg')], { conditions: [fieldCondition('seg_set', catalogueId(fx.seg))] }),
      ],
    });
    await emitNow(fx, rec);
    await drain();
    const runs = await bySetup(wf, rec);
    expect(runs.s1).toMatchObject({ state: 'completed' });
    expect(runs.s2).toMatchObject({ state: 'exited', reason: 'setup_not_matched' });
    expect(order(wf, rec)).toEqual(['set_nothing']);
    expect(await done(wf, 'after_seg')).toBe(0);
  });

  it('a definition with one Setup in the new form writes exactly one run, with nothing to hand on', async () => {
    const fx = await fixture('order-single');
    const rec = uuidv7();
    const wf = await activate(fx, { setups: [setup('s1', [act('only')])] });
    await emitNow(fx, rec);
    await drain();
    expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}:${r.next_setup_id}`)).toEqual([
      's1:completed:null',
    ]);
  });
});

// ====================================================================================================================
describe('a wait or a hold in Setup 1 does not delay Setup 2', () => {
  it('a wait: Setup 2 acts at once, Setup 1 acts when its wait is over, each once', async () => {
    const fx = await fixture('wait');
    const rec = uuidv7();
    const wf = await activate(fx, {
      setups: [setup('s1', [wait('w', 2 * HOUR), act('late1')]), setup('s2', [act('now2')])],
    });
    await emitNow(fx, rec);
    await drain();
    let runs = await bySetup(wf, rec);
    expect(runs.s1).toMatchObject({ state: 'waiting', next_setup_id: null }); // it handed on at its first pause
    expect(runs.s2).toMatchObject({ state: 'completed' });
    expect(order(wf, rec)).toEqual(['now2']);

    clock.advance(2 * HOUR + MIN);
    await drain();
    runs = await bySetup(wf, rec);
    expect(runs.s1).toMatchObject({ state: 'completed' });
    expect(order(wf, rec)).toEqual(['now2', 'late1']);
    expect(await done(wf, 'late1')).toBe(1);
    expect(await done(wf, 'now2')).toBe(1);
    expect(await runsOf(wf, rec), 'no run was added by the wake-up').toHaveLength(2);
  });

  it('a hold by the allowance: a step of Setup 1 held for a used-up allowance does not hold a transactional step of Setup 2; when the allowance is back, Setup 1 goes once', async () => {
    const fx = await fixture('allowance');
    const rec = uuidv7();
    const wf = await activate(fx, {
      setups: [setup('s1', [act('held1')]), setup('s2', [note('reminder2')])],
    });
    await exhaustAllowance(fx);
    await emitNow(fx, rec);
    await drain();
    let runs = await bySetup(wf, rec);
    expect(runs.s1).toMatchObject({ state: 'waiting', next_setup_id: null });
    expect(await linesOf(runs.s1?.id)).toEqual(['held1:held_allowance']);
    expect(runs.s2).toMatchObject({ state: 'completed' });
    expect(order(wf, rec)).toEqual(['reminder2']);

    await liftAllowance(fx);
    clock.advance(HOUR + MIN);
    await drain();
    runs = await bySetup(wf, rec);
    expect(runs.s1).toMatchObject({ state: 'completed' });
    expect(order(wf, rec)).toEqual(['reminder2', 'held1']);
    expect(await done(wf, 'held1')).toBe(1);
    expect(await runsOf(wf, rec)).toHaveLength(2);
  });
});

// ====================================================================================================================
describe('conditions: judged once per Setup, before its first step; every one is read', () => {
  const GHOST = fieldCondition('c_ghost', ZERO_FIELD);
  type Want = 'runs' | 'not_matched' | 'blocked';
  const cases: {
    name: string;
    mode: 'all' | 'any';
    seg: boolean;
    flag: boolean;
    ghost: boolean;
    want: Want;
  }[] = [
    { name: 'any, both true: acts, once', mode: 'any', seg: true, flag: true, ghost: false, want: 'runs' },
    { name: 'any, one true: acts', mode: 'any', seg: true, flag: false, ghost: false, want: 'runs' },
    {
      name: 'any, none true: not matched',
      mode: 'any',
      seg: false,
      flag: false,
      ghost: false,
      want: 'not_matched',
    },
    { name: 'all, both true: acts', mode: 'all', seg: true, flag: true, ghost: false, want: 'runs' },
    {
      name: 'all, one false: not matched',
      mode: 'all',
      seg: true,
      flag: false,
      ghost: false,
      want: 'not_matched',
    },
    {
      name: 'any, one true and one unreadable: blocked, not acting',
      mode: 'any',
      seg: true,
      flag: false,
      ghost: true,
      want: 'blocked',
    },
    {
      name: 'all, one false and one unreadable: blocked, not "not matched"',
      mode: 'all',
      seg: false,
      flag: false,
      ghost: true,
      want: 'blocked',
    },
  ];
  it.each(cases)('$name; the next Setup runs either way', async (c) => {
    const fx = await fixture('conditions');
    const rec = uuidv7();
    if (c.seg) await writeValue(fx, fx.seg, rec, 'x');
    if (c.flag) await writeValue(fx, fx.flag, rec, 'y');
    const conditions = [
      fieldCondition('c_seg', catalogueId(fx.seg)),
      fieldCondition('c_flag', catalogueId(fx.flag)),
      ...(c.ghost ? [GHOST] : []),
    ];
    const wf = await activate(fx, {
      setups: [setup('s1', [act('a1')], { mode: c.mode, conditions }), setup('s2', [act('b1')])],
    });
    const told = noticesFor(wf).length;
    await emitNow(fx, rec);
    await drain();
    const runs = await bySetup(wf, rec);
    expect(runs.s2, 'the next Setup runs whatever became of this one').toMatchObject({ state: 'completed' });
    expect(await done(wf, 'b1')).toBe(1);
    const lines = await linesOf(runs.s1?.id);
    if (c.want === 'runs') {
      expect(runs.s1).toMatchObject({ state: 'completed', reason: null });
      expect(await done(wf, 'a1'), 'the Setup acts once, however many conditions are true').toBe(1);
      expect(runs.s1?.setup_checked_at).not.toBeNull();
      expect(lines).toContain(c.seg ? 'c_seg:condition_true' : 'c_flag:condition_true');
    } else if (c.want === 'not_matched') {
      expect(runs.s1).toMatchObject({ state: 'exited', reason: 'setup_not_matched' });
      expect(await done(wf, 'a1')).toBe(0);
      expect(runs.s1?.setup_checked_at).not.toBeNull();
      expect(lines).toContain(c.seg ? 'c_flag:setup_condition_false' : 'c_seg:setup_condition_false');
    } else {
      expect(runs.s1).toMatchObject({ state: 'blocked', reason: 'blocked_unknown_field' });
      expect(await done(wf, 'a1')).toBe(0);
      expect(lines).toContain('c_ghost:blocked_unknown_field');
      // staff are told once, with a code and no text of the tenant
      const fresh = noticesFor(wf).slice(told);
      expect(fresh).toHaveLength(1);
      expect(fresh[0]).toMatchObject({ code: 'automation.run_blocked', runId: runs.s1?.id });
    }
  });

  it('a Setup with no conditions (mode none) acts without a judgement; a condition is read on the record of THIS event only', async () => {
    const fx = await fixture('conditions-record');
    const [withValue, without] = [uuidv7(), uuidv7()];
    await writeValue(fx, fx.seg, withValue, 'x');
    const wf = await activate(fx, {
      setups: [setup('s1', [act('a1')], { conditions: [fieldCondition('c_seg', catalogueId(fx.seg))] })],
    });
    await emitNow(fx, withValue);
    await emitNow(fx, without);
    await drain();
    expect((await bySetup(wf, withValue)).s1).toMatchObject({ state: 'completed' });
    expect((await bySetup(wf, without)).s1).toMatchObject({ state: 'exited', reason: 'setup_not_matched' });
    expect(order(wf, withValue)).toEqual(['a1']);
    expect(order(wf, without)).toEqual([]);
  });
});

// ====================================================================================================================
describe('judged once: a Setup whose own action makes its condition false still finishes its steps', () => {
  /** a Setup that matches while the field is empty, and whose first step fills it */
  const flipping = (fx: Fx, rest: Json[]) => ({
    setups: [
      setup('s1', [note('flip'), ...rest], {
        conditions: [fieldCondition('c_empty', catalogueId(fx.seg), 'is_empty')],
      }),
    ],
  });

  it('after a hold by the allowance: the condition is not read again, the held step goes, no "not matched"', async () => {
    const fx = await fixture('flip-hold');
    const rec = uuidv7();
    const wf = await activate(fx, flipping(fx, [act('late')]));
    onStep(wf, 'flip', (tx) => setValue(tx, fx, fx.seg, rec, 'taken'));
    await exhaustAllowance(fx);
    await emitNow(fx, rec);
    await drain();
    let run = (await bySetup(wf, rec)).s1;
    expect(run).toMatchObject({ state: 'waiting' });
    expect(await linesOf(run?.id)).toEqual(['c_empty:condition_true', 'flip:done', 'late:held_allowance']);
    const checkedAt = run?.setup_checked_at;
    expect(checkedAt).not.toBeNull();

    await liftAllowance(fx);
    clock.advance(HOUR + MIN);
    await drain();
    run = (await bySetup(wf, rec)).s1;
    expect(run).toMatchObject({ state: 'completed', reason: null });
    expect(await done(wf, 'late')).toBe(1);
    expect(await linesOf(run?.id)).not.toContain('c_empty:condition_false');
    expect(new Date(run?.setup_checked_at).getTime(), 'judged once: the moment does not move').toBe(
      new Date(checkedAt).getTime(),
    );
  });

  it('after a wait: the same', async () => {
    const fx = await fixture('flip-wait');
    const rec = uuidv7();
    const wf = await activate(fx, flipping(fx, [wait('w', HOUR), act('late')]));
    onStep(wf, 'flip', (tx) => setValue(tx, fx, fx.seg, rec, 'taken'));
    await emitNow(fx, rec);
    await drain();
    expect((await bySetup(wf, rec)).s1).toMatchObject({ state: 'waiting' });
    clock.advance(HOUR + MIN);
    await drain();
    expect((await bySetup(wf, rec)).s1).toMatchObject({ state: 'completed', reason: null });
    expect(order(wf, rec)).toEqual(['flip', 'late']);
  });

  it('control: the condition really is read, at the start: with the field already filled, the same Setup is not matched', async () => {
    const fx = await fixture('flip-control');
    const rec = uuidv7();
    await writeValue(fx, fx.seg, rec, 'taken');
    const wf = await activate(fx, flipping(fx, [act('late')]));
    await emitNow(fx, rec);
    await drain();
    expect((await bySetup(wf, rec)).s1).toMatchObject({ state: 'exited', reason: 'setup_not_matched' });
    expect(order(wf, rec)).toEqual([]);
  });
});

// ====================================================================================================================
describe('a crash: a stop between two Setups is finished by the next try, nothing is done twice', () => {
  const two = { setups: [setup('s1', [act('a1')]), setup('s2', [act('b1'), act('b2')])] };

  it('before the commit, in the step: the work of the tick is gone with it, the retry does each Setup once, each step once', async () => {
    const fx = await fixture('crash-step');
    const rec = uuidv7();
    const wf = await activate(fx, two);
    let failures = 1;
    onStep(wf, 'b2', async () => {
      if (failures-- > 0) throw new Error('crash in the step, after b1 was done in the same transaction');
    });
    await emitNow(fx, rec);
    await drain();
    // Setup 2's tick failed AFTER its first step: that step's log row went with the rolled-back transaction
    const [r2] = (await runsOf(wf, rec)).filter((r) => r.setup_id === 's2');
    expect(r2, 'Setup 2 has its run (the hand-on of Setup 1 committed)').toMatchObject({ state: 'waiting' });
    expect(await done(wf, 'b1'), 'the rolled-back step left no log row').toBe(0);
    clock.advance(2 * MIN); // past the retry delay
    await drain();
    expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:completed',
      's2:completed',
    ]);
    for (const step of ['a1', 'b1', 'b2']) expect(await done(wf, step), step).toBe(1);
  });

  it('before the commit, at the very end of the tick (after the hand-on was written): all of it is rolled back, the retry hands on once', async () => {
    const fx = await fixture('crash-end');
    const rec = uuidv7();
    const wf = await activate(fx, two);
    // a database trigger fails the completion of a timer item of this tenant: the last statement of the tick's transaction
    await root.query('create table if not exists public.m16r_crash (tenant_id uuid primary key)');
    await root.query(`
      create or replace function public.m16r_crash_fn() returns trigger language plpgsql security definer as $fn$
      begin
        if new.state = 'done' and old.state = 'claimed' and new.kind = '${WORKFLOW_TIMER_KIND}'
           and exists (select 1 from public.m16r_crash c where c.tenant_id = new.tenant_id) then
          raise exception 'm16r: the process died before the commit';
        end if;
        return new;
      end $fn$`);
    await root.query('drop trigger if exists m16r_crash_trg on platform.work_item');
    await root.query(
      'create trigger m16r_crash_trg before update on platform.work_item for each row execute function public.m16r_crash_fn()',
    );
    await root.query('insert into public.m16r_crash (tenant_id) values ($1)', [fx.tenant.tenantId]);
    try {
      await emitNow(fx, rec);
      await drain();
      const runs = await runsOf(wf, rec);
      expect(
        runs.map((r) => `${r.setup_id}:${r.state}:${r.next_setup_id}`),
        'nothing of the tick is there',
      ).toEqual(['s1:waiting:s2']);
      expect(await loggedTotal(wf)).toBe(0);
      expect(
        await scalar('select count(*) as n from platform.work_item where kind = $1 and tenant_id = $2', [
          WORKFLOW_TIMER_KIND,
          fx.tenant.tenantId,
        ]),
      ).toBe(1);
      const [item] = await timerItems(runs[0]?.id);
      expect(item).toMatchObject({ state: 'ready', failures: 1 });
    } finally {
      await root.query('delete from public.m16r_crash where tenant_id = $1', [fx.tenant.tenantId]);
    }
    clock.advance(2 * MIN);
    await drain();
    const runs = await runsOf(wf, rec);
    expect(runs.map((r) => `${r.setup_id}:${r.state}`)).toEqual(['s1:completed', 's2:completed']);
    for (const step of ['a1', 'b1', 'b2']) expect(await done(wf, step), step).toBe(1);
    // one timer item for each run, no stray second one for Setup 2
    for (const r of runs) expect(await timerItems(r.id), r.setup_id).toHaveLength(1);
  });

  it.each([
    ['the run row of Setup 1 shows it unfinished', false],
    ['and its hand-on is not recorded either (next Setup still to start)', true],
  ])(
    'after the commit: the same timer item is delivered again, %s: still one run per Setup, each step once, no second timer',
    async (_what, forgetHandOn) => {
      const fx = await fixture('crash-after');
      const rec = uuidv7();
      const wf = await activate(fx, two);
      await emitNow(fx, rec);
      await drain();
      const [r1, r2] = await runsOf(wf, rec);
      expect([r1?.setup_id, r1?.state, r2?.setup_id, r2?.state]).toEqual([
        's1',
        'completed',
        's2',
        'completed',
      ]);
      for (const run of [r1, r2]) {
        // the queue lost the "done" record of the item, and the run looks unfinished (as if its commit had not landed)
        await root.query(
          `update platform.work_item set state = 'ready', finished_at = null, not_before = $2 where kind = $3 and ref_id = $1`,
          [run?.id, clock.now(), WORKFLOW_TIMER_KIND],
        );
        await root.query(
          `update platform.workflow_run set state = 'waiting', reason = null, step_index = 0,
                next_setup_id = $2 where id = $1`,
          [run?.id, run === r1 && forgetHandOn ? 's2' : null],
        );
      }
      await drain();
      // two ticks that meet on one unique index can be refused by the database as a deadlock; the queue retries that item
      clock.advance(2 * MIN);
      await drain();
      const after = await runsOf(wf, rec);
      expect(after.map((r) => `${r.setup_id}:${r.state}`)).toEqual(['s1:completed', 's2:completed']);
      for (const step of ['a1', 'b1', 'b2']) expect(await done(wf, step), step).toBe(1);
      expect(order(wf, rec), 'the executor was not called again').toEqual(['a1', 'b1', 'b2']);
      expect(await timerItems(r2?.id), 'no second timer for Setup 2').toHaveLength(1);
    },
  );
});

// ====================================================================================================================
describe('the same event twice, two workers at once, the "seen" mark deleted: one run per Setup', () => {
  const three = { setups: [setup('s1', [act('a1')]), setup('s2', [act('b1')]), setup('s3', [act('c1')])] };
  const allOnce = async (wf: string) => {
    for (const s of ['a1', 'b1', 'c1']) expect(await done(wf, s), s).toBe(1);
  };

  it('the event item delivered again, and again with its "seen" mark gone: still three runs, each step once', async () => {
    const fx = await fixture('twice');
    const rec = uuidv7();
    const wf = await activate(fx, three);
    const eventId = await emitNow(fx, rec);
    await drain();
    expect(await runsOf(wf, rec)).toHaveLength(3);
    for (const forgetSeen of [false, true]) {
      if (forgetSeen)
        await root.query(
          "delete from platform.processed_event where consumer = 'workflow' and event_id = $1",
          [eventId],
        );
      await root.query(
        'update platform.work_item set state = $3, finished_at = null, not_before = $2 where kind = $4 and ref_id = $1',
        [eventId, clock.now(), 'ready', WORKFLOW_EVENT_KIND],
      );
      await drain();
      expect(await runsOf(wf, rec), `seen mark forgotten: ${forgetSeen}`).toHaveLength(3);
      await allOnce(wf);
    }
    expect((await runsOf(wf, rec)).map((r) => r.setup_id)).toEqual(['s1', 's2', 's3']);
  });

  it('the same event handled by two workers at the same moment (two copies of its item): one run per Setup', async () => {
    for (let round = 0; round < 4; round++) {
      const fx = await fixture(`two-event-${round}`);
      const rec = uuidv7();
      const wf = await activate(fx, three);
      await drain();
      const eventId = await emitNow(fx, rec);
      await root.query(
        `insert into platform.work_item (tenant_id, kind, pool, priority, ordering_key, dedupe_key, runs_in_maintenance,
                                        runs_when_suspended, not_before, ref_type, ref_id, correlation_id)
         select tenant_id, kind, pool, priority, ordering_key, null, runs_in_maintenance, runs_when_suspended,
                not_before, ref_type, ref_id, correlation_id
           from platform.work_item where kind = $1 and ref_id = $2 limit 1`,
        [WORKFLOW_EVENT_KIND, eventId],
      );
      expect(
        await scalar('select count(*) as n from platform.work_item where kind = $1 and ref_id = $2', [
          WORKFLOW_EVENT_KIND,
          eventId,
        ]),
      ).toBe(2);
      // both handlers are inside at once: the first waits for the table, the second for the first one's "seen" mark
      const held = await holdRun('', true);
      try {
        await racers(['m16r-e1', 'm16r-e2'], held);
      } finally {
        await held.close();
      }
      await drain();
      expect(
        (await runsOf(wf, rec)).map((r) => r.setup_id),
        `round ${round}`,
      ).toEqual(['s1', 's2', 's3']);
      await allOnce(wf);
    }
  });

  it('two workers on the SAME run at the same moment (a second timer item, both held at the run row): Setup 2 is started once', async () => {
    for (let round = 0; round < 5; round++) {
      const fx = await fixture(`two-timer-${round}`);
      const rec = uuidv7();
      const wf = await activate(fx, { setups: [setup('s1', [act('a1')]), setup('s2', [act('b1')])] });
      await handleEventOnly(fx, rec);
      const [run1] = await runsOf(wf, rec);
      expect(run1, `round ${round}: the first run is there`).toMatchObject({
        setup_id: 's1',
        state: 'waiting',
      });
      await copyTimerItem(run1?.id);
      expect(await timerItems(run1?.id)).toHaveLength(2);
      const held = await holdRun(run1?.id);
      try {
        await racers(['m16r-t1', 'm16r-t2'], held); // both are inside, waiting for the same run row
      } finally {
        await held.close();
      }
      await drain();
      expect(
        (await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`),
        `round ${round}`,
      ).toEqual(['s1:completed', 's2:completed']);
      expect(await done(wf, 'a1'), `round ${round}`).toBe(1);
      expect(await done(wf, 'b1'), `round ${round}`).toBe(1);
      expect(order(wf, rec), `round ${round}: nothing was done twice`).toEqual(['a1', 'b1']);
    }
  });
});

// ====================================================================================================================
describe('a second event for the same record while a pass is running', () => {
  // Setup 1 waits, Setup 2 does not: after event 1, Setup 1 waits and Setup 2 is done
  const waitThenNow = { setups: [setup('s1', [wait('w', HOUR), act('a1')]), setup('s2', [act('b1')])] };

  it('while the pass is still handing on (run 1 has not been looked at yet): event 2 starts nothing; the pass of event 1 reaches Setup 2 once', async () => {
    const fx = await fixture('second-handing');
    const rec = uuidv7();
    const wf = await activate(fx, { setups: [setup('s1', [act('a1')]), setup('s2', [act('b1')])] });
    const first = await handleEventOnly(fx, rec);
    const [run1] = await runsOf(wf, rec);
    expect(run1).toMatchObject({
      setup_id: 's1',
      state: 'waiting',
      next_setup_id: 's2',
      trigger_event_id: first,
    });
    // run 1 is not looked at yet: its timer is not due
    await root.query('update platform.work_item set not_before = $2 where kind = $3 and ref_id = $1', [
      run1?.id,
      new Date(clock.now().getTime() + HOUR),
      WORKFLOW_TIMER_KIND,
    ]);
    const second = await emitNow(fx, rec, 2);
    await drain();
    expect(
      await runsOf(wf, rec),
      'event 2 started nothing: the pass of event 1 still has to hand on',
    ).toHaveLength(1);
    expect(
      await scalar('select count(*) as n from platform.workflow_run where trigger_event_id = $1', [second]),
    ).toBe(0);
    // run 1 now goes: Setup 1, then Setup 2, once each
    await root.query('update platform.work_item set not_before = $2 where kind = $3 and ref_id = $1', [
      run1?.id,
      clock.now(),
      WORKFLOW_TIMER_KIND,
    ]);
    await drain();
    expect(
      (await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}:${r.trigger_event_id === first}`),
    ).toEqual(['s1:completed:true', 's2:completed:true']);
    expect(order(wf, rec)).toEqual(['a1', 'b1']);
  });

  it('while Setup 1 waits and Setup 2 is done: event 2 does not start a second chase of Setup 1, but Setup 2 runs for it (none lost)', async () => {
    const fx = await fixture('second-waits');
    const rec = uuidv7();
    const wf = await activate(fx, waitThenNow);
    const first = await emitNow(fx, rec);
    await drain();
    expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:waiting',
      's2:completed',
    ]);
    const second = await emitNow(fx, rec, 2);
    await drain();
    const runs = await runsOf(wf, rec);
    expect(
      runs.map((r) => `${r.setup_id}:${r.state}:${r.trigger_event_id === second ? 'e2' : 'e1'}`),
    ).toEqual([
      's1:waiting:e1', // the same single chase, not doubled
      's2:completed:e1',
      's2:completed:e2', // Setup 2 has nobody waiting: the second event runs it
    ]);
    expect(await done(wf, 'b1'), 'Setup 2 once for each event').toBe(2);
    expect(await done(wf, 'a1')).toBe(0);
    clock.advance(HOUR + MIN);
    await drain();
    expect(await done(wf, 'a1'), 'the one chase of Setup 1 acts once').toBe(1);
    expect(first).not.toBe(second);
  });

  it('while both Setups wait: event 2 starts nothing at all; each Setup acts once at its time', async () => {
    const fx = await fixture('second-both-wait');
    const rec = uuidv7();
    const wf = await activate(fx, {
      setups: [setup('s1', [wait('w1', HOUR), act('a1')]), setup('s2', [wait('w2', HOUR), act('b1')])],
    });
    await emitNow(fx, rec);
    await drain();
    await emitNow(fx, rec, 2);
    await drain();
    expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:waiting',
      's2:waiting',
    ]);
    clock.advance(HOUR + MIN);
    await drain();
    expect(order(wf, rec).sort()).toEqual(['a1', 'b1']);
    expect(await done(wf, 'a1')).toBe(1);
    expect(await done(wf, 'b1')).toBe(1);
  });

  it('at the same moment: event 2 and the hand-on of run 1 on two connections, repeated: no Setup doubled for one event, none lost', async () => {
    for (let round = 0; round < 8; round++) {
      const fx = await fixture(`second-race-${round}`);
      const rec = uuidv7();
      const wf = await activate(fx, { setups: [setup('s1', [act('a1')]), setup('s2', [act('b1')])] });
      const first = await handleEventOnly(fx, rec);
      // event 2 and the timer of run 1 are both ready: two workers, each with its own connection, take one each, and both are
      // held at the table of runs until the second is waiting too: they go on at the same moment
      await emitNow(fx, rec, 2);
      const held = await holdRun('', true);
      try {
        await racers(['m16r-r1', 'm16r-r2'], held);
      } finally {
        await held.close();
      }
      await drain();
      const runs = await runsOf(wf, rec);
      const tag = `round ${round}: ${runs.map((r) => `${r.setup_id}:${r.state}`).join(',')}`;
      // never two runs of one Setup for one event
      const keys = runs.map((r) => `${r.trigger_event_id}|${r.setup_id}`);
      expect(new Set(keys).size, tag).toBe(keys.length);
      // never two waiting runs of one Setup for one record
      expect(
        runs.filter((r) => r.state === 'waiting'),
        tag,
      ).toHaveLength(0);
      // the pass of event 1 was not lost: it has both Setups
      expect(
        runs.filter((r) => r.trigger_event_id === first).map((r) => r.setup_id),
        tag,
      ).toEqual(['s1', 's2']);
      // every action is one run's: acts match runs, and nothing acted for a run that does not exist
      const s1Runs = runs.filter((r) => r.setup_id === 's1').length;
      const s2Runs = runs.filter((r) => r.setup_id === 's2').length;
      expect(await done(wf, 'a1'), tag).toBe(s1Runs);
      expect(await done(wf, 'b1'), tag).toBe(s2Runs);
    }
  });
});

// ====================================================================================================================
describe('a run from before: null columns, read as the first Setup (a six-month recall)', () => {
  const RECALL = 20 * DAY; // within the trigger's expiry of this file
  const recall = { steps: [wait('w', RECALL), act('recall')] };

  /** a run as the code before this task wrote it: its three columns are null */
  async function oldRun(fx: Fx, rec: string): Promise<{ wf: string; run: Json }> {
    const wf = (await publishStraight(fx, recall.steps)).id;
    await emitNow(fx, rec);
    await drain();
    await root.query(
      'update platform.workflow_run set setup_id = null, next_setup_id = null, setup_checked_at = null where workflow_id = $1',
      [wf],
    );
    const runs = await runsOf(wf, rec);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ state: 'waiting', setup_id: null, next_setup_id: null });
    return { wf, run: runs[0] as Json };
  }

  it('ends once when its time comes, after the columns exist; a second event for the record starts no second one', async () => {
    const fx = await fixture('recall');
    const rec = uuidv7();
    const { wf, run } = await oldRun(fx, rec);
    await emitNow(fx, rec, 2); // the same record again, before the wait is over
    await drain();
    expect(await runsOf(wf, rec), 'no second recall').toHaveLength(1);
    clock.advance(RECALL + HOUR);
    await drain();
    const [after] = await runsOf(wf, rec);
    expect(after).toMatchObject({ id: run.id, state: 'completed' });
    expect(await done(wf, 'recall'), 'the recall went once').toBe(1);
    expect(await runsOf(wf, rec)).toHaveLength(1);
  });

  it('a re-publish that puts a NEW Setup above the recall (the recall keeps its id `setup_1`): the new Setup runs, the recall is not started a second time', async () => {
    const fx = await fixture('recall-republish');
    const rec = uuidv7();
    const { wf, run } = await oldRun(fx, rec);
    // version 2, stored below the application (the gate is closed): a new Setup first, the recall second, still `setup_1`
    const v2 = {
      setups: [setup('new_first', [act('fresh')]), setup('setup_1', recall.steps)],
    };
    await root.query(
      `insert into platform.workflow_version (tenant_id, workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_at)
       select tenant_id, workflow_id, 2, $2::jsonb, trigger_event, allow_chained, $3, published_at
         from platform.workflow_version where workflow_id = $1 and version = 1`,
      [wf, JSON.stringify(v2), 'b'.repeat(64)],
    );
    await root.query('update platform.workflow set version = 2, definition = $2::jsonb where id = $1', [
      wf,
      JSON.stringify(v2),
    ]);
    const second = await emitNow(fx, rec, 2);
    await drain();
    const runs = await runsOf(wf, rec);
    const ofSecond = runs.filter((r) => r.trigger_event_id === second);
    expect(
      ofSecond.map((r) => `${r.setup_id}:${r.state}`),
      'the new Setup ran; no second recall',
    ).toEqual(['new_first:completed']);
    expect(order(wf, rec)).toEqual(['fresh']);
    expect(
      runs.filter((r) => r.state === 'waiting').map((r) => r.id),
      'one recall, the old run',
    ).toEqual([run.id]);
    clock.advance(RECALL + HOUR);
    await drain();
    expect(await done(wf, 'recall'), 'one recall in all').toBe(1);
    expect((await runsOf(wf, rec)).filter((r) => r.state === 'waiting')).toHaveLength(0);
  });

  it('control: an unknown `setup_id` is not guessed at: the timer item is dead with `definition_not_runnable` and no step runs', async () => {
    const fx = await fixture('ghost-setup');
    const rec = uuidv7();
    const wf = await activate(fx, { setups: [setup('s1', [wait('w', HOUR), act('a1')])] });
    await emitNow(fx, rec);
    await drain();
    const [run] = await runsOf(wf, rec);
    expect(run).toMatchObject({ state: 'waiting', setup_id: 's1' });
    await root.query("update platform.workflow_run set setup_id = 'ghost' where id = $1", [run?.id]);
    clock.advance(HOUR + MIN);
    await drain();
    expect(await timerItems(run?.id)).toMatchObject([
      { state: 'dead', last_error_code: 'definition_not_runnable' },
    ]);
    expect(await done(wf, 'a1')).toBe(0);
    expect((await runsOf(wf, rec))[0]).toMatchObject({ state: 'waiting' });
  });
});

// ====================================================================================================================
describe('ended from outside at the same moment as a hand-on: nothing starts afterwards', () => {
  const ENDERS = {
    erasure: {
      reason: 'record_erased',
      end: (fx: Fx, _wf: string, rec: string) =>
        t.db.withTenant(fx.tenant.tenantId, (tx) =>
          exitRunsOfRecord(tx, clock, 'inquiry', rec, 'record_erased'),
        ),
    },
    merge: {
      reason: 'record_merged',
      end: (fx: Fx, _wf: string, rec: string) =>
        t.db.withTenant(fx.tenant.tenantId, (tx) =>
          exitRunsOfRecord(tx, clock, 'inquiry', rec, 'record_merged'),
        ),
    },
    archive: {
      reason: 'workflow_archived',
      end: (fx: Fx, wf: string) =>
        inTenantAs(fx.tenant, fx.full, (tx, access) =>
          archiveWorkflow(tx, { access, actor: fx.full, correlationId: uuidv7(), clock }, wf),
        ),
    },
    cancel_at_publish: {
      reason: 'cancelled_by_publish',
      end: (fx: Fx, wf: string) =>
        inTenantAs(fx.tenant, fx.full, async (tx, access) => {
          const deps = { clock, access, automation, actor: fx.full, correlationId: uuidv7() };
          await editDraft(tx, deps, clock, wf, {
            triggerEvent: INQ,
            definition: asDefinition({ steps: [act('version_two')] }),
          });
          await publishDraft(tx, deps, wf, { cancelInFlight: true });
        }),
    },
  } as const;

  for (const [name, ender] of Object.entries(ENDERS)) {
    it(`${name}: while the tick of Setup 1 is handing on, the end waits for it and then ends Setup 2 as well: no run waits, Setup 2 never acts`, async () => {
      for (let round = 0; round < 2; round++) {
        const fx = await fixture(`${name}-${round}`);
        const rec = uuidv7();
        const wf = await activate(fx, { setups: [setup('s1', [act('a1')]), setup('s2', [act('b1')])] });
        await handleEventOnly(fx, rec);
        const [run1] = await runsOf(wf, rec);
        const held = await holdRun(run1?.id);
        let tick: Promise<unknown> | undefined;
        let ending: Promise<unknown> | undefined;
        try {
          tick = worker('m16r-tick', 1).runOnce(); // takes the lock queue first
          await untilWaiting(1);
          ending = ender.end(fx, wf, rec);
          await untilWaiting(2);
          await held.release();
          await Promise.all([tick, ending]);
        } finally {
          await held.close();
        }
        const tag = `${name} round ${round}`;
        // the moment the end has committed, nothing is left waiting: the run the tick handed on to is ended too
        expect(
          await scalar(
            "select count(*) as n from platform.workflow_run where workflow_id = $1 and state = 'waiting'",
            [wf],
          ),
          tag,
        ).toBe(0);
        await drain();
        expect(await done(wf, 'b1'), `${tag}: Setup 2 never acted`).toBe(0);
        const runs = await runsOf(wf, rec);
        const second = runs.find((r) => r.setup_id === 's2');
        if (second) expect(second, tag).toMatchObject({ state: 'exited', reason: ender.reason });
        expect(
          runs.filter((r) => r.state === 'waiting'),
          tag,
        ).toHaveLength(0);
        // and no run is left holding a Setup to start
        expect(
          runs.filter((r) => r.next_setup_id !== null),
          tag,
        ).toHaveLength(0);
      }
    });

    it(`${name}: when the end comes first, the tick that finds its run ended hands nothing on: Setup 2 has no run and nothing acts`, async () => {
      const fx = await fixture(`${name}-first`);
      const rec = uuidv7();
      const wf = await activate(fx, { setups: [setup('s1', [act('a1')]), setup('s2', [act('b1')])] });
      await handleEventOnly(fx, rec);
      const [run1] = await runsOf(wf, rec);
      const held = await holdRun(run1?.id);
      let tick: Promise<unknown> | undefined;
      let ending: Promise<unknown> | undefined;
      try {
        ending = ender.end(fx, wf, rec); // takes the lock queue first
        await untilWaiting(1);
        tick = worker('m16r-late-tick', 1).runOnce();
        await untilWaiting(2);
        await held.release();
        await Promise.all([ending, tick]);
      } finally {
        await held.close();
      }
      await drain();
      const runs = await runsOf(wf, rec);
      expect(runs.map((r) => `${r.setup_id}:${r.state}:${r.reason}`)).toEqual([`s1:exited:${ender.reason}`]);
      // the pass is over with the run: no later Setup is left to start
      expect(runs.map((r) => r.next_setup_id)).toEqual([null]);
      expect(acted.filter((a) => a.workflowId === wf)).toEqual([]);
    });
  }
});

// ====================================================================================================================
describe('pause and breaker in the middle of a pass', () => {
  const resumeAs = async (fx: Fx, wf: string) => {
    // resuming reads the LIVE definition, and the publish gate (still closed in this part) refuses several Setups, so the
    // live row is made a straight one for the call; the runs are pinned to their version and still read theirs
    await root.query(
      `update platform.workflow set definition = '{"steps":[{"id":"placeholder","type":"action","action":"assign"}]}'::jsonb where id = $1`,
      [wf],
    );
    return inTenantAs(fx.tenant, fx.full, (tx, access) =>
      resumeWorkflow(
        tx,
        { access, actor: fx.full, correlationId: uuidv7(), automation, clock, registry },
        wf,
      ),
    );
  };
  const pauseAs = (fx: Fx, wf: string) =>
    inTenantAs(fx.tenant, fx.full, (tx, access) =>
      pauseWorkflow(tx, { access, actor: fx.full, correlationId: uuidv7() }, wf),
    );

  it('paused in the middle: nothing runs and nothing is handed on; after the resume the rest goes in order, once; a late step is dropped', async () => {
    const fx = await fixture('pause');
    const rec = uuidv7();
    const wf = await activate(fx, {
      setups: [
        setup('s1', [act('a1')]),
        // a step with a window of one hour: it is late when the pause has lasted two
        setup('s2', [{ ...act('late2'), dropAfterMs: HOUR }]),
        setup('s3', [act('c1')]),
      ],
    });
    await handleEventOnly(fx, rec); // run 1 exists, not looked at yet
    await pauseAs(fx, wf);
    await drain();
    clock.advance(2 * HOUR);
    await drain();
    let runs = await runsOf(wf, rec);
    expect(
      runs.map((r) => `${r.setup_id}:${r.state}:${r.next_setup_id}`),
      'held: nothing acted, nothing handed on',
    ).toEqual(['s1:waiting:s2']);
    expect(order(wf, rec)).toEqual([]);

    await resumeAs(fx, wf);
    await drain();
    runs = await runsOf(wf, rec);
    expect(runs.map((r) => `${r.setup_id}:${r.state}:${r.reason}`)).toEqual([
      's1:completed:null',
      's2:dropped:expired', // its window was one hour from the event
      's3:completed:null',
    ]);
    expect(order(wf, rec)).toEqual(['a1', 'c1']);
    expect(await done(wf, 'late2')).toBe(0);
    for (const s of ['a1', 'c1']) expect(await done(wf, s), s).toBe(1);
  });

  it('the breaker counts all Setups together: Setup 2 alone would not trip it; the pass stops, nothing is lost, and after the resume the rest goes once', async () => {
    const fx = await fixture('breaker');
    const rec = uuidv7();
    // cap 4 an hour: a1 a2 | b1 b2 b3 -> the fifth action is refused. Setup 2 alone is three steps.
    const wf = await activate(fx, {
      setups: [
        setup('s1', [act('a1'), act('a2')]),
        setup('s2', [act('b1'), act('b2'), act('b3')]),
        setup('s3', [act('c1')]),
      ],
    });
    await emitNow(fx, rec);
    await drain();
    expect(await loggedTotal(wf), 'four actions, the cap').toBe(CAP);
    const state = (await root.query('select status, pause_reason from platform.workflow where id = $1', [wf]))
      .rows[0];
    expect(state).toEqual({ status: 'paused', pause_reason: 'circuit_breaker' });
    const trips = await scalar(
      "select count(*) as n from platform.audit_log where action = 'workflow.breaker_tripped' and entity_id = $1",
      [wf],
    );
    expect(trips, 'one trip').toBe(1);
    let runs = await runsOf(wf, rec);
    expect(
      runs.map((r) => `${r.setup_id}:${r.state}:${r.next_setup_id}`),
      'the pass stopped at Setup 2; Setup 3 is still to start',
    ).toEqual(['s1:completed:null', 's2:waiting:s3']);
    expect(await linesOf(runs[1]?.id)).toContain('b3:held_breaker');
    expect(await done(wf, 'b3')).toBe(0);

    clock.advance(HOUR + MIN); // the hour the cap counts over is gone
    await resumeAs(fx, wf);
    await drain();
    runs = await runsOf(wf, rec);
    expect(runs.map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:completed',
      's2:completed',
      's3:completed',
    ]);
    expect(order(wf, rec).filter((s) => s === 'b3' || s === 'c1')).toEqual(['b3', 'c1']);
    for (const s of ['a1', 'a2', 'b1', 'b2', 'b3', 'c1']) expect(await done(wf, s), s).toBe(1);
  });
});

// ====================================================================================================================
describe('a Setup that fails: the others still run, and the failure stays loud', () => {
  const failing = { setups: [setup('s1', [act('boom')]), setup('s2', [act('b1')])] };

  it('Setup 1 fails on every attempt: Setup 2 runs once, after the last attempt; the item of Setup 1 is a dead letter; a later retry by staff does not start Setup 2 again', async () => {
    const fx = await fixture('fails');
    const rec = uuidv7();
    const wf = await activate(fx, failing);
    let broken = true;
    onStep(wf, 'boom', async () => {
      if (broken) throw new Error('the step always fails');
    });
    await emitNow(fx, rec);
    await drain();
    const [run1] = await runsOf(wf, rec);
    expect(run1).toMatchObject({ setup_id: 's1', state: 'waiting' });
    // the attempts 1 to 9: Setup 2 is NOT started early (a Setup that succeeds on a later try would then run Setup 2 twice)
    for (let attempt = 2; attempt <= 9; attempt++) {
      clock.advance(2 * MIN);
      await drain();
      expect(await runsOf(wf, rec), `attempt ${attempt}: Setup 2 waits for the last attempt`).toHaveLength(1);
    }
    clock.advance(2 * MIN);
    await drain(); // the tenth, and last, attempt
    const [item] = await timerItems(run1?.id);
    expect(item?.state, 'the work item of Setup 1 is a dead letter').toBe('dead');
    expect(item?.last_error_code, 'with its reason').toBeTruthy();
    const runs = await runsOf(wf, rec);
    expect(runs.map((r) => `${r.setup_id}:${r.state}:${r.next_setup_id}`)).toEqual([
      's1:waiting:null',
      's2:completed:null',
    ]);
    expect(await done(wf, 'boom')).toBe(0);
    expect(await done(wf, 'b1'), 'Setup 2 ran once').toBe(1);

    // staff mend the step and retry the dead item: Setup 1 finishes, Setup 2 is not started a second time
    broken = false;
    await root.query(
      "update platform.work_item set state = 'ready', failures = 0, finished_at = null, not_before = $2 where id = (select id from platform.work_item where kind = $3 and ref_id = $1)",
      [run1?.id, clock.now(), WORKFLOW_TIMER_KIND],
    );
    await drain();
    expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:completed',
      's2:completed',
    ]);
    expect(await done(wf, 'boom')).toBe(1);
    expect(await done(wf, 'b1'), 'still once').toBe(1);
  });

  it('the last attempt of Setup 1 fails at the very moment its run is ended from outside: the end is first in the lock queue, so the last-attempt hand-on finds the run ended and starts nothing', async () => {
    const fx = await fixture('fails-last-erased');
    const rec = uuidv7();
    const wf = await activate(fx, failing);
    let calls = 0;
    let erasing: Promise<unknown> | undefined; // the end, as a statement of its own (autocommit)
    onStep(wf, 'boom', async () => {
      calls++;
      if (calls === 10) {
        // inside the tick of the tenth attempt, which holds the run row: the end queues for it on its own connection (the SQL
        // of an erasure that ends the run only, so that its state alone says it is over; written out here because a step may not
        // open a transaction of its own), and the step fails only once
        // that end really waits; when the tick rolls back, the end is before the hand-on's own lock
        erasing = (async () => {
          const ender = await t.raw('postgres');
          await ender.query(
            `update platform.workflow_run set state = 'exited', reason = 'record_erased'
              where entity_id = $1 and state = 'waiting'`,
            [rec],
          );
        })();
        await untilWaiting(1);
      }
      throw new Error('the step always fails');
    });
    await emitNow(fx, rec);
    await drain();
    for (let attempt = 2; attempt <= 10; attempt++) {
      clock.advance(2 * MIN);
      await drain();
    }
    await erasing;
    expect(calls, 'the tenth attempt was the last one').toBe(10);
    const runs = await runsOf(wf, rec);
    // only one run: Setup 2 was never started (whatever the ended run still says about it)
    expect(runs.map((r) => `${r.setup_id}:${r.state}:${r.reason}`)).toEqual(['s1:exited:record_erased']);
    expect(await done(wf, 'b1'), 'Setup 2 never acted').toBe(0);
    const [item] = await timerItems(runs[0]?.id);
    expect(item?.state).toBe('dead');
  });

  it('Setup 1 fails three times and then works: Setup 2 runs once, after Setup 1 (never early, never twice)', async () => {
    const fx = await fixture('fails-then-works');
    const rec = uuidv7();
    const wf = await activate(fx, failing);
    let failuresLeft = 3;
    onStep(wf, 'boom', async () => {
      if (failuresLeft-- > 0) throw new Error('fails three times');
    });
    await emitNow(fx, rec);
    await drain();
    for (let i = 0; i < 6; i++) {
      expect((await runsOf(wf, rec)).length, `after try ${i + 1}`).toBeLessThanOrEqual(1 + (i >= 3 ? 1 : 0));
      clock.advance(2 * MIN);
      await drain();
    }
    expect((await runsOf(wf, rec)).map((r) => `${r.setup_id}:${r.state}`)).toEqual([
      's1:completed',
      's2:completed',
    ]);
    expect(order(wf, rec).filter((s) => s === 'b1')).toEqual(['b1']);
    expect(await done(wf, 'boom')).toBe(1);
    expect(await done(wf, 'b1')).toBe(1);
  });
});

// ====================================================================================================================
describe('no Setup title anywhere but in the definition', () => {
  it('a title planted in Setups that match, do not match, are blocked and fail appears in no run, line, log, notice, audit row, queue item or action', async () => {
    const fx = await fixture('title');
    const rec = uuidv7();
    const wf = await activate(fx, {
      setups: [
        setup('s1', [act('a1')], { title: `${TITLE} one` }),
        setup('s2', [act('b1')], {
          title: `${TITLE} two`,
          conditions: [fieldCondition('c_flag', catalogueId(fx.flag))],
        }), // not matched
        setup('s3', [act('c1')], {
          title: `${TITLE} three`,
          conditions: [fieldCondition('c_ghost', ZERO_FIELD)],
        }), // blocked
        setup('s4', [act('boom')], { title: `${TITLE} four` }), // fails
      ],
    });
    onStep(wf, 'boom', async () => {
      throw new Error('fails');
    });
    const logsBefore = logLines.length;
    const noticesBefore = notices.length;
    await emitNow(fx, rec);
    await drain();
    for (let i = 0; i < 10; i++) {
      clock.advance(2 * MIN);
      await drain();
    }
    const runs = await runsOf(wf, rec);
    expect(runs.map((r) => `${r.setup_id}:${r.state}:${r.reason}`)).toEqual([
      's1:completed:null',
      's2:exited:setup_not_matched',
      's3:blocked:blocked_unknown_field',
      's4:waiting:null',
    ]);
    const seen = JSON.stringify([
      (await root.query('select * from platform.workflow_run where tenant_id = $1', [fx.tenant.tenantId]))
        .rows,
      (
        await root.query('select * from platform.workflow_run_step where tenant_id = $1', [
          fx.tenant.tenantId,
        ])
      ).rows,
      (
        await root.query('select * from platform.workflow_action_log where tenant_id = $1', [
          fx.tenant.tenantId,
        ])
      ).rows,
      (await root.query('select * from platform.audit_log where tenant_id = $1', [fx.tenant.tenantId])).rows,
      (await root.query('select * from platform.work_item where tenant_id = $1', [fx.tenant.tenantId])).rows,
      logLines.slice(logsBefore),
      notices.slice(noticesBefore),
    ]);
    expect(seen).not.toContain('Okapi');
    // the scan is not blind: the definition itself does hold the title, and the notice and log of the block did exist
    expect(
      (
        await root.query(
          'select definition::text as d from platform.workflow_version where workflow_id = $1',
          [wf],
        )
      ).rows[0].d,
    ).toContain('Okapi');
    expect(notices.slice(noticesBefore).map((n) => n.code)).toContain('automation.run_blocked');
    expect(logLines.slice(logsBefore).some((l) => l.includes('automation.run_blocked'))).toBe(true);
  });
});
