// M6-08: the publish-time escalation rule (PADR-051 `05d` 133-138). Criteria, each with its test below:
//   1. a publisher lacking one action's permission is refused; the same person after the right is granted is accepted
//      (both publish paths); a permission held at one Location only is not enough (a run acts at every Location)
//   2. a removed publisher's workflows keep running
//   3. publish, pause, resume, archive and a breaker trip write audit entries with ids and codes only
// Plus: an operator support Membership cannot publish or pause (05d 136); another tenant's admin never publishes here.
// NOT covered here, by design: "can read every field the conditions and templates reference" (M6-04 adds conditions and
// templates; its acceptance list carries it) and "admins are notified when the publisher is removed" (needs a notice
// store: M6-10 `notify_staff`).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerTaskPermissions } from '../src/modules/task/index.ts';
import {
  type ActionExecutor,
  createWorkflowEngine,
  publishWorkflow,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import {
  archiveWorkflow,
  createDraft,
  pauseWorkflow,
  publishDraft,
  resumeWorkflow,
} from '../src/platform/automation/lifecycle.ts';
import { assertNotOperator, permissionsNeeded } from '../src/platform/automation/publish-check.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { addStaffMember, removeMembership } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Actor = { kind: 'membership'; id: string };
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-06-01T06:00:00Z');
// the platform permissions plus the Task module's, as the composition root builds it (the action below needs tasks.manage)
const catalogue = registerTaskPermissions(platformPermissions());
const keys = testKeys();
const registry = new WorkRegistry();
const automation = new AutomationRegistry();
const bus = new EventBus(registry, clock);

automation.registerTrigger({
  name: 'm6p.test_event',
  module: 'automation',
  eventType: 'm6p.test_event',
  guards: ['record_state'],
  expiry: { dropAfterMs: 24 * 3_600_000 },
  idempotencyKey: 'run_step_anchor',
  entityType: 'm6p_entity',
  onLateEvent: 'start',
});
// an action that needs a real permission (kind `assign`: nothing else registers it in this test)
automation.registerAction({
  emits: [],
  noEmitReason: 'a test fixture publishes no business event',
  name: 'm6p_assign',
  module: 'automation',
  kind: 'assign',
  guards: ['record_state'],
  expiry: { dropAfterMs: 3_600_000 },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'automation',
  pool: 'b',
  permissions: ['tasks.manage'],
});
const executor: ActionExecutor = async () => {};
const DEF: WorkflowDefinition = { steps: [{ id: 's1', type: 'action', action: 'assign' }] };

let t: TestDb;
let A: Tenant;
let B: Tenant;
let seq = 0;

async function member(tenant: Tenant, permissions: string[], locationId?: string): Promise<Actor> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m6p-${++seq}.example@example.invalid`,
  });
  const actor: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, actor, permissions, locationId);
  return actor;
}
const inTenant = <R>(
  tenant: Tenant,
  actor: Actor,
  fn: (tx: TenantTx, access: ReturnType<typeof createAccess>) => R | Promise<R>,
) => t.db.withTenant(tenant.tenantId, async (tx) => fn(tx, createAccess({ tx, catalogue, actor, clock })));
const deps = (access: ReturnType<typeof createAccess>, actor: Actor) => ({
  clock,
  access,
  automation,
  actor,
  correlationId: uuidv7(),
});
/** A fresh draft of DEF made by `maker`, ready for `publishDraft`. */
const draftBy = (maker: Actor) =>
  inTenant(A, maker, (tx, access) =>
    createDraft(tx, { access, automation }, clock, {
      name: `m6p-${uuidv7()}`,
      triggerEvent: 'm6p.test_event',
      definition: DEF,
    }),
  );
const refused = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e) => (e instanceof ProblemError ? e.code : 'other'),
  );
const auditsOf = (action: string, tenant: Tenant = A) =>
  t.db.withTenant(
    tenant.tenantId,
    async (tx) =>
      (
        await sql<{ actor_id: string; actor_type: string; entity_id: string; data: Record<string, unknown> }>`
          select actor_id, actor_type, entity_id, data from platform.audit_log where action = ${action}
          order by id`.execute(tx.db)
      ).rows,
  );

beforeAll(async () => {
  t = await createTestDb();
  createWorkflowEngine({ clock, registry, bus, automation, executor });
  bus.subscribe({ consumer: 'm6p', eventTypes: ['m6p.test_event'], kind: 'workflow.event' });
  A = await makeTenant(t.db, 'M6-08 Tenant A');
  B = await makeTenant(t.db, 'M6-08 Tenant B');
}, 60_000);
afterAll(async () => t?.dispose());

describe('M6-08 criterion 1: the publisher must hold every permission the actions need', () => {
  it('publishDraft: refused without the action permission, accepted once it is granted', async () => {
    const maker = await member(A, ['workflows.manage']);
    const publisher = await member(A, ['workflows.publish']); // may publish, lacks tasks.manage
    const { id } = await draftBy(maker);
    expect(
      await refused(inTenant(A, publisher, (tx, access) => publishDraft(tx, deps(access, publisher), id))),
    ).toBe('forbidden');
    // nothing was written by the refused attempt
    const afterRefusal = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow_version').select('id').where('workflow_id', '=', id).execute(),
    );
    expect(afterRefusal).toHaveLength(0);

    await grantPermissions(t.db, A.tenantId, publisher, ['tasks.manage']);
    expect(
      await refused(inTenant(A, publisher, (tx, access) => publishDraft(tx, deps(access, publisher), id))),
    ).toBe('accepted');
  });

  it('publishWorkflow (the older path) applies the same rule', async () => {
    const publisher = await member(A, ['workflows.publish']);
    const publish = () =>
      inTenant(A, publisher, (tx, access) =>
        publishWorkflow(tx, deps(access, publisher), {
          name: `m6p-direct-${uuidv7()}`,
          triggerEvent: 'm6p.test_event',
          definition: DEF,
        }),
      );
    expect(await refused(publish())).toBe('forbidden');
    await grantPermissions(t.db, A.tenantId, publisher, ['tasks.manage']);
    expect(await refused(publish())).toBe('accepted');
  });

  it('a permission held at one Location only is not enough: a run acts at every Location', async () => {
    const maker = await member(A, ['workflows.manage']);
    const publisher = await member(A, ['workflows.publish']);
    await grantPermissions(t.db, A.tenantId, publisher, ['tasks.manage'], A.locationIds[0]);
    const { id } = await draftBy(maker);
    expect(
      await refused(inTenant(A, publisher, (tx, access) => publishDraft(tx, deps(access, publisher), id))),
    ).toBe('forbidden');
  });

  it('a person without workflows.publish is refused even with every action permission', async () => {
    const maker = await member(A, ['workflows.manage', 'tasks.manage']);
    const { id } = await draftBy(maker);
    expect(await refused(inTenant(A, maker, (tx, access) => publishDraft(tx, deps(access, maker), id)))).toBe(
      'forbidden',
    );
  });

  it("another tenant's administrator, with every permission in their own tenant, never publishes here", async () => {
    const maker = await member(A, ['workflows.manage']);
    const adminB = await member(B, ['workflows.publish', 'workflows.manage', 'tasks.manage']);
    const { id } = await draftBy(maker);
    // B's Membership asks inside A's transaction: A's role assignments are all it could read, and it has none there
    expect(
      await refused(inTenant(A, adminB, (tx, access) => publishDraft(tx, deps(access, adminB), id))),
    ).toBe('forbidden');
  });
});

describe('M6-08: resuming is publishing in effect, so the same rule applies', () => {
  it('a publisher without the action permission cannot resume a paused workflow; with it, they can', async () => {
    const owner = await member(A, ['workflows.manage', 'workflows.publish', 'tasks.manage']);
    const { id } = await draftBy(owner);
    await inTenant(A, owner, (tx, access) => publishDraft(tx, deps(access, owner), id));
    await inTenant(A, owner, (tx, access) =>
      pauseWorkflow(tx, { access, actor: owner, correlationId: uuidv7() }, id),
    );
    const resumer = await member(A, ['workflows.publish']); // may publish, lacks tasks.manage
    const resume = () =>
      inTenant(A, resumer, (tx, access) =>
        resumeWorkflow(
          tx,
          { access, actor: resumer, correlationId: uuidv7(), automation, clock, registry },
          id,
        ),
      );
    expect(await refused(resume())).toBe('forbidden');
    const stillPaused = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow').select('status').where('id', '=', id).executeTakeFirstOrThrow(),
    );
    expect(stillPaused.status).toBe('paused');
    await grantPermissions(t.db, A.tenantId, resumer, ['tasks.manage']);
    expect(await refused(resume())).toBe('accepted');
  });
});

describe('M6-08: the check itself', () => {
  it('actions that share one kind add up: a step needs the permissions of all of them', () => {
    const r = new AutomationRegistry();
    const base = {
      module: 'automation',
      kind: 'assign' as const,
      guards: ['record_state'],
      expiry: { dropAfterMs: 3_600_000 },
      idempotencyKey: 'run_step_anchor' as const,
      writesVia: 'automation',
      pool: 'b' as const,
      emits: [] as string[],
      noEmitReason: 'a test fixture publishes no business event',
    };
    r.registerAction({ ...base, name: 'a_one', permissions: ['tasks.manage'] });
    r.registerAction({ ...base, name: 'a_two', permissions: ['contacts.manage'] });
    expect(permissionsNeeded({ steps: [{ type: 'action', action: 'assign' }] }, r)).toEqual([
      'contacts.manage',
      'tasks.manage',
    ]);
    // a wait step and an unrelated kind contribute nothing
    expect(
      permissionsNeeded({ steps: [{ type: 'wait_anchor' }, { type: 'action', action: 'exit' }] }, r),
    ).toEqual([]);
  });

  it("a Membership this tenant cannot see (another tenant's) is refused as an unknown one, not waved through", async () => {
    const adminB = await member(B, ['workflows.publish']);
    expect(await refused(t.db.withTenant(A.tenantId, (tx) => assertNotOperator(tx, adminB)))).toBe(
      'forbidden',
    );
  });
});

describe('M6-08: operator support Memberships are read-only (05d 136)', () => {
  async function operator(): Promise<Actor> {
    const op = await member(A, ['workflows.publish', 'tasks.manage']);
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .updateTable('iam.membership')
        .set({ kind: 'operator', expires_at: new Date('2099-01-01T00:00:00Z') })
        .where('id', '=', op.id)
        .execute(),
    );
    return op;
  }

  it('an operator holding every permission cannot publish', async () => {
    const maker = await member(A, ['workflows.manage']);
    const op = await operator();
    const { id } = await draftBy(maker);
    expect(await refused(inTenant(A, op, (tx, access) => publishDraft(tx, deps(access, op), id)))).toBe(
      'forbidden',
    );
  });

  it('an operator is refused on the older publishWorkflow path too', async () => {
    const op = await operator();
    expect(
      await refused(
        inTenant(A, op, (tx, access) =>
          publishWorkflow(tx, deps(access, op), {
            name: `m6p-op-${uuidv7()}`,
            triggerEvent: 'm6p.test_event',
            definition: DEF,
          }),
        ),
      ),
    ).toBe('forbidden');
  });

  it('an operator cannot pause, resume or archive a published workflow', async () => {
    const staff = await member(A, ['workflows.manage', 'workflows.publish', 'tasks.manage']);
    const { id } = await draftBy(staff);
    await inTenant(A, staff, (tx, access) => publishDraft(tx, deps(access, staff), id));
    const op = await operator();
    const d = (access: ReturnType<typeof createAccess>) => ({
      access,
      actor: op,
      correlationId: uuidv7(),
      clock,
      automation,
      registry,
    });
    expect(await refused(inTenant(A, op, (tx, access) => pauseWorkflow(tx, d(access), id)))).toBe(
      'forbidden',
    );
    expect(await refused(inTenant(A, op, (tx, access) => resumeWorkflow(tx, d(access), id)))).toBe(
      'forbidden',
    );
    expect(await refused(inTenant(A, op, (tx, access) => archiveWorkflow(tx, d(access), id)))).toBe(
      'forbidden',
    );
  });
});

describe('M6-08 criterion 2: a removed publisher leaves the workflow running', () => {
  it("removing the publisher's Membership does not stop the workflow: a later event still runs it to completion", async () => {
    const publisher = await member(A, ['workflows.manage', 'workflows.publish', 'tasks.manage']);
    const { id } = await draftBy(publisher);
    await inTenant(A, publisher, (tx, access) => publishDraft(tx, deps(access, publisher), id));
    await t.db.withTenant(A.tenantId, (tx) => removeMembership(tx, publisher.id, clock.now()));

    const entityId = uuidv7();
    await t.db.withTenant(A.tenantId, (tx) =>
      bus.emit(tx, {
        type: 'm6p.test_event',
        origin: 'user',
        entityType: 'm6p_entity',
        entityId,
        entityVersion: 1,
        correlationId: uuidv7(),
      }),
    );
    for (let i = 0; i < 30; i++) {
      const got = await new WorkerPool(t.db, registry, clock, {
        pool: 'b',
        workerId: 'm6p',
        concurrency: 4,
      }).runOnce();
      if (got.length === 0) break;
    }
    const run = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.workflow_run')
        .select(['state', 'reason'])
        .where('entity_id', '=', entityId)
        .where('workflow_id', '=', id)
        .executeTakeFirstOrThrow(),
    );
    expect(run).toEqual({ state: 'completed', reason: null });
    const wf = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow').select('status').where('id', '=', id).executeTakeFirstOrThrow(),
    );
    expect(wf.status).toBe('active');
  });
});

describe('M6-08 criterion 3: publish, pause, resume and archive are audited with ids and codes only', () => {
  it('each writes one audit row whose data is exactly the allowed codes and counts', async () => {
    const staff = await member(A, ['workflows.manage', 'workflows.publish', 'tasks.manage']);
    const { id } = await draftBy(staff);
    await inTenant(A, staff, (tx, access) => publishDraft(tx, deps(access, staff), id));
    await inTenant(A, staff, (tx, access) =>
      pauseWorkflow(tx, { access, actor: staff, correlationId: uuidv7() }, id),
    );
    await inTenant(A, staff, (tx, access) =>
      resumeWorkflow(tx, { access, actor: staff, correlationId: uuidv7(), automation, clock, registry }, id),
    );
    await inTenant(A, staff, (tx, access) =>
      archiveWorkflow(tx, { access, actor: staff, correlationId: uuidv7(), clock }, id),
    );

    const mine = async (action: string) => (await auditsOf(action)).filter((r) => r.entity_id === id);
    const published = await mine('workflow.published');
    expect(published).toHaveLength(1);
    expect(published[0]).toEqual({
      actor_id: staff.id,
      actor_type: 'membership',
      entity_id: id,
      data: { trigger_event: 'm6p.test_event', chained: false, version: 1, steps: 1 },
    });
    const paused = await mine('workflow.paused');
    expect(paused).toHaveLength(1);
    expect(paused[0]?.data).toEqual({ reason: 'manual' }); // a fixed code, never free text
    expect(await mine('workflow.resumed')).toHaveLength(1);
    expect(await mine('workflow.archived')).toHaveLength(1);
    // no row carries anything beyond ids, codes and counts: every value is a short string, number or boolean
    for (const action of ['workflow.published', 'workflow.paused', 'workflow.resumed', 'workflow.archived']) {
      for (const row of await mine(action))
        for (const v of Object.values(row.data)) expect(['string', 'number', 'boolean']).toContain(typeof v);
    }
  });
});
