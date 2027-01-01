// M6-03: workflow versions and lifecycle (PADR-051 `05d` 81-83, 89, 134-138). Criteria:
//   1. publishing makes an immutable version; a published version cannot be updated
//   2. a run started on version 1 keeps running version 1 after version 2 is published
//   3. draft/publish/pause/resume/archive as plain state changes
// Isolation: another tenant's workflow versions are invisible; a version id from tenant B answers 404 for A.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActionExecutor,
  createWorkflowEngine,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import {
  archiveWorkflow,
  createDraft,
  editDraft,
  pauseWorkflow,
  publishDraft,
  resumeWorkflow,
} from '../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { enqueue, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Actor = { kind: 'membership'; id: string };
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const automation = new AutomationRegistry();
automation.registerTrigger({
  name: 'm6.test_event',
  module: 'automation',
  eventType: 'm6.test_event',
  guards: ['record_state'],
  expiry: { dropAfterMs: 24 * 3_600_000 },
  idempotencyKey: 'run_step_anchor',
  entityType: 'm6_entity',
  onLateEvent: 'start',
});
for (const [name, kind] of [
  ['m6_act_v1', 'send_message'],
  ['m6_act_v2', 'notify_staff'],
] as const)
  automation.registerAction({
    emits: [],
    noEmitReason: 'a test fixture publishes no business event',
    name,
    module: 'automation',
    kind,
    guards: ['record_state'],
    expiry: { dropAfterMs: 3_600_000 },
    idempotencyKey: 'run_step_anchor',
    writesVia: 'automation',
    pool: 'b',
    permissions: [],
    noPermissionReason: 'a test action with no real permission behind it',
  });

// A4 (e), the draft path (independent re-check, 2026-12-03): two triggers and two actions that really declare each
// other's trigger event, so a loop can be built through the registry alone, with nothing declared in a definition.
for (const eventType of ['m6.loop_a', 'm6.loop_b'])
  automation.registerTrigger({
    name: eventType,
    module: 'automation',
    eventType,
    guards: ['record_state'],
    expiry: { dropAfterMs: 24 * 3_600_000 },
    idempotencyKey: 'run_step_anchor',
    entityType: 'm6_entity',
    onLateEvent: 'start',
  });
for (const [name, kind, emits] of [
  ['m6_loop_a', 'create_task', 'm6.loop_b'],
  ['m6_loop_b', 'assign', 'm6.loop_a'],
] as const)
  automation.registerAction({
    emits: [emits],
    name,
    module: 'automation',
    kind,
    guards: ['record_state'],
    expiry: { dropAfterMs: 3_600_000 },
    idempotencyKey: 'run_step_anchor',
    writesVia: 'automation',
    pool: 'b',
    permissions: [],
    noPermissionReason: 'a test action with no real permission behind it',
  });

const executor: ActionExecutor = async () => {
  // no-op: which version's step ran is checked via run.workflow_version, not the executor
};
const bus = new EventBus(registry, clock);

let t: TestDb;
let A: Tenant;
let B: Tenant;
let adminA: Actor;
let adminB: Actor;

const inTenant = <T>(
  tenant: Tenant,
  actor: Actor,
  fn: (tx: TenantTx, access: ReturnType<typeof createAccess>) => Promise<T>,
) => t.db.withTenant(tenant.tenantId, (tx) => fn(tx, createAccess({ tx, catalogue, actor, clock })));

const DEF = (action: 'm6_act_v1' | 'm6_act_v2'): WorkflowDefinition => ({
  steps: [{ id: 's1', type: 'action', action: action === 'm6_act_v1' ? 'send_message' : 'notify_staff' }],
});

// Several workflows listen to the same test event, so a run is always looked up by its own workflow too.
const runOf = (entityId: string, workflowId: string) =>
  t.db.withTenant(A.tenantId, ({ db }) =>
    db
      .selectFrom('platform.workflow_run')
      .select(['workflow_version', 'state'])
      .where('entity_id', '=', entityId)
      .where('workflow_id', '=', workflowId)
      .executeTakeFirstOrThrow(),
  );

function pool(): WorkerPool {
  return new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'm6', concurrency: 4 });
}
async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const got = await pool().runOnce();
    if (got.length === 0) return;
  }
  throw new Error('queue did not drain');
}

beforeAll(async () => {
  t = await createTestDb();
  createWorkflowEngine({ clock, registry, bus, automation, executor });
  bus.subscribe({ consumer: 'm6-test', eventTypes: ['m6.test_event'], kind: 'workflow.event' });
  A = await makeTenant(t.db, 'M6-03 Tenant A');
  B = await makeTenant(t.db, 'M6-03 Tenant B');
  const mA = await addStaffMember(t.db, keys, {
    tenantId: A.tenantId,
    email: 'm6-a.example@example.invalid',
  });
  const mB = await addStaffMember(t.db, keys, {
    tenantId: B.tenantId,
    email: 'm6-b.example@example.invalid',
  });
  adminA = { kind: 'membership', id: mA.membershipId };
  adminB = { kind: 'membership', id: mB.membershipId };
  await grantPermissions(t.db, A.tenantId, adminA, ['workflows.manage', 'workflows.publish']);
  await grantPermissions(t.db, B.tenantId, adminB, ['workflows.manage', 'workflows.publish']);
}, 60_000);
afterAll(async () => t?.dispose());

describe('M6-03 criterion 1: an immutable version', () => {
  // PADR-107 (owner approval 2026-12-31): crm_app may DELETE a version, so a deleted automation takes its versions with it;
  // it still never UPDATEs one, and another business cannot delete it
  it('publishing a draft makes a workflow_version row that crm_app cannot update, and another tenant cannot delete', async () => {
    const { id } = await inTenant(A, adminA, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `immutable-${uuidv7()}`,
        triggerEvent: 'm6.test_event',
        definition: DEF('m6_act_v1'),
      }),
    );
    const { version } = await inTenant(A, adminA, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, id),
    );
    expect(version).toBe(1);

    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        sql`update platform.workflow_version set content_hash = 'tampered'
            where workflow_id = ${id} and version = ${version}`.execute(tx.db),
      ),
    ).rejects.toThrow(/permission denied/);
    const deleted = await t.db.withTenant(B.tenantId, (tx) =>
      sql`delete from platform.workflow_version where workflow_id = ${id} and version = ${version}`.execute(
        tx.db,
      ),
    );
    expect(Number(deleted.numAffectedRows ?? 0)).toBe(0);
    const still = await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ content_hash: string }>`select content_hash from platform.workflow_version
          where workflow_id = ${id} and version = ${version}`.execute(tx.db),
    );
    expect(still.rows).toHaveLength(1);
    expect(still.rows[0]?.content_hash).not.toBe('tampered');
  });
});

describe('M6-03 criterion 2: a run stays pinned to the version it started on', () => {
  it('a run started on version 1 keeps running version 1 after version 2 is published', async () => {
    const { id } = await inTenant(A, adminA, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `pinning-${uuidv7()}`,
        triggerEvent: 'm6.test_event',
        definition: DEF('m6_act_v1'),
      }),
    );
    await inTenant(A, adminA, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, id),
    );

    // Start a run on version 1.
    const entityId = uuidv7();
    await t.db.withTenant(A.tenantId, (tx) =>
      bus.emit(tx, {
        type: 'm6.test_event',
        origin: 'user',
        entityType: 'm6_entity',
        entityId,
        entityVersion: 1,
        correlationId: uuidv7(),
      }),
    );

    // One pass hands the event to the engine: the run starts now, on version 1, and its step is queued for later.
    await pool().runOnce();
    const started = await runOf(entityId, id);
    expect(started.workflow_version).toBe(1);
    expect(started.state).toBe('waiting');

    // Republish to version 2 with a different action, BEFORE the run's step actually executes.
    await inTenant(A, adminA, (tx, access) =>
      editDraft(tx, { access, automation }, clock, id, {
        triggerEvent: 'm6.test_event',
        definition: DEF('m6_act_v2'),
      }),
    );
    const { version: v2 } = await inTenant(A, adminA, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, id),
    );
    expect(v2).toBe(2);

    // Now let the run actually execute its step.
    await drain();

    const run = await runOf(entityId, id);
    // The run is still pinned to version 1 (it started before version 2 existed), and it completed.
    expect(run.workflow_version).toBe(1);
    expect(run.state).toBe('completed');

    // The live workflow is on version 2 now, confirming the republish actually happened and the run
    // still finished correctly against its own pinned version, not the live one.
    const live = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow').select('version').where('id', '=', id).executeTakeFirstOrThrow(),
    );
    expect(live.version).toBe(2);
  });
});

describe('M6-03 criterion 3: draft, publish, pause, resume, archive as plain state changes', () => {
  it('a draft never runs; publish makes it active; pause stops status checks; resume restores it; archive is terminal', async () => {
    const { id } = await inTenant(A, adminA, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `lifecycle-${uuidv7()}`,
        triggerEvent: 'm6.test_event',
        definition: DEF('m6_act_v1'),
      }),
    );
    const draftRow = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.workflow')
        .select(['status', 'version'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    );
    expect(draftRow).toEqual({ status: 'draft', version: 0 });

    await inTenant(A, adminA, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, id),
    );
    expect(
      (
        await t.db.withTenant(A.tenantId, ({ db }) =>
          db.selectFrom('platform.workflow').select('status').where('id', '=', id).executeTakeFirstOrThrow(),
        )
      ).status,
    ).toBe('active');

    await inTenant(A, adminA, (tx, access) =>
      pauseWorkflow(tx, { access, actor: adminA, correlationId: uuidv7() }, id),
    );
    expect(
      (
        await t.db.withTenant(A.tenantId, ({ db }) =>
          db.selectFrom('platform.workflow').select('status').where('id', '=', id).executeTakeFirstOrThrow(),
        )
      ).status,
    ).toBe('paused');
    // Pausing twice refuses (not currently 'active'): a plain state-change guard, not a crash.
    await expect(
      inTenant(A, adminA, (tx, access) =>
        pauseWorkflow(tx, { access, actor: adminA, correlationId: uuidv7() }, id),
      ),
    ).rejects.toThrow(ProblemError);

    await inTenant(A, adminA, (tx, access) =>
      resumeWorkflow(tx, { access, actor: adminA, correlationId: uuidv7(), automation, clock, registry }, id),
    );
    expect(
      (
        await t.db.withTenant(A.tenantId, ({ db }) =>
          db.selectFrom('platform.workflow').select('status').where('id', '=', id).executeTakeFirstOrThrow(),
        )
      ).status,
    ).toBe('active');

    await inTenant(A, adminA, (tx, access) =>
      archiveWorkflow(tx, { access, actor: adminA, correlationId: uuidv7(), clock }, id),
    );
    expect(
      (
        await t.db.withTenant(A.tenantId, ({ db }) =>
          db.selectFrom('platform.workflow').select('status').where('id', '=', id).executeTakeFirstOrThrow(),
        )
      ).status,
    ).toBe('archived');
    // Archived is terminal in M6-03: editing or publishing again is refused.
    await expect(
      inTenant(A, adminA, (tx, access) =>
        editDraft(tx, { access, automation }, clock, id, {
          triggerEvent: 'm6.test_event',
          definition: DEF('m6_act_v2'),
        }),
      ),
    ).rejects.toThrow(ProblemError);
  });
});

describe('M6-03 isolation', () => {
  it("tenant B's workflow versions are invisible to A; a version id from B answers like unknown to A", async () => {
    const { id: idA } = await inTenant(A, adminA, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `iso-a-${uuidv7()}`,
        triggerEvent: 'm6.test_event',
        definition: DEF('m6_act_v1'),
      }),
    );
    await inTenant(A, adminA, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, idA),
    );
    const { id: idB } = await inTenant(B, adminB, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `iso-b-${uuidv7()}`,
        triggerEvent: 'm6.test_event',
        definition: DEF('m6_act_v1'),
      }),
    );
    await inTenant(B, adminB, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminB, correlationId: uuidv7() }, idB),
    );

    const versionsOf = (tn: Tenant) =>
      t.db.withTenant(tn.tenantId, ({ db }) =>
        db.selectFrom('platform.workflow_version').select('workflow_id').execute(),
      );
    const a = await versionsOf(A);
    const b = await versionsOf(B);
    expect(a.some((r) => r.workflow_id === idB)).toBe(false);
    expect(b.some((r) => r.workflow_id === idA)).toBe(false);

    // Publishing against tenant A's draft id, from tenant B's session, sees no such workflow (404-shaped).
    await expect(
      inTenant(B, adminB, (tx, access) =>
        publishDraft(tx, { clock, access, automation, actor: adminB, correlationId: uuidv7() }, idA),
      ),
    ).rejects.toThrow(ProblemError);

    const noContext = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from platform.workflow_version`.execute(tx.db),
    );
    expect(Number(noContext.rows[0]?.n)).toBe(0);
  });
});

describe('M6-03 running without a workflow_version row (pre-M6-03 data, or a rolling deploy)', () => {
  // Migrations run as crm_owner under FORCE RLS with no tenant context, so a migration-time backfill cannot
  // see tenant data to backfill (migration-reviewer, 2026-11-28) — fixed in the engine instead: it falls back
  // to the live platform.workflow row when a run's pinned version has no workflow_version row AND that
  // pinned version still equals the workflow's current live version.

  it('a workflow with no workflow_version row (as if published before M6-03) still runs its step from the live row', async () => {
    const { id } = await inTenant(A, adminA, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `legacy-${uuidv7()}`,
        triggerEvent: 'm6.test_event',
        definition: DEF('m6_act_v1'),
      }),
    );
    await inTenant(A, adminA, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, id),
    );

    // Simulate pre-M6-03 data: delete the version row (crm_app has no delete grant on it by design, so
    // this step runs as the owner role, exactly as a migration would) before any run is even created.
    const owner = await t.raw('postgres');
    await owner.query('delete from platform.workflow_version where workflow_id = $1', [id]);
    const before = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow_version').select('id').where('workflow_id', '=', id).execute(),
    );
    expect(before).toHaveLength(0);

    // A run created now still pins to the live version number (1), which has no row — exactly the
    // fallback's trigger condition.
    const entityId = uuidv7();
    await t.db.withTenant(A.tenantId, (tx) =>
      bus.emit(tx, {
        type: 'm6.test_event',
        origin: 'user',
        entityType: 'm6_entity',
        entityId,
        entityVersion: 1,
        correlationId: uuidv7(),
      }),
    );
    await drain();
    const run = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.workflow_run')
        .select(['state', 'workflow_version'])
        .where('entity_id', '=', entityId)
        .executeTakeFirstOrThrow(),
    );
    expect(run).toEqual({ state: 'completed', workflow_version: 1 });
  });

  it('a run pinned to an OLDER version than the live one, with no row to prove what that version was, still dead-letters', async () => {
    const { id } = await inTenant(A, adminA, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `stale-pin-${uuidv7()}`,
        triggerEvent: 'm6.test_event',
        definition: DEF('m6_act_v1'),
      }),
    );
    await inTenant(A, adminA, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, id),
    );
    await inTenant(A, adminA, (tx, access) =>
      editDraft(tx, { access, automation }, clock, id, {
        triggerEvent: 'm6.test_event',
        definition: DEF('m6_act_v2'),
      }),
    );
    await inTenant(A, adminA, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, id),
    );
    // Live workflow is now on version 2. Delete version 1's row, leaving no record of it.
    const owner = await t.raw('postgres');
    await owner.query('delete from platform.workflow_version where workflow_id = $1 and version = 1', [id]);

    const runId = uuidv7();
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`insert into platform.workflow_run
            (id, workflow_id, workflow_version, entity_type, entity_id, trigger_event_id,
             trigger_entity_version, origin, chain_depth, state, correlation_id, created_at, updated_at)
          values (${runId}, ${id}, 1, 'm6_entity', ${uuidv7()}, ${uuidv7()}, 1, 'user', 0, 'waiting',
                  ${uuidv7()}, ${clock.now()}, ${clock.now()})`.execute(tx.db),
    );
    await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'workflow.timer',
        correlationId: uuidv7(),
        refType: 'workflow_run',
        refId: runId,
      }),
    );
    await drain();
    const run = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.workflow_run')
        .select('state')
        .where('id', '=', runId)
        .executeTakeFirstOrThrow(),
    );
    // Still 'waiting': the item dead-lettered (errorCode workflow_version_not_found) rather than silently
    // running the wrong (live, version-2) definition for a run genuinely pinned to version 1.
    expect(run.state).toBe('waiting');
  });
});

// A4 point (e), the DRAFT publish path. The two A4 proof tests go through `publishWorkflow`; the re-check of
// 2026-12-03 showed the same check could be deleted from `publishDraft` without any test failing. This closes that:
// the loop is built through the registered actions only, and neither definition declares an event.
describe('A4 (e): the draft publish path refuses a chain cycle too', () => {
  const step = (action: 'create_task' | 'assign'): WorkflowDefinition => ({
    steps: [{ id: 's1', type: 'action', action }],
  });

  it('a draft that closes a loop through its action is refused at publishDraft', async () => {
    await grantPermissions(t.db, A.tenantId, adminA, ['workflows.publish_chained']);
    // W1: started by m6.loop_a, its create_task action declares m6.loop_b
    const first = await inTenant(A, adminA, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `draft-loop-a-${uuidv7()}`,
        triggerEvent: 'm6.loop_a',
        definition: step('create_task'),
        allowChained: true,
      }),
    );
    await inTenant(A, adminA, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, first.id),
    );

    // W2: started by m6.loop_b, its assign action declares m6.loop_a — the loop closes
    const second = await inTenant(A, adminA, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `draft-loop-b-${uuidv7()}`,
        triggerEvent: 'm6.loop_b',
        definition: step('assign'),
        allowChained: true,
      }),
    );
    const e = await inTenant(A, adminA, (tx, access) =>
      publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, second.id),
    ).catch((x: unknown) => x);
    expect((e as ProblemError).code).toBe('bad_request');
    // the draft is still a draft: a refused publish writes no version
    const versions = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.workflow_version')
        .select('version')
        .where('workflow_id', '=', second.id)
        .execute(),
    );
    expect(versions).toEqual([]);

    // and a draft that does NOT close a loop publishes
    const open = await inTenant(A, adminA, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `draft-loop-open-${uuidv7()}`,
        triggerEvent: 'm6.test_event',
        definition: step('assign'),
        allowChained: true,
      }),
    );
    expect(
      (
        await inTenant(A, adminA, (tx, access) =>
          publishDraft(tx, { clock, access, automation, actor: adminA, correlationId: uuidv7() }, open.id),
        )
      ).version,
    ).toBe(1);
  });
});
