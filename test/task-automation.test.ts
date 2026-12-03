// Task automation (M1-12; PADR-051, 05d:103-104, TASKS-S17 430 and 451, A10 gap (h)). Acceptance:
//   (1) an automation rule creates a task through the registry action; a retention hold or an opt-out guard blocks the
//       rule action;
//   (2) A10 deadline tasks and the one admin alert for re-categorized templates.
// Proved here on the real workflow engine and real PostgreSQL:
//   - B1: a rule triggered on a Contact (or an Inquiry) runs create_task with no booking row anywhere;
//   - the task carries origin automation, the run id and the step's execution key; a retried step makes one task;
//   - contact_not_held and contact_marketing_allowed exit the run as guard_failed and make no task, and fail closed for
//     a merged, erased or unknown Contact; each has a positive twin that does make the task;
//   - a kind with no implementation still fails loudly (the fallback executor), nothing silently skipped;
//   - deadline tasks: one per affected booking, due 24 h before it (clamped to now), none when the template did not
//     become stricter, and exactly one admin alert under 5 concurrent calls (5 rounds);
//   - isolation: a rule in tenant A never makes a task in B, and B's own rule works.
// A4 (test/proofs/a4-workflow.test.ts) and A10 (test/proofs/a10-*.test.ts) stay unchanged and are run beside this file.
//
// Written from the spec (scratchpad m1-12-spec.md) before the code. Assumed beyond the spec:
//   - the engine runs an impl registered with AutomationRegistry.registerActionImpl(kind, impl) and falls back to the
//     injected executor for kinds with none (so a test can build its own engine with a throwing executor);
//   - registerTaskAutomation(automation, { clock, registry }) registers the create_task ActionDef and its impl;
//   - registerContactGuards(automation) registers contact_not_held and contact_marketing_allowed beside
//     contact_not_merging;
//   - a run on an Inquiry makes a task with inquiry_id = the Inquiry and contact_id = its Contact;
//   - the create_task params are type_code (a code) and due_in_hours (whole hours as a string).
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addContactPoint,
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  placeContactHold,
  proposeMerge,
  recordConsent,
  registerContactGuards,
} from '../src/modules/contact/index.ts';
import { createInquiry, ensureInquirySetup, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import {
  deadlineTasksForStricterTemplate,
  registerTaskAutomation,
  registerTaskPermissions,
  type TaskCtx,
  taskErasureHook,
} from '../src/modules/task/index.ts';
import {
  type ActionExecutor,
  createWorkflowEngine,
  publishWorkflow,
  WORKFLOW_TIMER_KIND,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import {
  type ActionDef,
  AutomationRegistry,
  validateAction,
  validateTrigger,
} from '../src/platform/automation/registry.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-11-09T08:00:00Z');
// as the composition root builds it: the platform permissions plus the Task module's (create_task declares tasks.manage)
const catalogue = registerTaskPermissions(platformPermissions());
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);
const keys = fingerprintKeys(Buffer.alloc(32, 7));
const CONTACT_EVENT = 'test.contact_flagged';
const INQUIRY_EVENT = 'test.inquiry_flagged';
const ALL = new Grants(
  ['contacts.view', 'retention_hold.view', 'retention.manage', 'tasks.view', 'tasks.manage'].map(
    (permission) => ({ permission, scope: { type: 'tenant' as const } }),
  ),
);

// The catalogue as the composition root builds it, plus two test triggers. Triggers come before the engine: it
// subscribes to the trigger events when it is created.
const automation = new AutomationRegistry();
for (const eventType of [CONTACT_EVENT, INQUIRY_EVENT])
  automation.registerTrigger({
    name: eventType,
    module: 'tests',
    eventType,
    guards: ['record_state'],
    expiry: { dropAfterMs: 30 * DAY },
    idempotencyKey: 'run_step_anchor',
    entityType: eventType.includes('inquiry') ? 'inquiry' : 'contact',
    onLateEvent: 'start',
  });
registerContactGuards(automation);
registerTaskAutomation(automation, { clock, registry });
// a kind that has a definition but no implementation (to prove the fallback still fails loudly)
automation.registerAction({
  name: 'test_send',
  module: 'tests',
  kind: 'send_message',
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
/** As buildRuntime: a kind with no implementation reaches this and fails loudly. */
const fallbackCalls: string[] = [];
const fallback: ActionExecutor = async (_tx, req) => {
  fallbackCalls.push(req.action);
  throw new Error(`action ${String(req.action)} has no implementation yet`);
};

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(contactErasureKind(t.db));
  createWorkflowEngine({ clock, registry, bus, automation, executor: fallback });
});
afterAll(async () => {
  await t?.dispose();
});

// ---- helpers ----------------------------------------------------------------------------------------------------------

let seq = 0;
async function fixture(name: string): Promise<Tenant> {
  const tenant = await makeTenant(t.db, `Task Auto ${name} ${++seq}`);
  await grantPermissions(
    t.db,
    tenant.tenantId,
    { kind: 'membership', id: tenant.adminMembershipId as string },
    // create_task declares tasks.manage, and the publisher must hold it (the escalation rule, M6-08)
    ['workflows.publish', 'tasks.manage'],
  );
  await t.db.withTenant(tenant.tenantId, (tx) => ensureInquirySetup(ctx(tx) as InquiryCtx));
  return tenant;
}
const ctx = (tx: TenantTx, origin: TaskCtx['origin'] = 'user'): TaskCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin,
});
const run = <R>(tenant: Tenant, fn: (c: TaskCtx) => Promise<R>, origin: TaskCtx['origin'] = 'user') =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx, origin)));
const q = <R = Record<string, unknown>>(tenant: Tenant, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tenant.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const loc = (tenant: Tenant) => tenant.locationIds[0] as string;
const person = (tenant: Tenant, name: string) =>
  run(tenant, (c) => createContact(c as ContactCtx, { name, locationId: loc(tenant) }));

const publish = (tenant: Tenant, name: string, triggerEvent: string, definition: WorkflowDefinition) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    publishWorkflow(
      tx,
      {
        clock,
        access: createAccess({
          tx,
          catalogue,
          actor: { kind: 'membership', id: tenant.adminMembershipId as string },
          clock,
        }),
        automation,
        actor: { kind: 'membership', id: tenant.adminMembershipId as string },
        correlationId: uuidv7(),
      },
      { name, triggerEvent, definition },
    ),
  );
const makeTask = (guards: string[], params: Record<string, string> = { type_code: 'follow_up' }) =>
  ({
    steps: [{ id: 'make_task', type: 'action', action: 'create_task', guards, params }],
  }) as WorkflowDefinition;
/** A business event on a Contact (or Inquiry), as a module command emits it. */
const flag = (tenant: Tenant, entityId: string, type = CONTACT_EVENT) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    bus.emit(tx, {
      type,
      origin: 'user',
      entityType: type === CONTACT_EVENT ? 'contact' : 'inquiry',
      entityId,
      entityVersion: 1,
      correlationId: uuidv7(),
    }),
  );
async function drain(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const got = await new WorkerPool(t.db, registry, clock, {
      pool: 'b',
      workerId: 'task-auto',
      concurrency: 4,
    }).runOnce();
    if (got.length === 0) return;
  }
  throw new Error('queue did not drain');
}
interface RunRow {
  id: string;
  state: string;
  reason: string | null;
  entity_id: string;
}
const runsFor = (tenant: Tenant, entityId: string) =>
  q<RunRow>(
    tenant,
    sql`select id, state, reason, entity_id from platform.workflow_run where entity_id = ${entityId} order by created_at, id`,
  );
interface TaskRow {
  id: string;
  contact_id: string | null;
  inquiry_id: string | null;
  location_id: string | null;
  assignee_membership_id: string | null;
  booking_id: string | null;
  type_code: string;
  title: string | null;
  state: string;
  origin: string;
  workflow_run_id: string | null;
  execution_key: string | null;
  due_at: Date | null;
}
const tasksOf = (tenant: Tenant, contactId: string) =>
  q<TaskRow>(tenant, sql`select * from task.task where contact_id = ${contactId} order by id`);
const allTasks = (tenant: Tenant) => q<TaskRow>(tenant, sql`select * from task.task order by id`);
const bookingCount = async (tenant: Tenant) =>
  (await q<{ n: number }>(tenant, sql`select count(*)::int as n from platform.booking`))[0]?.n ?? -1;

/** A booking of a Contact at the tenant's first Location. */
const booking = (tenant: Tenant, contactId: string, at: Date) =>
  t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${uuidv7()}`, duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const b = await db
      .insertInto('platform.booking')
      .values({
        location_id: loc(tenant),
        service_id: svc.id,
        starts_at: at,
        ends_at: new Date(at.getTime() + 30 * MIN),
        capacity: 1,
        cancel_reason: null,
        rebooked_booking_id: null,
        updated_at: at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: b.id,
        contact_id: contactId,
        status: 'booked',
        attended_at: null,
        overbook_reason: null,
        updated_at: at,
      })
      .execute();
    return b.id;
  });

let phoneSeq = 300;
/** a Contact with a phone and, optionally, a marketing consent record on it */
async function withPhone(tenant: Tenant, name: string, consent?: 'opt_in' | 'opt_out') {
  const p = await person(tenant, name);
  const point = await run(tenant, (c) =>
    addContactPoint(c as ContactCtx, p.id, {
      kind: 'phone',
      value: `+9715077${String(++phoneSeq).padStart(5, '0')}`,
    }),
  );
  if (consent)
    await run(tenant, (c) =>
      recordConsent(c as ContactCtx, {
        contactPointId: point.id,
        contactId: p.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: consent,
        source: 'form',
      }),
    );
  return p;
}

// ---- the catalogue ------------------------------------------------------------------------------------------------------

describe('the catalogue', () => {
  it('registerTaskAutomation adds the create_task action; registerContactGuards adds the hold and marketing guards', () => {
    const fresh = new AutomationRegistry();
    registerContactGuards(fresh);
    registerTaskAutomation(fresh, { clock, registry });
    const def = fresh.actions().find((a) => a.kind === 'create_task');
    expect(def, 'a create_task ActionDef').toBeDefined();
    expect(def?.guards.length).toBeGreaterThan(0);
    expect(def?.idempotencyKey).toBe('run_step_anchor');
    for (const g of ['contact_not_merging', 'contact_not_held', 'contact_marketing_allowed'])
      expect(fresh.guard(g), `guard ${g}`).toBeDefined();
  });

  it('every trigger and action the production wiring registers passes the registry rules, and the sweep can fail (M6-04)', () => {
    const fresh = new AutomationRegistry();
    registerContactGuards(fresh);
    registerTaskAutomation(fresh, { clock, registry });
    expect(fresh.actions().length).toBeGreaterThan(0);
    for (const a of fresh.actions()) expect(() => validateAction(a), a.name).not.toThrow();
    // production registers no TRIGGER yet (M6-04 adds none); this loop covers the first one the day it is added
    for (const tr of fresh.triggers()) expect(() => validateTrigger(tr), tr.name).not.toThrow();
    // the sweep is only worth something if a missing piece fails it: break each one on a real declaration
    const real = fresh.actions().find((a) => a.kind === 'create_task') as ActionDef;
    expect(() => validateAction({ ...real, guards: [] })).toThrow(/guard/);
    expect(() => validateAction({ ...real, expiry: undefined as never })).toThrow(/expiry/);
    expect(() => validateAction({ ...real, idempotencyKey: undefined as never })).toThrow(/idempotency/);
    expect(() => validateAction({ ...real, permissions: undefined as never })).toThrow(/permissions/);
  });

  it('every action the production wiring registers declares permissions that exist in the permission catalogue (M6-08)', () => {
    // a misspelt permission would otherwise fail only at a customer's first publish; this makes it fail in CI
    const fresh = new AutomationRegistry();
    registerContactGuards(fresh);
    registerTaskAutomation(fresh, { clock, registry });
    expect(fresh.actions().length).toBeGreaterThan(0);
    for (const a of fresh.actions())
      for (const permission of a.permissions)
        expect(catalogue.has(permission), `${a.name} declares ${permission}`).toBe(true);
    expect(fresh.actions().find((a) => a.kind === 'create_task')?.permissions).toEqual(['tasks.manage']);
  });

  it('a free-text task type in the step params is refused at publish (B3)', async () => {
    const tenant = await fixture('b3');
    const refused = await publish(
      tenant,
      'free-text',
      CONTACT_EVENT,
      makeTask([], { type_code: 'Call Mrs Oxbury' }),
    ).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ProblemError);
    expect((refused as ProblemError).code).toBe('bad_request');
    // and the same rule with a code is accepted (the refusal is the free text, not the rule)
    await expect(publish(tenant, 'code', CONTACT_EVENT, makeTask([]))).resolves.toMatchObject({
      id: expect.any(String),
    });
  });

  it('the API and the worker processes both register the task action and the guards', () => {
    // the API's composition is src/app/compose.ts (main.ts only starts it); the worker registers its own set
    expect(readFileSync('src/app/main.ts', 'utf8')).toMatch(/composeApi\(/);
    for (const entry of ['src/app/compose.ts', 'src/app/worker.ts']) {
      const text = readFileSync(entry, 'utf8');
      expect(text, entry).toMatch(/registerTaskAutomation\(/);
      expect(text, entry).toMatch(/registerContactGuards\((runtime\.)?automation\)/);
    }
    const main = readFileSync('src/app/compose.ts', 'utf8');
    for (const name of ['registerTaskPermissions', 'registerTaskRoutes', 'taskMergeMover', 'taskErasureHook'])
      expect(main, name).toContain(name);
  });
});

// ---- acceptance (1): a rule creates a task; a hold or an opt-out blocks it -----------------------------------------------

describe('M1-12 acceptance: an automation rule creates a task through the registry action', () => {
  it('B1: a Contact-triggered rule runs create_task with no booking row; the task records origin, run and execution key', async () => {
    const tenant = await fixture('b1');
    await publish(tenant, 'follow-up', CONTACT_EVENT, makeTask(['contact_not_held']));
    const p = await person(tenant, 'Auto Owner Thessaly');
    expect(await bookingCount(tenant)).toBe(0);
    await flag(tenant, p.id);
    await drain();
    const runs = await runsFor(tenant, p.id);
    expect(runs.map((r) => [r.state, r.reason])).toEqual([['completed', null]]);
    const made = await tasksOf(tenant, p.id);
    expect(made).toHaveLength(1);
    const runId = runs[0]?.id as string;
    expect(made[0]).toMatchObject({
      type_code: 'follow_up',
      origin: 'automation',
      state: 'open',
      workflow_run_id: runId,
      execution_key: `${runId}|make_task|-`,
      contact_id: p.id,
      location_id: loc(tenant),
      booking_id: null,
    });
    expect(await bookingCount(tenant)).toBe(0);
    expect(fallbackCalls).not.toContain('create_task');
    const feed = await q<{ origin: string; op: string }>(
      tenant,
      sql`select origin, op from platform.change_entry where entity_type = 'task' and entity_id = ${made[0]?.id}`,
    );
    expect(feed).toEqual([{ origin: 'automation', op: 'created' }]);
  });

  it('B1: an Inquiry-triggered rule makes a task on the Inquiry and its Contact', async () => {
    const tenant = await fixture('b1-inquiry');
    await publish(tenant, 'inquiry-follow-up', INQUIRY_EVENT, makeTask([]));
    const p = await person(tenant, 'Auto Inquiry Owner');
    const inq = await run(tenant, (c) =>
      createInquiry(c as InquiryCtx, { contactId: p.id, locationId: loc(tenant) }),
    );
    await flag(tenant, inq.id, INQUIRY_EVENT);
    await drain();
    expect((await runsFor(tenant, inq.id)).map((r) => r.state)).toEqual(['completed']);
    expect(await tasksOf(tenant, p.id)).toMatchObject([
      { inquiry_id: inq.id, contact_id: p.id, origin: 'automation' },
    ]);
  });

  it('a retention hold blocks the action: the run exits guard_failed and makes no task; an unheld Contact gets one', async () => {
    const tenant = await fixture('hold');
    await publish(tenant, 'follow-up', CONTACT_EVENT, makeTask(['contact_not_held']));
    const held = await person(tenant, 'Auto Held Ormsby');
    const free = await person(tenant, 'Auto Free Ormsby');
    await run(tenant, (c) =>
      placeContactHold(c as ContactCtx, held.id, { reason: 'dispute', reviewOn: '2027-06-01' }),
    );
    await flag(tenant, held.id);
    await flag(tenant, free.id);
    await drain();
    expect((await runsFor(tenant, held.id)).map((r) => [r.state, r.reason])).toEqual([
      ['exited', 'guard_failed'],
    ]);
    expect(await tasksOf(tenant, held.id)).toEqual([]);
    expect((await runsFor(tenant, free.id)).map((r) => [r.state, r.reason])).toEqual([['completed', null]]);
    expect(await tasksOf(tenant, free.id)).toHaveLength(1);
  });

  it('an opt-out blocks the action (and no consent at all blocks it too); an opted-in Contact gets one task', async () => {
    const tenant = await fixture('optout');
    await publish(
      tenant,
      'offer',
      CONTACT_EVENT,
      makeTask(['contact_marketing_allowed'], { type_code: 'offer_call' }),
    );
    const out = await withPhone(tenant, 'Auto Opted Out Varnish', 'opt_out');
    const none = await withPhone(tenant, 'Auto No Consent Varnish');
    const yes = await withPhone(tenant, 'Auto Opted In Varnish', 'opt_in');
    for (const p of [out, none, yes]) await flag(tenant, p.id);
    await drain();
    for (const p of [out, none]) {
      expect((await runsFor(tenant, p.id)).map((r) => [r.state, r.reason])).toEqual([
        ['exited', 'guard_failed'],
      ]);
      expect(await tasksOf(tenant, p.id)).toEqual([]);
    }
    expect((await runsFor(tenant, yes.id)).map((r) => [r.state, r.reason])).toEqual([['completed', null]]);
    expect(await tasksOf(tenant, yes.id)).toMatchObject([{ type_code: 'offer_call', origin: 'automation' }]);
  });

  it('both guards fail closed for a merged, an erased and an unknown Contact', async () => {
    const tenant = await fixture('closed');
    await publish(tenant, 'held-check', CONTACT_EVENT, makeTask(['contact_not_held']));
    const dup = await withPhone(tenant, 'Auto Closed Dup', 'opt_in');
    const keep = await person(tenant, 'Auto Closed Keep');
    const m = await run(tenant, (c) =>
      proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }),
    );
    await run(tenant, (c) => confirmMerge(c as ContactCtx, m.id, { movers: [] }));
    const gone = await withPhone(tenant, 'Auto Closed Erased', 'opt_in');
    await run(tenant, (c) =>
      eraseContact(c as ContactCtx, gone.id, { keys, grants: ALL, hooks: [taskErasureHook] }),
    );
    const unknown = uuidv7();
    for (const id of [dup.id, gone.id, unknown]) await flag(tenant, id);
    await drain();
    for (const id of [dup.id, gone.id, unknown])
      expect(
        (await runsFor(tenant, id)).map((r) => [r.state, r.reason]),
        id,
      ).toEqual([['exited', 'guard_failed']]);

    // the marketing guard on its own, in a second tenant (one waiting run per workflow and record)
    const t2 = await fixture('closed-marketing');
    await publish(t2, 'offer-check', CONTACT_EVENT, makeTask(['contact_marketing_allowed']));
    const dup2 = await withPhone(t2, 'Auto Closed Dup 2', 'opt_in');
    const keep2 = await person(t2, 'Auto Closed Keep 2');
    const m2 = await run(t2, (c) =>
      proposeMerge(c as ContactCtx, { loserId: dup2.id, survivorId: keep2.id }),
    );
    await run(t2, (c) => confirmMerge(c as ContactCtx, m2.id, { movers: [] }));
    const unknown2 = uuidv7();
    for (const id of [dup2.id, unknown2]) await flag(t2, id);
    await drain();
    for (const id of [dup2.id, unknown2])
      expect(
        (await runsFor(t2, id)).map((r) => [r.state, r.reason]),
        id,
      ).toEqual([['exited', 'guard_failed']]);
    expect([...(await allTasks(tenant)), ...(await allTasks(t2))]).toEqual([]);
  });

  it('a step retried with the same execution key makes one task (the action log lost, the step runs again)', async () => {
    const tenant = await fixture('retry');
    await publish(tenant, 'follow-up', CONTACT_EVENT, makeTask(['contact_not_held']));
    const p = await person(tenant, 'Auto Retry Pellucid');
    await flag(tenant, p.id);
    await drain();
    const [r] = await runsFor(tenant, p.id);
    expect(r?.state).toBe('completed');
    expect(await tasksOf(tenant, p.id)).toHaveLength(1);
    // a crash after the task was written but before the engine recorded the step: the step runs again, same key
    for (let round = 0; round < 3; round++) {
      const su = await t.raw('postgres');
      await su.query('delete from platform.workflow_action_log where run_id = $1', [r?.id]);
      await su.query(
        `update platform.workflow_run set state = 'waiting', reason = null, step_index = 0 where id = $1`,
        [r?.id],
      );
      const reset = await su.query(
        `update platform.work_item set state = 'ready', finished_at = null where kind = $1 and ref_id = $2`,
        [WORKFLOW_TIMER_KIND, r?.id],
      );
      expect(reset.rowCount).toBe(1);
      await drain();
      expect((await runsFor(tenant, p.id)).map((x) => x.state)).toEqual(['completed']);
      const made = await tasksOf(tenant, p.id);
      expect(made, `round ${round}`).toHaveLength(1);
      expect(made[0]?.execution_key).toBe(`${r?.id}|make_task|-`);
    }
  });

  it('due_in_hours sets the due time from the platform clock', async () => {
    const tenant = await fixture('due');
    await publish(
      tenant,
      'due-later',
      CONTACT_EVENT,
      makeTask([], { type_code: 'follow_up', due_in_hours: '48' }),
    );
    const p = await person(tenant, 'Auto Due Owner');
    await flag(tenant, p.id);
    await drain();
    const [made] = await tasksOf(tenant, p.id);
    expect(made?.due_at?.getTime()).toBe(clock.now().getTime() + 48 * HOUR);
  });

  it('a step whose kind has no implementation still fails loudly (fallback executor); it is never skipped as done', async () => {
    const tenant = await fixture('no-impl');
    await publish(tenant, 'send', CONTACT_EVENT, {
      steps: [{ id: 'send', type: 'action', action: 'send_message', guards: ['contact_not_held'] }],
    });
    const p = await person(tenant, 'Auto No Impl');
    const before = fallbackCalls.length;
    await flag(tenant, p.id);
    await drain();
    expect(fallbackCalls.slice(before)).toContain('send_message');
    expect((await runsFor(tenant, p.id)).map((r) => r.state)).toEqual(['waiting']);
    expect(await q(tenant, sql`select 1 from platform.workflow_action_log`)).toEqual([]);
  });

  it('isolation: a rule in tenant A makes no task in B; B’s own rule works; A’s Contact is unknown to B’s run', async () => {
    const a = await fixture('iso-a');
    const b = await fixture('iso-b');
    await publish(a, 'follow-up', CONTACT_EVENT, makeTask(['contact_not_held']));
    await publish(b, 'follow-up', CONTACT_EVENT, makeTask(['contact_not_held']));
    const pa = await person(a, 'Auto Iso A');
    const pb = await person(b, 'Auto Iso B');
    await flag(a, pa.id);
    await drain();
    expect(await tasksOf(a, pa.id)).toHaveLength(1);
    expect(await allTasks(b)).toEqual([]);
    expect(await runsFor(b, pa.id)).toEqual([]);
    await flag(b, pb.id);
    // an event in B naming A's Contact: B's run cannot see it, so the guard fails closed and nothing is made anywhere
    await flag(b, pa.id);
    await drain();
    expect(await tasksOf(b, pb.id)).toMatchObject([{ origin: 'automation', contact_id: pb.id }]);
    expect((await runsFor(b, pa.id)).map((r) => [r.state, r.reason])).toEqual([['exited', 'guard_failed']]);
    expect(await tasksOf(a, pa.id)).toHaveLength(1);
    expect((await allTasks(b)).map((x) => x.contact_id)).toEqual([pb.id]);
  });
});

// ---- acceptance (2): A10 deadline tasks and the one admin alert ------------------------------------------------------------

describe('M1-12 acceptance: A10 deadline tasks and the one admin alert for a re-categorized template', () => {
  it('stricter: one deadline task per affected booking, due 24 h before (clamped to now), plus one tenant-wide admin alert', async () => {
    const tenant = await fixture('deadline');
    const far = await person(tenant, 'Deadline Far Quillon');
    const near = await person(tenant, 'Deadline Near Quillon');
    const farAt = new Date(clock.now().getTime() + 3 * DAY);
    const nearAt = new Date(clock.now().getTime() + 2 * HOUR);
    const bFar = await booking(tenant, far.id, farAt);
    const bNear = await booking(tenant, near.id, nearAt);
    const templateId = uuidv7();
    await run(
      tenant,
      (c) =>
        deadlineTasksForStricterTemplate(c, {
          templateId,
          becameStricter: true,
          metaCategory: 'tightened',
          bookings: [
            { bookingId: bFar, contactId: far.id, startsAt: farAt, locationId: loc(tenant) },
            { bookingId: bNear, contactId: near.id, startsAt: nearAt, locationId: loc(tenant) },
          ],
        }),
      'system',
    );
    const all = await allTasks(tenant);
    const deadlines = all.filter((x) => x.type_code === 'deadline');
    const alerts = all.filter((x) => x.type_code === 'admin_alert');
    expect(deadlines).toHaveLength(2);
    const byBooking = new Map(deadlines.map((d) => [d.booking_id, d]));
    expect(byBooking.get(bFar)).toMatchObject({
      contact_id: far.id,
      location_id: loc(tenant),
      state: 'open',
    });
    expect(byBooking.get(bFar)?.due_at?.getTime()).toBe(farAt.getTime() - DAY);
    expect(byBooking.get(bNear)).toMatchObject({ contact_id: near.id, location_id: loc(tenant) });
    expect(byBooking.get(bNear)?.due_at?.getTime()).toBe(clock.now().getTime());
    // both fall due before their visit
    expect(byBooking.get(bFar)?.due_at?.getTime()).toBeLessThan(farAt.getTime());
    expect(byBooking.get(bNear)?.due_at?.getTime()).toBeLessThan(nearAt.getTime());
    expect(byBooking.get(bFar)?.execution_key).toBe(`deadline:${templateId}:${bFar}`);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      assignee_membership_id: null,
      location_id: null,
      contact_id: null,
      state: 'open',
    });
    expect(alerts[0]?.execution_key).toMatch(new RegExp(`^template_recat:${templateId}:`));
    // titles are code-like summaries: never a person's name
    expect(JSON.stringify(all)).not.toMatch(/Quillon/);
    // running it again (a repeat of the same change) makes nothing new
    await run(
      tenant,
      (c) =>
        deadlineTasksForStricterTemplate(c, {
          templateId,
          becameStricter: true,
          metaCategory: 'tightened',
          bookings: [{ bookingId: bFar, contactId: far.id, startsAt: farAt, locationId: loc(tenant) }],
        }),
      'system',
    );
    expect(await allTasks(tenant)).toHaveLength(3);
  });

  it('refuses to alert with no discriminator (would silently merge every future re-categorization into one alert)', async () => {
    const tenant = await fixture('no-discriminator');
    const p = await person(tenant, 'Deadline No Discriminator');
    const at = new Date(clock.now().getTime() + 3 * DAY);
    const b = await booking(tenant, p.id, at);
    const err = await run(
      tenant,
      (c) =>
        deadlineTasksForStricterTemplate(c, {
          templateId: uuidv7(),
          becameStricter: true,
          bookings: [{ bookingId: b, contactId: p.id, startsAt: at, locationId: loc(tenant) }],
        }),
      'system',
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(await allTasks(tenant)).toEqual([]);
  });

  it('not stricter: creates nothing, no deadline task and no admin alert', async () => {
    const tenant = await fixture('not-stricter');
    const p = await person(tenant, 'Deadline Lenient Owner');
    const at = new Date(clock.now().getTime() + 3 * DAY);
    const b = await booking(tenant, p.id, at);
    await run(
      tenant,
      (c) =>
        deadlineTasksForStricterTemplate(c, {
          templateId: uuidv7(),
          becameStricter: false,
          bookings: [{ bookingId: b, contactId: p.id, startsAt: at, locationId: loc(tenant) }],
        }),
      'system',
    );
    expect(await allTasks(tenant)).toEqual([]);
  });

  it('exactly one admin alert and one deadline task per booking under 5 concurrent calls (5 rounds)', async () => {
    const tenant = await fixture('alert-race');
    for (let round = 0; round < 5; round++) {
      const templateId = uuidv7();
      const items: { bookingId: string; contactId: string; startsAt: Date; locationId: string }[] = [];
      for (let i = 0; i < 2; i++) {
        const p = await person(tenant, `Race Alert Owner ${round}-${i}`);
        const at = new Date(clock.now().getTime() + (2 + i) * DAY);
        items.push({
          bookingId: await booking(tenant, p.id, at),
          contactId: p.id,
          startsAt: at,
          locationId: loc(tenant),
        });
      }
      const outcomes = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          run(
            tenant,
            (c) =>
              deadlineTasksForStricterTemplate(c, {
                templateId,
                becameStricter: true,
                metaCategory: 'tightened',
                bookings: items,
              }),
            'system',
          ),
        ),
      );
      expect(
        outcomes.map((o) => o.status),
        `round ${round}`,
      ).toEqual(Array(5).fill('fulfilled'));
      const alerts = await q(
        tenant,
        sql`select id from task.task where type_code = 'admin_alert' and execution_key like ${`template_recat:${templateId}:%`}`,
      );
      expect(alerts, `round ${round}`).toHaveLength(1);
      for (const it of items)
        expect(
          await q(
            tenant,
            sql`select id from task.task where type_code = 'deadline' and booking_id = ${it.bookingId}`,
          ),
          `round ${round}`,
        ).toHaveLength(1);
    }
  });

  it('isolation: deadline tasks and the alert of tenant A are not visible in tenant B, and B’s own are', async () => {
    const a = await fixture('deadline-iso-a');
    const b = await fixture('deadline-iso-b');
    const pa = await person(a, 'Deadline Iso A');
    const pb = await person(b, 'Deadline Iso B');
    const at = new Date(clock.now().getTime() + 3 * DAY);
    const ba = await booking(a, pa.id, at);
    const bb = await booking(b, pb.id, at);
    const templateId = uuidv7();
    await run(a, (c) =>
      deadlineTasksForStricterTemplate(c, {
        templateId,
        becameStricter: true,
        metaCategory: 'tightened',
        bookings: [{ bookingId: ba, contactId: pa.id, startsAt: at, locationId: loc(a) }],
      }),
    );
    expect(await allTasks(b)).toEqual([]);
    // the same template id in B makes B's own alert (the execution key is unique per tenant)
    await run(b, (c) =>
      deadlineTasksForStricterTemplate(c, {
        templateId,
        becameStricter: true,
        metaCategory: 'tightened',
        bookings: [{ bookingId: bb, contactId: pb.id, startsAt: at, locationId: loc(b) }],
      }),
    );
    expect((await allTasks(b)).map((x) => x.type_code).sort()).toEqual(['admin_alert', 'deadline']);
    expect((await allTasks(a)).map((x) => x.type_code).sort()).toEqual(['admin_alert', 'deadline']);
    // A's booking cannot be named in B's call
    const refused = await run(b, (c) =>
      deadlineTasksForStricterTemplate(c, {
        templateId: uuidv7(),
        becameStricter: true,
        metaCategory: 'tightened',
        bookings: [{ bookingId: ba, contactId: pa.id, startsAt: at, locationId: loc(a) }],
      }),
    ).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(Error);
    expect((await allTasks(b)).filter((x) => x.booking_id === ba)).toEqual([]);
  });
});

// ---- coordinator follow-ups: the production construction order, and a second re-categorization ------------------------

describe('the production construction order (src/app/main.ts and worker.ts)', () => {
  it('buildRuntime first, then the module registrations: a published Contact rule and an Inquiry rule start and make their task', async () => {
    // exactly the order of src/app/main.ts: the real buildRuntime creates the engine, the modules register afterwards.
    // The triggers stand in for the ones modules will register at the composition root (none is registered yet).
    const rt = buildRuntime(clock);
    for (const eventType of ['prod.contact_flagged', 'prod.inquiry_flagged'])
      rt.automation.registerTrigger({
        name: eventType,
        module: 'tests',
        eventType,
        guards: ['record_state'],
        expiry: { dropAfterMs: 30 * DAY },
        idempotencyKey: 'run_step_anchor',
        entityType: eventType.includes('inquiry') ? 'inquiry' : 'contact',
        onLateEvent: 'start',
      });
    registerContactGuards(rt.automation);
    registerTaskAutomation(rt.automation, { clock, registry: rt.registry });
    rt.registry.register(contactErasureKind(t.db));

    const tenant = await fixture('production-order');
    const pub = (name: string, triggerEvent: string, guards: string[]) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        publishWorkflow(
          tx,
          {
            clock,
            access: createAccess({
              tx,
              catalogue,
              actor: { kind: 'membership', id: tenant.adminMembershipId as string },
              clock,
            }),
            automation: rt.automation,
            actor: { kind: 'membership', id: tenant.adminMembershipId as string },
            correlationId: uuidv7(),
          },
          { name, triggerEvent, definition: makeTask(guards) },
        ),
      );
    await pub('prod-contact', 'prod.contact_flagged', ['contact_not_held']);
    await pub('prod-inquiry', 'prod.inquiry_flagged', []);
    const p = await person(tenant, 'Prod Order Owner');
    const p2 = await person(tenant, 'Prod Order Inquiry Owner');
    const inq = await run(tenant, (c) =>
      createInquiry(c as InquiryCtx, { contactId: p2.id, locationId: loc(tenant) }),
    );
    const emit = (type: string, entityType: string, entityId: string) =>
      t.db.withTenant(tenant.tenantId, (tx) =>
        rt.bus.emit(tx, {
          type,
          origin: 'user',
          entityType,
          entityId,
          entityVersion: 1,
          correlationId: uuidv7(),
        }),
      );
    await emit('prod.contact_flagged', 'contact', p.id);
    await emit('prod.inquiry_flagged', 'inquiry', inq.id);
    for (let i = 0; i < 200; i++) {
      const got = await new WorkerPool(t.db, rt.registry, clock, {
        pool: 'b',
        workerId: 'prod-order',
        concurrency: 4,
      }).runOnce();
      if (got.length === 0) break;
    }
    expect((await runsFor(tenant, p.id)).map((r) => [r.state, r.reason])).toEqual([['completed', null]]);
    expect(await tasksOf(tenant, p.id)).toMatchObject([{ origin: 'automation', contact_id: p.id }]);
    expect((await runsFor(tenant, inq.id)).map((r) => r.state)).toEqual(['completed']);
    expect(await tasksOf(tenant, p2.id)).toMatchObject([{ origin: 'automation', inquiry_id: inq.id }]);
  });
});

describe('a second re-categorization of the same template', () => {
  it('gets its own single alert; repeating the same change makes no duplicate', async () => {
    const tenant = await fixture('recat-twice');
    const p = await person(tenant, 'Recat Twice Owner');
    const at = new Date(clock.now().getTime() + 3 * DAY);
    const b = await booking(tenant, p.id, at);
    const templateId = uuidv7();
    const change = (metaCategory: string) =>
      run(
        tenant,
        (c) =>
          deadlineTasksForStricterTemplate(c, {
            templateId,
            becameStricter: true,
            metaCategory,
            bookings: [{ bookingId: b, contactId: p.id, startsAt: at, locationId: loc(tenant) }],
          }),
        'system',
      );
    const alerts = () =>
      q<{ execution_key: string }>(
        tenant,
        sql`select execution_key from task.task where type_code = 'admin_alert' order by execution_key`,
      );
    await change('utility');
    await change('utility'); // the same change again
    expect(await alerts()).toEqual([{ execution_key: `template_recat:${templateId}:utility` }]);
    await change('marketing'); // a second, different re-categorization
    await Promise.all(Array.from({ length: 5 }, () => change('marketing')));
    expect((await alerts()).map((a) => a.execution_key)).toEqual([
      `template_recat:${templateId}:marketing`,
      `template_recat:${templateId}:utility`,
    ]);
    // the deadline task names the visit once, whatever the number of changes
    expect(
      await q(tenant, sql`select id from task.task where type_code = 'deadline' and booking_id = ${b}`),
    ).toHaveLength(1);
  });
});
