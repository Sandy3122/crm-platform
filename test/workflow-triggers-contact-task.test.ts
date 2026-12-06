// M6-04 (the trigger events no module emitted): `contact.updated`, `task.created` and `task.completed`, published by the
// owning module's command in the business transaction (PADR-005, 049) and registered as catalogue triggers in BOTH
// production composition roots (PADR-051 `05d` 81-83). Each event carries ids and a version only, never a name, a
// title or a field value (PADR-053). Per trigger: it starts a run in the production wiring; an event of tenant A starts
// no run in tenant B; an import (a Unite first load writes with that origin) and the other non-event origins publish
// nothing; an automation-made Task publishes nothing (the `create_task` and `notify_staff` declarations say
// `emits: []`, A4 (e), so no chain can start from them).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeApi, composeRuntime } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { createContact, placeContactHold, updateContact } from '../src/modules/contact/index.ts';
import { completeTask, createTask, createTaskAction, type TaskCtx } from '../src/modules/task/index.ts';
import { createDraft, publishDraft } from '../src/platform/automation/lifecycle.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type Config, loadConfig } from '../src/platform/config/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import type { FeedOrigin as Origin } from '../src/platform/db/schema.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { createAccess } from '../src/platform/policy/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions, makeSession, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };

const clock = new TestClock('2026-12-06T09:00:00Z');
const config = (): Config =>
  loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv);
const catalogue = buildPermissionCatalogue();

const NEW = [
  { name: 'contact_updated', event: 'contact.updated', entity: 'contact', late: 'skip' },
  { name: 'task_created', event: 'task.created', entity: 'task', late: 'start' },
  { name: 'task_completed', event: 'task.completed', entity: 'task', late: 'skip' },
] as const;
const NON_EVENT = ['restore', 'migration', 'import', 'parameter_change'] as const;
const NAME = 'Quillon Featherstonehaugh';
const TITLE = 'Call Quillon about the crown';

let t: TestDb;
let api: Runtime;
let worker: Runtime;
let A: Tenant;
let B: Tenant;
let adminA: Actor;
let adminB: Actor;
let seq = 0;

const inTenant = <R>(
  tenant: Tenant,
  actor: Actor,
  fn: (tx: TenantTx, a: ReturnType<typeof createAccess>) => Promise<R>,
) => t.db.withTenant(tenant.tenantId, (tx) => fn(tx, createAccess({ tx, catalogue, actor, clock })));

/** The one step a workflow on this trigger may take: notify_staff serves a Contact, assign serves a Task. */
const stepFor = (event: string) =>
  event.startsWith('task.')
    ? {
        id: 's1',
        type: 'action' as const,
        action: 'assign' as const,
        params: { role_id: uuidv7() } as Record<string, string>,
      }
    : {
        id: 's1',
        type: 'action' as const,
        action: 'notify_staff' as const,
        params: { notice: 'changed_alert' } as Record<string, string>,
      };

async function publish(
  tenant: Tenant,
  actor: Actor,
  triggerEvent: string,
  step: ReturnType<typeof stepFor> = stepFor(triggerEvent),
): Promise<string> {
  const { id } = await inTenant(tenant, actor, (tx, access) =>
    createDraft(tx, { access, automation: api.automation }, clock, {
      name: `wf ${triggerEvent} ${++seq} ${uuidv7().slice(-6)}`,
      triggerEvent,
      definition: { steps: [step] },
    }),
  );
  await inTenant(tenant, actor, (tx, access) =>
    publishDraft(tx, { clock, access, automation: api.automation, actor, correlationId: uuidv7() }, id),
  );
  return id;
}

const ctx = (tx: TenantTx, actor: Actor, origin: Origin, bus = true): TaskCtx => ({
  tx,
  clock,
  registry: api.registry,
  actor: { actorType: 'membership', actorId: actor.id, correlationId: uuidv7() },
  // the command's type admits only event origins; a caller like an importer reaches it with the others at run time
  origin: origin as never,
  ...(bus ? { events: { bus: api.bus } } : {}),
});

const newContact = (tenant: Tenant, actor: Actor) =>
  t.db.withTenant(tenant.tenantId, (tx) => createContact(ctx(tx, actor, 'user', false), { name: NAME }));

/** Does the command for `event` on a fresh record, with this origin; returns the record id. */
async function act(tenant: Tenant, actor: Actor, event: string, origin: Origin, bus = true): Promise<string> {
  const contact = await newContact(tenant, actor);
  if (event === 'contact.updated') {
    await t.db.withTenant(tenant.tenantId, (tx) =>
      updateContact(ctx(tx, actor, origin, bus), contact.id, { name: `${NAME} Jr` }),
    );
    return contact.id;
  }
  const task = await t.db.withTenant(tenant.tenantId, (tx) =>
    createTask(ctx(tx, actor, event === 'task.created' ? origin : 'user', event === 'task.created' && bus), {
      typeCode: 'follow_up',
      title: TITLE,
      contactId: contact.id,
    }),
  );
  if (event === 'task.completed')
    await t.db.withTenant(tenant.tenantId, (tx) =>
      completeTask(ctx(tx, actor, origin, bus), task.id, { note: `${NAME} said yes` }),
    );
  return task.id;
}

const eventsOf = (tenant: Tenant, entityId: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db.selectFrom('platform.business_event').selectAll().where('entity_id', '=', entityId).execute(),
  );

const runsOf = (tenant: Tenant, workflowId: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('platform.workflow_run')
      .select(['id', 'entity_id', 'entity_type', 'trigger_event_id'])
      .where('workflow_id', '=', workflowId)
      .execute(),
  );

const workerPool = () =>
  new WorkerPool(t.db, worker.registry, clock, { pool: 'b', workerId: 'wf-ct', concurrency: 4 });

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
    await workerPool().runOnce();
  }
  throw new Error('the worker did not take the event');
}

beforeAll(async () => {
  t = await createTestDb();
  api = composeRuntime(t.db, clock);
  worker = composeWorkerRuntime({ config: config(), db: t.db, clock, logger: createLogger({ clock }) });
  A = await makeTenant(t.db, 'CT Triggers A', 'AE');
  B = await makeTenant(t.db, 'CT Triggers B', 'IN');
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
    ]);
    return a;
  };
  adminA = await mk(A, 'ct-a');
  adminB = await mk(B, 'ct-b');
}, 120_000);
afterAll(async () => t?.dispose());

describe('M6-04 Contact and Task triggers in the production wiring', () => {
  it('both composition roots register the three triggers with their event, record type and late policy', () => {
    for (const r of [api, worker]) {
      for (const f of NEW) {
        expect(r.automation.triggers().find((x) => x.name === f.name)).toMatchObject({
          eventType: f.event,
          entityType: f.entity,
          onLateEvent: f.late,
        });
      }
    }
  });

  for (const f of NEW) {
    it(`${f.event}: the module's command publishes it (ids and version only) and a published workflow runs`, async () => {
      const wf = await publish(A, adminA, f.event);
      const id = await act(A, adminA, f.event, 'user');
      const events = (await eventsOf(A, id)).filter((e) => e.type === f.event);
      expect(events).toHaveLength(1);
      const ev = events[0] as NonNullable<(typeof events)[number]>;
      expect(ev).toMatchObject({ entity_type: f.entity, origin: 'user' });
      expect(Number(ev.entity_version)).toBe(f.event === 'task.created' ? 1 : 2);
      // no personal data: neither the name, the title nor the note is anywhere in the event row
      const raw = JSON.stringify(ev);
      for (const pii of ['Quillon', 'Featherstonehaugh', 'crown', 'said yes']) expect(raw).not.toContain(pii);
      await consume(A, ev.id);
      const runs = (await runsOf(A, wf)).filter((r) => r.trigger_event_id === ev.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ entity_id: id, entity_type: f.entity });
    });

    it(`${f.event}: tenant A's event starts no run in tenant B, and B's own event starts B's`, async () => {
      const wfB = await publish(B, adminB, f.event);
      const idA = await act(A, adminA, f.event, 'user');
      const evA = (await eventsOf(A, idA)).find((e) => e.type === f.event);
      await consume(A, evA?.id as string);
      expect(await runsOf(B, wfB)).toEqual([]);
      expect(await eventsOf(B, idA)).toEqual([]);
      const idB = await act(B, adminB, f.event, 'user');
      const evB = (await eventsOf(B, idB)).find((e) => e.type === f.event);
      await consume(B, evB?.id as string);
      expect((await runsOf(B, wfB)).map((r) => r.entity_id)).toEqual([idB]);
    });

    it(`${f.event}: an import (a Unite first load) and the other non-event origins publish nothing and start nothing`, async () => {
      const wf = await publish(A, adminA, f.event);
      for (const origin of NON_EVENT) {
        const id = await act(A, adminA, f.event, origin);
        expect(
          (await eventsOf(A, id)).filter((e) => e.type === f.event),
          origin,
        ).toEqual([]);
      }
      for (let i = 0; i < 5; i++) await workerPool().runOnce();
      expect(await runsOf(A, wf)).toEqual([]);
    });
  }

  it('a command without a bus (a caller that feeds no automation) publishes nothing', async () => {
    for (const f of NEW) {
      const id = await act(A, adminA, f.event, 'user', false);
      expect(
        (await eventsOf(A, id)).filter((e) => e.type === f.event),
        f.event,
      ).toEqual([]);
    }
  });

  it('a Task made by a workflow step publishes no task.created, so no chain can start from it (A4 (e))', async () => {
    const contact = await newContact(A, adminA);
    const runId = uuidv7();
    await t.db.withTenant(A.tenantId, (tx) =>
      createTaskAction({ clock, registry: api.registry })(tx, {
        action: 'create_task',
        key: `k-${runId}`,
        params: {},
        run: {
          id: runId,
          workflowId: uuidv7(),
          entityType: 'contact',
          entityId: contact.id,
          correlationId: uuidv7(),
        },
      } as never),
    );
    const made = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('task.task').select('id').where('workflow_run_id', '=', runId).execute(),
    );
    expect(made).toHaveLength(1);
    expect(await eventsOf(A, made[0]?.id as string)).toEqual([]);
  });
});

// ---- isolation-auditor fix round 1 (2026-12-06) -------------------------------------------------------------------

describe('fix 1: an action that cannot serve a Task is refused at publish on a Task trigger', () => {
  for (const event of ['task.created', 'task.completed'])
    it(`${event}: a create_task step is refused (it would throw create_task_unsupported_record on every run)`, async () => {
      await expect(
        publish(A, adminA, event, {
          id: 's1',
          type: 'action',
          action: 'create_task' as never,
          params: { type_code: 'follow_up' },
        }),
      ).rejects.toThrow();
    });
});

describe('fix 2: the trigger guards are checked before each step, like a step guard', () => {
  const runsOfRecord = (tenant: Tenant, workflowId: string, entityId: string) =>
    t.db.withTenant(tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.workflow_run')
        .select(['state', 'reason'])
        .where('workflow_id', '=', workflowId)
        .where('entity_id', '=', entityId)
        .execute(),
    );
  const drain = async () => {
    for (let i = 0; i < 6; i++)
      for (const pool of ['a', 'b'] as const)
        await new WorkerPool(t.db, worker.registry, clock, {
          pool,
          workerId: `wf-ct-${pool}`,
          concurrency: 4,
        }).runOnce();
  };
  const taskFor = (contactId: string | undefined) =>
    t.db.withTenant(A.tenantId, (tx) =>
      createTask(ctx(tx, adminA, 'user'), { typeCode: 'follow_up', ...(contactId ? { contactId } : {}) }),
    );

  it("task_created (guard contact_not_held): a held Contact's Task run exits guard_failed and the step never acts; an unheld one and a Task with no Contact go on to the step", async () => {
    const wf = await publish(A, adminA, 'task.created');
    const held = await newContact(A, adminA);
    const free = await newContact(A, adminA);
    await t.db.withTenant(A.tenantId, (tx) =>
      placeContactHold(ctx(tx, adminA, 'user', false), held.id, {
        reason: 'dispute',
        reviewOn: '2027-06-01',
      }),
    );
    const heldTask = await taskFor(held.id);
    const freeTask = await taskFor(free.id);
    const loneTask = await taskFor(undefined);
    for (const id of [heldTask.id, freeTask.id, loneTask.id]) {
      const ev = (await eventsOf(A, id)).find((e) => e.type === 'task.created');
      await consume(A, ev?.id as string);
    }
    await drain();
    expect(await runsOfRecord(A, wf, heldTask.id)).toEqual([{ state: 'exited', reason: 'guard_failed' }]);
    // the step ran: the assign action looked at the Task (it has no Location, so it stops there), not the guard
    for (const id of [freeTask.id, loneTask.id]) {
      const runs = await runsOfRecord(A, wf, id);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.reason, id).not.toBe('guard_failed');
      expect(runs[0]?.state, id).not.toBe('waiting');
    }
  });
});

describe('fix 3: the staff route POST /v1/tasks, through composeApi, publishes task.created', () => {
  it('a Task made over the API writes one task.created business event (ids and version only)', async () => {
    const log = createLogger({ clock, destination: { write: () => true } as never }).with({
      tenantId: 'platform',
      correlationId: 'test',
    });
    const cfg = config();
    cfg.http = { ...cfg.http, port: 0 };
    const app = composeApi({ db: t.db, config: cfg, log, clock });
    try {
      const base = `http://127.0.0.1:${await app.server.listen()}`;
      const cookie = await makeSession(t.db, A.tenantId, adminA.id, clock.now(), [
        'tasks.view',
        'tasks.manage',
      ]);
      const res = await fetch(`${base}/v1/tasks`, {
        method: 'POST',
        ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
        body: JSON.stringify({ type_code: 'follow_up', title: TITLE }),
      });
      const text = await res.text();
      expect(res.status, text).toBe(201);
      const id = JSON.parse(text).id as string;
      const events = await eventsOf(A, id);
      expect(events.map((e) => [e.type, e.entity_type, Number(e.entity_version), e.origin])).toEqual([
        ['task.created', 'task', 1, 'user'],
      ]);
      expect(JSON.stringify(events)).not.toContain('Quillon');
    } finally {
      await app.server.shutdown();
    }
  });
});
