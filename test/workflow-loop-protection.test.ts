// M6-07 loop protection, the layers this file proves (PADR-051 `05d` 106-112 as amended by `05e` §12.1 point 1;
// A4 missing point (f)):
//   - the circuit breaker's SOFT limit warns the tenant's administrators and platform operations BEFORE the hard
//     cap pauses the workflow, and the actions still go through;
//   - the warning is raised at most once an hour, not once per action (the hourly count is a rolling window);
//   - the hard cap pauses the workflow, audits the trip and tells people;
//   - a notice really reaches a person: the engine's notice port makes an `admin_alert` Task (this closes the open
//     half of M6-08 and M6-09, where a trip and the allowance warnings were an audit row nobody reads);
//   - counters are per tenant: a flood in one tenant never trips another tenant's breaker.
// The other layers are proven on product code in `test/proofs/a4-workflow.test.ts`: the origin rule and the chain
// depth in A4.4 and A4.5, the publish-time cycle check derived from the registered actions in A4.5 (A4 (e)), and
// the per-conversation cap in `test/workflow-send-message.test.ts` (the real send path).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { engineNoticeTasks } from '../src/modules/task/index.ts';
import {
  type ActionExecutor,
  createWorkflowEngine,
  DEFAULT_BREAKER,
  type EngineNotice,
  type EngineNotify,
  publishWorkflow,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { AUTOMATION_CAPS } from '../src/platform/automation/limits.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// A small cap keeps the tests short; the real numbers are in `limits.ts` and are proven to be read, not copied,
// by the last test in this file.
const CAP = 6;
const SOFT_FRACTION = 0.5; // soft limit = 3 actions in the hour
const SOFT = CAP * SOFT_FRACTION;

const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
// a Task write records a change-feed entry, so the sequencer kind must be registered for the notice sink to work
registry.register(feedSequencerKind(clock, () => registry));
const automation = new AutomationRegistry();
automation.registerTrigger({
  name: 'loop.thing_created',
  module: 'automation',
  eventType: 'loop.thing_created',
  guards: ['record_state'],
  expiry: { dropAfterMs: DAY },
  idempotencyKey: 'run_step_anchor',
  entityType: 'loop_entity',
  onLateEvent: 'start',
});
automation.registerAction({
  name: 'loop_note',
  module: 'automation',
  kind: 'notify_staff',
  guards: ['record_state'],
  expiry: { dropAfterMs: DAY },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'automation',
  pool: 'b',
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  emits: [],
  noEmitReason: 'a test fixture publishes no business event',
});

const acted: string[] = [];
const executor: ActionExecutor = async (_tx, req) => {
  acted.push(req.key);
};
/** What the engine told people. The sink is swapped per test: a spy here, the real Task sink further down. */
const notices: EngineNotice[] = [];
let sink: EngineNotify = async (_tx, n) => {
  notices.push(n);
};

const DEF: WorkflowDefinition = { steps: [{ id: 's1', type: 'action', action: 'notify_staff' }] };

let t: TestDb;
type Fx = { tenantId: string; actor: { kind: 'membership'; id: string } };

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor,
    breaker: {
      fixedCapPerHour: CAP,
      baselineMultiplier: AUTOMATION_CAPS.breakerBaselineMultiplier,
      softFraction: SOFT_FRACTION,
    },
    notify: async (tx, n) => {
      await sink(tx, n);
    },
  });
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

async function fixture(name: string): Promise<Fx> {
  const tn = await makeTenant(t.db, `m607 ${name}`, 'AE');
  const m = await addStaffMember(t.db, keys, {
    tenantId: tn.tenantId,
    email: `m607-${name}-${uuidv7()}@example.invalid`,
  });
  const actor = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tn.tenantId, actor, ['workflows.manage', 'workflows.publish']);
  return { tenantId: tn.tenantId, actor };
}

async function publish(fx: Fx): Promise<string> {
  const { id } = await t.db.withTenant(fx.tenantId, (tx) =>
    publishWorkflow(
      tx,
      {
        clock,
        access: createAccess({ tx, catalogue, actor: fx.actor, clock }),
        automation,
        actor: fx.actor,
        correlationId: uuidv7(),
      },
      { name: `m607-${uuidv7()}`, triggerEvent: 'loop.thing_created', definition: DEF },
    ),
  );
  return id;
}

async function drain(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const got = await new WorkerPool(t.db, registry, clock, {
      pool: 'b',
      workerId: 'm607-b',
      concurrency: 1,
    }).runOnce();
    if (got.length === 0) return;
  }
  throw new Error('queue did not drain');
}

/** Fires `n` events, each about its own record, and runs every step they start. */
async function act(fx: Fx, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await t.db.withTenant(fx.tenantId, (tx) =>
      bus.emit(tx, {
        type: 'loop.thing_created',
        origin: 'user',
        entityType: 'loop_entity',
        entityId: uuidv7(),
        entityVersion: 1,
        correlationId: uuidv7(),
      }),
    );
    await drain();
  }
}

const auditOf = (fx: Fx, action: string) =>
  t.db.withTenant(
    fx.tenantId,
    async (tx) =>
      (
        await sql<{ action: string; data: Record<string, unknown> }>`
        select action, data from platform.audit_log where action = ${action} order by at`.execute(tx.db)
      ).rows,
  );
const workflowRow = (fx: Fx, id: string) =>
  t.db.withTenant(
    fx.tenantId,
    async (tx) =>
      (
        await sql<{ status: string; pause_reason: string | null; soft_warned_at: Date | null }>`
        select status, pause_reason, soft_warned_at from platform.workflow where id = ${id}`.execute(tx.db)
      ).rows[0],
  );
const actionCount = (fx: Fx) =>
  t.db.withTenant(fx.tenantId, async (tx) =>
    Number(
      (await sql<{ n: string }>`select count(*)::text n from platform.workflow_action_log`.execute(tx.db))
        .rows[0]?.n,
    ),
  );

// ====================================================================================================================
describe('M6-07 the circuit breaker warns before it pauses', () => {
  it(`crossing the soft limit (${SOFT} of ${CAP} an hour) warns once, and the actions still go`, async () => {
    const fx = await fixture('soft');
    const id = await publish(fx);
    notices.length = 0;
    // the count is read BEFORE the action is logged, so the action that CROSSES the soft limit is the one after it
    await act(fx, SOFT + 1);
    // every action went through: a soft limit informs, it never withholds
    expect(await actionCount(fx)).toBe(SOFT + 1);
    const warnings = await auditOf(fx, 'workflow.breaker_warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.data).toEqual({ limit: CAP, soft: SOFT, used: SOFT });
    expect(notices.map((n) => n.code)).toEqual(['automation.breaker_soft_limit']);
    // the workflow is untouched: not paused, and a marker records when people were last told
    const row = await workflowRow(fx, id);
    expect(row?.status).toBe('active');
    expect(row?.pause_reason).toBeNull();
    expect(row?.soft_warned_at).not.toBeNull();
  });

  it('more actions in the same hour add no second warning: people are told once an hour, not once per action', async () => {
    const fx = await fixture('soft-once');
    await publish(fx);
    notices.length = 0;
    await act(fx, CAP - 1); // well past the soft limit, still under the hard cap
    expect(await actionCount(fx)).toBe(CAP - 1);
    expect(await auditOf(fx, 'workflow.breaker_warning')).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(await auditOf(fx, 'workflow.breaker_tripped')).toHaveLength(0);
  });

  // The independent review of 2026-12-03 found that "warn once EVER" passed every test. The marker must re-arm, or a
  // workflow that floods again tomorrow warns nobody.
  it('the warning comes again in the NEXT hour: the marker re-arms, it is not a one-off', async () => {
    const fx = await fixture('soft-rearm');
    await publish(fx);
    notices.length = 0;
    await act(fx, SOFT + 1);
    expect(await auditOf(fx, 'workflow.breaker_warning')).toHaveLength(1);
    // an hour and a minute later the rolling window is empty again, so the count climbs from zero
    clock.advance(61 * 60 * 1000);
    await act(fx, SOFT + 1);
    expect(await auditOf(fx, 'workflow.breaker_warning')).toHaveLength(2);
    expect(notices.map((n) => n.code)).toEqual([
      'automation.breaker_soft_limit',
      'automation.breaker_soft_limit',
    ]);
    // and the two notices have different keys, so each makes its own Task
    expect(new Set(notices.map((n) => n.key)).size).toBe(2);
  });

  it('reaching the hard cap pauses the workflow, audits the trip and tells people', async () => {
    const fx = await fixture('trip');
    const id = await publish(fx);
    notices.length = 0;
    await act(fx, CAP + 2); // two more than the cap allows
    // the cap holds: no more actions than the limit were ever performed
    expect(await actionCount(fx)).toBe(CAP);
    const row = await workflowRow(fx, id);
    expect(row?.status).toBe('paused');
    expect(row?.pause_reason).toBe('circuit_breaker');
    const trips = await auditOf(fx, 'workflow.breaker_tripped');
    expect(trips).toHaveLength(1); // one trip, however many runs saw it
    expect(trips[0]?.data).toEqual({ limit: CAP, used: CAP });
    expect(notices.map((n) => n.code)).toEqual([
      'automation.breaker_soft_limit',
      'automation.breaker_tripped',
    ]);
    // the runs that met the paused workflow are HELD, not ended: a resume lets them go (M6-05)
    const held = await t.db.withTenant(
      fx.tenantId,
      async (tx) =>
        (
          await sql<{ outcome_code: string }>`
          select outcome_code from platform.workflow_run_step where outcome_code = 'held_breaker'`.execute(
            tx.db,
          )
        ).rows,
    );
    expect(held.length).toBeGreaterThan(0);
  });

  it('a notice reaches a person: the engine notice port makes one admin-alert Task, and a repeat makes no second', async () => {
    const fx = await fixture('notice-task');
    await publish(fx);
    const realSink = engineNoticeTasks({ clock, registry });
    sink = realSink;
    try {
      await act(fx, SOFT + 1);
      const tasks = await t.db.withTenant(
        fx.tenantId,
        async (tx) =>
          (
            await sql<{ type_code: string; title: string; location_id: string | null }>`
            select type_code, title, location_id from task.task order by created_at`.execute(tx.db)
          ).rows,
      );
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.type_code).toBe('admin_alert');
      // the title is the notice's fixed code: no name, no number, no message text
      expect(tasks[0]?.title).toBe('automation.breaker_soft_limit');
      expect(tasks[0]?.location_id).toBeNull();
      // the same notice again (the same key) finds the Task that exists instead of making a second
      await t.db.withTenant(fx.tenantId, (tx) =>
        realSink(tx, {
          code: 'automation.breaker_soft_limit',
          workflowId: uuidv7(),
          runId: uuidv7(),
          correlationId: uuidv7(),
          key: `wf_breaker_soft:repeat:${fx.tenantId}`,
          data: {},
        }),
      );
      await t.db.withTenant(fx.tenantId, (tx: TenantTx) =>
        realSink(tx, {
          code: 'automation.breaker_soft_limit',
          workflowId: uuidv7(),
          runId: uuidv7(),
          correlationId: uuidv7(),
          key: `wf_breaker_soft:repeat:${fx.tenantId}`,
          data: {},
        }),
      );
      expect(
        await t.db.withTenant(fx.tenantId, async (tx) =>
          Number(
            (await sql<{ n: string }>`select count(*)::text n from task.task`.execute(tx.db)).rows[0]?.n,
          ),
        ),
      ).toBe(2); // the first notice's Task plus ONE for the repeated key
    } finally {
      sink = async (_tx, n) => {
        notices.push(n);
      };
    }
  });

  it("a flood in one tenant never warns or trips another tenant's workflow", async () => {
    const a = await fixture('flood-a');
    const b = await fixture('flood-b');
    const idA = await publish(a);
    const idB = await publish(b);
    await act(a, CAP + 1); // tenant A floods its own workflow
    await act(b, 1); // tenant B does one ordinary thing
    expect((await workflowRow(a, idA))?.status).toBe('paused');
    expect((await workflowRow(b, idB))?.status).toBe('active');
    expect(await auditOf(b, 'workflow.breaker_warning')).toHaveLength(0);
    expect(await auditOf(b, 'workflow.breaker_tripped')).toHaveLength(0);
    expect(await actionCount(b)).toBe(1);
  });

  it('the numbers come from one constants file, read by the engine, not copied into it', () => {
    // `05e` §12.1 point 1 and point 2, mentor defaults measured later (Q-039). A change here is a deploy, and no
    // tenant setting and no route can raise a tenant's own flood limits.
    expect(AUTOMATION_CAPS.breakerFixedCapPerHour).toBe(200);
    expect(AUTOMATION_CAPS.breakerBaselineMultiplier).toBe(10);
    expect(AUTOMATION_CAPS.breakerSoftFraction).toBe(0.8);
    expect(AUTOMATION_CAPS.newWorkflowDays).toBe(7);
    expect(AUTOMATION_CAPS.perConversationPerHourPerWorkflow).toBe(1);
    expect(AUTOMATION_CAPS.perConversationPerDay).toBe(10);
    // and the engine's own default breaker is built from them: the numbers are read, not copied (the independent
    // review found this test could not fail)
    expect(DEFAULT_BREAKER).toEqual({
      fixedCapPerHour: AUTOMATION_CAPS.breakerFixedCapPerHour,
      baselineMultiplier: AUTOMATION_CAPS.breakerBaselineMultiplier,
      softFraction: AUTOMATION_CAPS.breakerSoftFraction,
    });
  });
});
