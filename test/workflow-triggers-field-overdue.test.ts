// M6-04f (the last trigger events of the M6-04 catalogue): `contact.field_changed` and `inquiry.field_changed`,
// published by the owning module's update command when a custom value really changed, and `task.overdue`, raised by the
// Task module's sweep work kind once per Task per due time. Each carries ids and a version only, never a field value, a
// name or a title (PADR-053). Per trigger: it starts one run in the production wiring; tenant A's event never starts
// tenant B's workflow; an import or a restore emits nothing; the sweep is idempotent and a completed Task is never
// overdue; a patient-facing send cannot ride on these triggers and the trigger guards still stop a run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import {
  type ContactCtx,
  createContact,
  placeContactHold,
  updateContact,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  updateInquiry,
} from '../src/modules/inquiry/index.ts';
import {
  completeTask,
  createTask,
  ensureTaskOverdueSweep,
  raiseOverdueTasks,
  reopenTask,
  TASK_OVERDUE_EVERY_MS,
  TASK_OVERDUE_SWEEP_KIND,
  type TaskCtx,
  updateTask,
} from '../src/modules/task/index.ts';
import type { WorkflowDefinition } from '../src/platform/automation/engine.ts';
import { createDraft, publishDraft } from '../src/platform/automation/lifecycle.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type Config, loadConfig } from '../src/platform/config/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import type { FeedOrigin as Origin } from '../src/platform/db/schema.ts';
import {
  catalogueFor,
  catalogueId,
  changedCustomFields,
  createFieldDefinition,
  type FieldDefinition,
} from '../src/platform/fields/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { createAccess, Grants } from '../src/platform/policy/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };

const HOUR = 3_600_000;
const clock = new TestClock('2026-12-07T09:00:00Z');
const config = (): Config =>
  loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv);
const catalogue = buildPermissionCatalogue();
const NON_EVENT = ['restore', 'migration', 'import', 'parameter_change'] as const;
const NAME = 'Ottoline Brackenridge-Vasquez';
const TITLE = 'Ring Ottoline about the bridge';
const FIELD_GRANTS = new Grants([{ permission: 'locations.view', scope: { type: 'tenant' } }]);

let t: TestDb;
let api: Runtime;
let worker: Runtime;
let A: Tenant;
let B: Tenant;
let adminA: Actor;
let adminB: Actor;
const score = new Map<string, FieldDefinition>(); // `${tenant}:${entity}` -> the number field
let seq = 0;

const inTenant = <R>(
  tenant: Tenant,
  actor: Actor,
  fn: (tx: TenantTx, a: ReturnType<typeof createAccess>) => Promise<R>,
) => t.db.withTenant(tenant.tenantId, (tx) => fn(tx, createAccess({ tx, catalogue, actor, clock })));

type Step = WorkflowDefinition['steps'][number];
/** notify_staff serves a Contact and an Inquiry; assign serves a Task. */
const stepFor = (event: string): Step =>
  event.startsWith('task.')
    ? ({ id: 's1', type: 'action', action: 'assign', params: { role_id: uuidv7() } } as Step)
    : ({ id: 's1', type: 'action', action: 'notify_staff', params: { notice: 'changed_alert' } } as Step);

async function publish(
  tenant: Tenant,
  actor: Actor,
  triggerEvent: string,
  steps: Step[] = [stepFor(triggerEvent)],
): Promise<string> {
  const { id } = await inTenant(tenant, actor, (tx, access) =>
    createDraft(tx, { access, automation: api.automation }, clock, {
      name: `wf ${triggerEvent} ${++seq} ${uuidv7().slice(-6)}`,
      triggerEvent,
      definition: { steps },
    }),
  );
  await inTenant(tenant, actor, (tx, access) =>
    publishDraft(tx, { clock, access, automation: api.automation, actor, correlationId: uuidv7() }, id),
  );
  return id;
}

/** One context for all three modules: Contact and Task read `events`, Inquiry reads `bus`. */
const ctx = (tx: TenantTx, actor: Actor, origin: Origin = 'user') =>
  ({
    tx,
    clock,
    registry: api.registry,
    actor: { actorType: 'membership', actorId: actor.id, correlationId: uuidv7() },
    origin: origin as never,
    events: { bus: api.bus },
    bus: api.bus,
  }) as ContactCtx & InquiryCtx & TaskCtx;

const newContact = (tenant: Tenant, actor: Actor) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    createContact(ctx(tx, actor), { name: NAME, locationId: tenant.locationIds[0] as string }),
  );

/** Writes `value` into the record's score field with this origin; returns the record id. */
async function setScore(
  tenant: Tenant,
  actor: Actor,
  entity: 'contact' | 'inquiry',
  id: string,
  value: number,
  origin: Origin = 'user',
): Promise<void> {
  const def = score.get(`${tenant.tenantId}:${entity}`) as FieldDefinition;
  await t.db.withTenant(tenant.tenantId, async (tx) => {
    const custom = {
      changes: { [def.id]: value },
      grants: FIELD_GRANTS,
      catalogue: await catalogueFor(tx, catalogue, entity),
    };
    if (entity === 'contact') await updateContact(ctx(tx, actor, origin), id, { custom });
    else await updateInquiry(ctx(tx, actor, origin), id, { custom });
  });
}

/** A fresh record of the type, with its score set once by `origin`. */
async function changed(tenant: Tenant, actor: Actor, entity: 'contact' | 'inquiry', origin: Origin = 'user') {
  const contact = await newContact(tenant, actor);
  const id =
    entity === 'contact'
      ? contact.id
      : (
          await t.db.withTenant(tenant.tenantId, (tx) =>
            createInquiry(ctx(tx, actor), {
              contactId: contact.id,
              locationId: tenant.locationIds[0] as string,
            }),
          )
        ).id;
  await setScore(tenant, actor, entity, id, 7, origin);
  return id;
}

const eventsOf = (tenant: Tenant, entityId: string, type?: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('platform.business_event')
      .selectAll()
      .where('entity_id', '=', entityId)
      .$if(type !== undefined, (q) => q.where('type', '=', type as string))
      .execute(),
  );

const runsOf = (tenant: Tenant, workflowId: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('platform.workflow_run')
      .select(['id', 'entity_id', 'entity_type', 'trigger_event_id', 'state', 'reason'])
      .where('workflow_id', '=', workflowId)
      .execute(),
  );

const pool = (p: 'a' | 'b') =>
  new WorkerPool(t.db, worker.registry, clock, { pool: p, workerId: `wf-fo-${p}`, concurrency: 4 });
const drain = async () => {
  for (let i = 0; i < 6; i++) for (const p of ['a', 'b'] as const) await pool(p).runOnce();
};

async function consume(tenant: Tenant, eventId: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const done = await t.db.withTenant(tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.processed_event')
        .select('event_id')
        .where('event_id', '=', eventId)
        .where('consumer', '=', 'workflow')
        .executeTakeFirst(),
    );
    if (done) return;
    await pool('b').runOnce();
  }
  throw new Error('the worker did not take the event');
}

beforeAll(async () => {
  t = await createTestDb();
  api = composeRuntime(t.db, clock);
  worker = composeWorkerRuntime({ config: config(), db: t.db, clock, logger: createLogger({ clock }) });
  A = await makeTenant(t.db, 'FO Triggers A', 'AE');
  B = await makeTenant(t.db, 'FO Triggers B', 'IN');
  const keys = testKeys();
  const mk = async (tenant: Tenant, label: string): Promise<Actor> => {
    const m = await addStaffMember(t.db, keys, {
      tenantId: tenant.tenantId,
      email: `${label}@example.invalid`,
    });
    const a: Actor = { kind: 'membership', id: m.membershipId };
    await grantPermissions(t.db, tenant.tenantId, a, [
      'workflows.manage',
      'workflows.publish',
      'tasks.manage',
      'inquiries.manage',
      'locations.view',
    ]);
    return a;
  };
  adminA = await mk(A, 'fo-a');
  adminB = await mk(B, 'fo-b');
  for (const [tenant, actor] of [
    [A, adminA],
    [B, adminB],
  ] as const) {
    await t.db.withTenant(tenant.tenantId, (tx) => ensureInquirySetup(ctx(tx, actor)));
    for (const entity of ['contact', 'inquiry'] as const) {
      const def = await t.db.withTenant(tenant.tenantId, (tx) =>
        createFieldDefinition(
          tx,
          clock,
          catalogue,
          { actorType: 'system', actorId: null, correlationId: uuidv7() },
          {
            entityType: entity,
            key: 'lead_score',
            label: 'Lead score',
            type: 'number',
            permission: 'locations.view',
            filterable: true,
          },
        ),
      );
      score.set(`${tenant.tenantId}:${entity}`, def);
    }
  }
}, 120_000);
afterAll(async () => t?.dispose());

describe('M6-04f triggers in the production wiring', () => {
  it('both composition roots register the three triggers and the overdue sweep kind', () => {
    for (const r of [api, worker]) {
      for (const [name, event, entity] of [
        ['contact_field_changed', 'contact.field_changed', 'contact'],
        ['inquiry_field_changed', 'inquiry.field_changed', 'inquiry'],
        ['task_overdue', 'task.overdue', 'task'],
      ])
        expect(r.automation.triggers().find((x) => x.name === name)).toMatchObject({
          eventType: event,
          entityType: entity,
          // overdue STARTS on a late event (it is never raised again) and its guard re-reads the Task instead
          onLateEvent: entity === 'task' ? 'start' : 'skip',
          guards: entity === 'task' ? ['contact_not_held', 'task_still_overdue'] : ['contact_not_merging'],
        });
      expect(r.registry.get(TASK_OVERDUE_SWEEP_KIND)).toMatchObject({ pool: 'b', orderingKey: 'none' });
    }
  });
});

describe('field changed', () => {
  for (const entity of ['contact', 'inquiry'] as const) {
    const event = `${entity}.field_changed`;

    it(`${event}: a real change publishes ONE event (ids and version only) and starts one run`, async () => {
      const wf = await publish(A, adminA, event);
      const id = await changed(A, adminA, entity);
      const events = await eventsOf(A, id, event);
      expect(events).toHaveLength(1);
      const ev = events[0] as NonNullable<(typeof events)[number]>;
      expect(ev).toMatchObject({ entity_type: entity, origin: 'user' });
      // no value and no name in the row: the score (7) is not even named
      const raw = JSON.stringify(ev);
      for (const pii of ['Ottoline', 'Brackenridge', 'lead_score']) expect(raw).not.toContain(pii);
      await consume(A, ev.id);
      await consume(A, ev.id); // a second delivery starts nothing more
      const runs = (await runsOf(A, wf)).filter((r) => r.entity_id === id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ entity_type: entity, trigger_event_id: ev.id });
      // writing the same value again is no change: no second event
      await setScore(A, adminA, entity, id, 7);
      expect(await eventsOf(A, id, event)).toHaveLength(1);
    });

    it(`${event}: tenant A's change starts no run in tenant B; B's own change starts B's`, async () => {
      const wfB = await publish(B, adminB, event);
      const idA = await changed(A, adminA, entity);
      const evA = (await eventsOf(A, idA, event))[0];
      await consume(A, evA?.id as string);
      expect(await runsOf(B, wfB)).toEqual([]);
      expect(await eventsOf(B, idA)).toEqual([]);
      const idB = await changed(B, adminB, entity);
      const evB = (await eventsOf(B, idB, event))[0];
      await consume(B, evB?.id as string);
      expect((await runsOf(B, wfB)).map((r) => r.entity_id)).toEqual([idB]);
    });

    it(`${event}: an import, a restore and the other non-event origins publish nothing and start nothing`, async () => {
      const wf = await publish(A, adminA, event);
      for (const origin of NON_EVENT) {
        const id = await changed(A, adminA, entity, origin);
        expect(await eventsOf(A, id, event), origin).toEqual([]);
      }
      await drain();
      expect(await runsOf(A, wf)).toEqual([]);
    });

    it(`${event}: a workflow narrows to one field with a field condition (the event says no field)`, async () => {
      const def = score.get(`${A.tenantId}:${entity}`) as FieldDefinition;
      const wf = await publish(A, adminA, event, [
        { id: 'c1', type: 'condition', kind: 'field', field: catalogueId(def), op: 'gte', value: 5 } as Step,
        stepFor(event),
      ]);
      const high = await changed(A, adminA, entity); // 7
      const low = await changed(A, adminA, entity);
      await setScore(A, adminA, entity, low, 2);
      for (const id of [high, low]) for (const ev of await eventsOf(A, id, event)) await consume(A, ev.id);
      await drain();
      const runs = await runsOf(A, wf);
      const highRuns = runs.filter((r) => r.entity_id === high);
      expect(highRuns).toHaveLength(1);
      expect(highRuns[0]?.reason).not.toBe('condition_false');
      // the low record's first event (7) is late behind its second (2), so it starts nothing; the second stops at the
      // condition
      expect(runs.filter((r) => r.entity_id === low)).toMatchObject([
        { state: 'exited', reason: 'condition_false' },
      ]);
    });
  }

  it('a write by an automation carries its chain depth on inquiry.field_changed', async () => {
    const id = await changed(A, adminA, 'inquiry');
    const def = score.get(`${A.tenantId}:inquiry`) as FieldDefinition;
    await t.db.withTenant(A.tenantId, async (tx) =>
      updateInquiry({ ...ctx(tx, adminA, 'automation'), chainDepth: 2 }, id, {
        custom: {
          changes: { [def.id]: 9 },
          grants: FIELD_GRANTS,
          catalogue: await catalogueFor(tx, catalogue, 'inquiry'),
        },
      }),
    );
    const evs = await eventsOf(A, id, 'inquiry.field_changed');
    expect(evs.map((e) => [e.origin, e.chain_depth])).toEqual([
      ['user', 0],
      ['automation', 2],
    ]);
  });

  it('a value whose object keys come back in another order is no change; another value is', () => {
    expect(changedCustomFields({ f: { a: 1, b: [1, 2] } }, { f: { b: [1, 2], a: 1 } })).toEqual([]);
    expect(changedCustomFields({ f: { a: 1 } }, { f: { a: 2 } })).toEqual(['f']);
    expect(changedCustomFields({ f: [1, 2] }, { f: [2, 1] })).toEqual(['f']);
    expect(changedCustomFields({ f: 1 }, {})).toEqual(['f']);
  });

  it('an update that changes no custom field publishes contact.updated but no field_changed', async () => {
    const c = await newContact(A, adminA);
    await t.db.withTenant(A.tenantId, (tx) => updateContact(ctx(tx, adminA), c.id, { name: `${NAME} Jr` }));
    expect((await eventsOf(A, c.id)).map((e) => e.type).sort()).toEqual([
      'contact.created',
      'contact.updated',
    ]);
  });
});

describe('a patient-facing send cannot ride on these triggers; the trigger guards still stop a run', () => {
  for (const event of ['contact.field_changed', 'inquiry.field_changed', 'task.overdue'])
    it(`${event}: a send_message step is refused at publish (it serves a visit only, where its guards run)`, async () => {
      await expect(
        publish(A, adminA, event, [
          {
            id: 's1',
            type: 'action',
            action: 'send_message',
            params: { template: 'reminder_24h', language: 'en', category: 'transactional' },
            guards: ['consent', 'template_usable'],
          } as Step,
        ]),
      ).rejects.toThrow();
    });
});

// ---- the overdue sweep. Kept LAST: these tests move the shared clock forward. ----------------------------------------

describe('task.overdue', () => {
  const newTask = (
    tenant: Tenant,
    actor: Actor,
    dueInMs: number,
    origin: Origin = 'user',
    contactId?: string,
  ) =>
    t.db.withTenant(tenant.tenantId, (tx) =>
      createTask(ctx(tx, actor, origin), {
        typeCode: 'follow_up',
        title: TITLE,
        dueAt: new Date(clock.now().getTime() + dueInMs),
        ...(contactId ? { contactId } : {}),
      }),
    );
  const overdueOf = (tenant: Tenant, id: string) => eventsOf(tenant, id, 'task.overdue');
  const sweepItems = (tenant: Tenant, state: string) =>
    t.db.withTenant(tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(['id', 'not_before'])
        .where('kind', '=', TASK_OVERDUE_SWEEP_KIND)
        .where('state', '=', state as never)
        .execute(),
    );
  /** Runs pool b until the tenant's sweep item that is due now has run (other kinds may be claimed first). */
  const runSweepItem = async (tenant: Tenant) => {
    const due = async () =>
      (await sweepItems(tenant, 'ready')).filter(
        (x) => new Date(x.not_before).getTime() <= clock.now().getTime(),
      );
    for (let i = 0; i < 30; i++) {
      if ((await due()).length === 0) return;
      await pool('b').runOnce();
    }
    throw new Error('the sweep did not run');
  };
  const sweep = (tenant: Tenant) =>
    t.db.withTenant(tenant.tenantId, (tx) => raiseOverdueTasks(tx, { clock, bus: api.bus }, 500));

  it('the sweep kind raises ONE event per Task per due time, however often it runs, and re-arms itself', async () => {
    const wf = await publish(A, adminA, 'task.overdue');
    const task = await newTask(A, adminA, HOUR);
    const early = await newTask(A, adminA, 3 * HOUR); // not due yet at the first sweep
    clock.advance(2 * HOUR);
    await t.db.withTenant(A.tenantId, (tx) => ensureTaskOverdueSweep(tx, worker.registry, clock, uuidv7()));
    // a second arm while one waits adds nothing
    expect(
      await t.db.withTenant(A.tenantId, (tx) => ensureTaskOverdueSweep(tx, worker.registry, clock, uuidv7())),
    ).toBe(false);
    await runSweepItem(A);
    const evs = await overdueOf(A, task.id);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ origin: 'system', entity_type: 'task', chain_depth: 0 });
    expect(JSON.stringify(evs)).not.toContain('Ottoline');
    expect(await overdueOf(A, early.id)).toEqual([]);
    // the sweep armed its successor, in the same transaction, one interval ahead
    const next = await sweepItems(A, 'ready');
    expect(next).toHaveLength(1);
    expect(new Date(next[0]?.not_before as Date).getTime()).toBe(
      clock.now().getTime() + TASK_OVERDUE_EVERY_MS,
    );
    // the next sweep, and a direct second pass, raise nothing more for the same due time
    clock.advance(TASK_OVERDUE_EVERY_MS);
    await runSweepItem(A);
    await sweep(A);
    expect(await overdueOf(A, task.id)).toHaveLength(1);
    // the run starts once
    await consume(A, evs[0]?.id as string);
    expect((await runsOf(A, wf)).filter((r) => r.entity_id === task.id)).toHaveLength(1);
    // the later Task is raised when its own due time passes
    clock.advance(HOUR);
    await sweep(A);
    expect(await overdueOf(A, early.id)).toHaveLength(1);
  });

  it('a due time moved later is a new due time: raised again once it passes', async () => {
    const task = await newTask(A, adminA, HOUR);
    clock.advance(2 * HOUR);
    await sweep(A);
    expect(await overdueOf(A, task.id)).toHaveLength(1);
    await t.db.withTenant(A.tenantId, (tx) =>
      updateTask(ctx(tx, adminA), task.id, { dueAt: new Date(clock.now().getTime() + HOUR) }),
    );
    await sweep(A);
    expect(await overdueOf(A, task.id)).toHaveLength(1);
    clock.advance(2 * HOUR);
    await sweep(A);
    await sweep(A);
    expect(await overdueOf(A, task.id)).toHaveLength(2);
  });

  const runsOfTask = async (wf: string, taskId: string) =>
    (await runsOf(A, wf))
      .filter((r) => r.entity_id === taskId)
      .map((r) => ({ state: r.state, reason: r.reason }));
  const assigneeOf = (taskId: string) =>
    t.db.withTenant(
      A.tenantId,
      async ({ db }) =>
        (
          await db
            .selectFrom('task.task')
            .select('assignee_membership_id')
            .where('id', '=', taskId)
            .executeTakeFirstOrThrow()
        ).assignee_membership_id,
    );

  it('a completed Task is never overdue; one completed or given a later due time after the raise is stopped by the guard', async () => {
    const wf = await publish(A, adminA, 'task.overdue');
    const done = await newTask(A, adminA, HOUR);
    const late = await newTask(A, adminA, HOUR);
    const moved = await newTask(A, adminA, HOUR);
    await t.db.withTenant(A.tenantId, (tx) => completeTask(ctx(tx, adminA), done.id));
    clock.advance(2 * HOUR);
    await sweep(A);
    expect(await overdueOf(A, done.id)).toEqual([]);
    await t.db.withTenant(A.tenantId, (tx) => completeTask(ctx(tx, adminA), late.id));
    await t.db.withTenant(A.tenantId, (tx) =>
      updateTask(ctx(tx, adminA), moved.id, { dueAt: new Date(clock.now().getTime() + 3 * HOUR) }),
    );
    for (const id of [late.id, moved.id]) await consume(A, (await overdueOf(A, id))[0]?.id as string);
    await drain();
    // the run re-read the Task before its step: nothing was assigned, and the stop is on the run's history
    for (const id of [late.id, moved.id]) {
      expect(await runsOfTask(wf, id), id).toEqual([{ state: 'exited', reason: 'task_not_overdue' }]);
      expect(await assigneeOf(id)).toBeNull();
    }
  });

  it('a newer, unrelated event for the Task after the raise (a completion and a reopen) and an edit still escalate', async () => {
    const wf = await publish(A, adminA, 'task.overdue');
    const task = await newTask(A, adminA, HOUR);
    clock.advance(2 * HOUR);
    await sweep(A);
    const ev = (await overdueOf(A, task.id))[0];
    // after the raise: task.completed (a NEWER event, version 2), reopened, and an edit of the title
    await t.db.withTenant(A.tenantId, (tx) => completeTask(ctx(tx, adminA), task.id));
    await t.db.withTenant(A.tenantId, (tx) => reopenTask(ctx(tx, adminA), task.id));
    await t.db.withTenant(A.tenantId, (tx) => updateTask(ctx(tx, adminA), task.id, { title: 'Ring back' }));
    expect((await eventsOf(A, task.id, 'task.completed')).length).toBe(1);
    await consume(A, ev?.id as string);
    await drain();
    // the escalation was NOT skipped as late: one run, and it went past the guard to its step (the assign step stops
    // on a Task with no Location, which is the step's own answer, not the guard's)
    const runs = await runsOfTask(wf, task.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.reason).not.toBe('task_not_overdue');
    expect(runs[0]?.reason).not.toBe('guard_failed');
    expect(runs[0]?.state).not.toBe('waiting');
  });

  it("tenant A's sweep never raises tenant B's Task, and A's event never starts B's workflow (both swept as work items)", async () => {
    const wfB = await publish(B, adminB, 'task.overdue');
    const taskA = await newTask(A, adminA, HOUR);
    const taskB = await newTask(B, adminB, HOUR);
    clock.advance(2 * HOUR);
    // the work items each tenant's sweep runs as, armed and run for BOTH tenants
    for (const tenant of [A, B]) {
      // arms one where none waits (B); A's own chain from an earlier test is already waiting and is kept
      await t.db.withTenant(tenant.tenantId, (tx) =>
        ensureTaskOverdueSweep(tx, worker.registry, clock, uuidv7()),
      );
      clock.advance(TASK_OVERDUE_EVERY_MS); // anything armed by an earlier sweep is due too
    }
    for (const tenant of [A, B]) await runSweepItem(tenant);
    const evA = await overdueOf(A, taskA.id);
    const evB = await overdueOf(B, taskB.id);
    expect(evA).toHaveLength(1);
    expect(evB).toHaveLength(1);
    // each tenant sees its own event only: B has no event about A's Task and A none about B's
    expect(await overdueOf(B, taskA.id)).toEqual([]);
    expect(await overdueOf(A, taskB.id)).toEqual([]);
    // the pool runs both tenants' work: after both events are consumed, B's workflow ran for B's Task alone
    await consume(A, evA[0]?.id as string);
    await consume(B, evB[0]?.id as string);
    expect((await runsOf(B, wfB)).map((r) => r.entity_id)).toEqual([taskB.id]);
  });

  it('an imported or restored Task that was already overdue when written raises nothing; one due later does', async () => {
    const back = [];
    for (const origin of NON_EVENT) back.push(await newTask(A, adminA, -HOUR, origin));
    const future = await newTask(A, adminA, HOUR, 'import');
    clock.advance(2 * HOUR);
    await sweep(A);
    for (const task of back) expect(await overdueOf(A, task.id), task.origin).toEqual([]);
    expect(await overdueOf(A, future.id)).toHaveLength(1);
  });

  it("task_overdue (guard contact_not_held): a held Contact's Task run exits guard_failed; the step never acts", async () => {
    const wf = await publish(A, adminA, 'task.overdue');
    const held = await newContact(A, adminA);
    await t.db.withTenant(A.tenantId, (tx) =>
      placeContactHold(ctx(tx, adminA), held.id, { reason: 'dispute', reviewOn: '2027-06-01' }),
    );
    const task = await newTask(A, adminA, HOUR, 'user', held.id);
    clock.advance(2 * HOUR);
    await sweep(A);
    const ev = (await overdueOf(A, task.id))[0];
    await consume(A, ev?.id as string);
    await drain();
    expect((await runsOf(A, wf)).filter((r) => r.entity_id === task.id)).toMatchObject([
      { state: 'exited', reason: 'guard_failed' },
    ]);
  });
});
