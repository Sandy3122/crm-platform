// M6-22: the first real triggers in production (PADR-051 `05d` 81-83, PADR-005, PADR-083). Criteria
// (docs/build/TASKS-M6.md, M6-22):
//   1. A workflow published in the production composition can be triggered by each of the four events (a booking
//      created, rescheduled, cancelled; a Contact created). The registries here are built by the REAL composition roots
//      (`composeRuntime`, which the API uses, and `composeWorkerRuntime`, which the worker uses), not by a fixture.
//   2. A late event follows its trigger's declared `onLateEvent` policy: a creator starts, a transition skips. One test
//      per trigger, each with a control (the current event of the same trigger starts a run) so "skipped" cannot mean
//      "never starts".
//   3. A restore, a migration, an import and a parameter_change start no run. One test per origin, at three levels: the
//      event bus refuses the origin, the Contact command with that origin writes no event, and the table refuses the
//      origin.
// Isolation: an event of tenant A starts no run in tenant B, and tenant B's own event still starts its run.
//
// NOT covered: the booking commands themselves emitting their events (test/booking-*.test.ts and the Unite sync tests do
// that); here a booking event is put on the bus as the booking module does. The Contact event is proven both ways: put
// on the bus, and made by `createContact`. The send-time behaviour of the steps (the timer, the guards) has its own tests.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { registerWorkflowTriggers } from '../src/app/workflow-triggers.ts';
import { createContact } from '../src/modules/contact/index.ts';
import { createDraft, publishDraft } from '../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type Config, loadConfig } from '../src/platform/config/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { createAccess } from '../src/platform/policy/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };

const clock = new TestClock('2026-12-04T09:00:00Z');
const config = (): Config =>
  loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv);
const catalogue = buildPermissionCatalogue();

/**
 * EVERY trigger production registers, with the policy the task file and PADR-083 give each. It held four of the
 * eight until the independent review of 2026-12-04 (finding M4) pointed out that `PROOFS.md` claimed "one test per
 * trigger" on the strength of them: the enquiry trigger and the three attendance moves had no production test at all.
 */
const ALL = [
  { name: 'booking_created', event: 'booking.created', entity: 'booking', late: 'start' },
  { name: 'booking_rescheduled', event: 'booking.rescheduled', entity: 'booking', late: 'skip' },
  { name: 'booking_cancelled', event: 'booking.cancelled', entity: 'booking', late: 'skip' },
  { name: 'contact_created', event: 'contact.created', entity: 'contact', late: 'start' },
  { name: 'inquiry_created', event: 'inquiry.created', entity: 'inquiry', late: 'start' },
  { name: 'attendee_attended', event: 'attendance.attended', entity: 'booking', late: 'skip' },
  { name: 'attendee_no_show', event: 'attendance.no_show', entity: 'booking', late: 'skip' },
  { name: 'attendee_seat_cancelled', event: 'attendance.seat_cancelled', entity: 'booking', late: 'skip' },
] as const;
const ORIGINS = ['restore', 'migration', 'import', 'parameter_change'] as const;

let t: TestDb;
let api: Runtime; // the process that serves the API: it publishes workflows and emits the events
let worker: Runtime; // the worker process: it takes the events and starts the runs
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

/** Publishes a one-step workflow on a trigger's event, through the API composition's registry (what a tenant admin does). */
async function publish(tenant: Tenant, actor: Actor, triggerEvent: string): Promise<string> {
  const { id } = await inTenant(tenant, actor, (tx, access) =>
    createDraft(tx, { access, automation: api.automation }, clock, {
      name: `wf ${triggerEvent} ${++seq} ${uuidv7().slice(-6)}`,
      triggerEvent,
      definition: {
        steps: [{ id: 's1', type: 'action', action: 'notify_staff', params: { notice: 'welcome_alert' } }],
      },
    }),
  );
  await inTenant(tenant, actor, (tx, access) =>
    publishDraft(tx, { clock, access, automation: api.automation, actor, correlationId: uuidv7() }, id),
  );
  return id;
}

/** Emits an event with the API composition's bus, as a module's command does inside its own transaction. */
const emit = (
  tenant: Tenant,
  e: {
    type: string;
    entityType: string;
    entityId: string;
    version: number;
    origin?: 'user' | 'sync' | 'integration';
  },
): Promise<string> =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    api.bus.emit(tx, {
      type: e.type,
      origin: e.origin ?? 'user',
      entityType: e.entityType,
      entityId: e.entityId,
      entityVersion: e.version,
      correlationId: uuidv7(),
    }),
  );

const workerPool = () =>
  new WorkerPool(t.db, worker.registry, clock, { pool: 'b', workerId: 'wf-triggers', concurrency: 4 });

/** Lets the worker take one business event: runs the pool until that event has been seen by the workflow consumer. */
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

/** The runs a workflow has for one triggering event. */
const runsOf = (tenant: Tenant, workflowId: string, eventId?: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) => {
    let q = db
      .selectFrom('platform.workflow_run')
      .select(['id', 'entity_id', 'entity_type', 'workflow_version', 'trigger_event_id', 'state', 'origin'])
      .where('workflow_id', '=', workflowId);
    if (eventId) q = q.where('trigger_event_id', '=', eventId);
    return q.execute();
  });

const eventsOf = (tenant: Tenant, entityId: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('platform.business_event')
      .select(['id', 'type', 'origin'])
      .where('entity_id', '=', entityId)
      .execute(),
  );

beforeAll(async () => {
  t = await createTestDb();
  // the production composition roots, exactly as the processes build them (nothing is started)
  api = composeRuntime(t.db, clock);
  const logger = createLogger({ clock });
  worker = composeWorkerRuntime({ config: config(), db: t.db, clock, logger });
  A = await makeTenant(t.db, 'Triggers A', 'AE');
  B = await makeTenant(t.db, 'Triggers B', 'IN');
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
    ]);
    return a;
  };
  adminA = await mk(A, 'trig-a');
  adminB = await mk(B, 'trig-b');
}, 120_000);
afterAll(async () => t?.dispose());

describe('M6-22 criterion 1: a workflow published in the production composition starts on each of the eight events', () => {
  for (const root of ['composeRuntime (the API)', 'composeWorkerRuntime (the worker)'] as const) {
    it(`${root} registers all eight triggers, each with its event type, entity type and late-event policy`, () => {
      const automation = root.startsWith('composeRuntime') ? api.automation : worker.automation;
      const triggers = automation.triggers();
      for (const f of ALL) {
        const trig = triggers.find((x) => x.name === f.name);
        expect(trig, `${f.name} in ${root}`).toBeDefined();
        expect(trig).toMatchObject({ eventType: f.event, entityType: f.entity, onLateEvent: f.late });
      }
      // the policy is declared on EVERY registered trigger (a trigger without one cannot be registered)
      expect(triggers.every((x) => x.onLateEvent === 'start' || x.onLateEvent === 'skip')).toBe(true);
    });
  }

  it('the two roots register the same triggers (the worker starts what the API publishes)', () => {
    const key = (r: Runtime) =>
      r.automation
        .triggers()
        .map((x) => `${x.name}|${x.eventType}|${x.entityType}|${x.onLateEvent}|${x.expiry.dropAfterMs}`)
        .sort();
    expect(key(worker)).toEqual(key(api));
  });

  for (const f of ALL) {
    it(`${f.event}: a published workflow gets a run for the record, on the version it was published as`, async () => {
      const wf = await publish(A, adminA, f.event);
      const entityId = uuidv7();
      const eventId = await emit(A, { type: f.event, entityType: f.entity, entityId, version: 1 });
      await consume(A, eventId);
      const runs = await runsOf(A, wf, eventId);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        entity_id: entityId,
        entity_type: f.entity,
        workflow_version: 1,
        trigger_event_id: eventId,
        origin: 'user',
      });
      // a timer item exists for the run: it is not only a row, the step will be taken
      const timers = await t.db.withTenant(A.tenantId, ({ db }) =>
        db
          .selectFrom('platform.work_item')
          .select('id')
          .where('kind', '=', 'workflow.timer')
          .where('ref_id', '=', runs[0]?.id as string)
          .execute(),
      );
      expect(timers.length).toBeGreaterThan(0);
    });
  }

  it('a workflow whose trigger is another event is not started (the event picks the workflow, not the other way)', async () => {
    const wfRescheduled = await publish(A, adminA, 'booking.rescheduled');
    const eventId = await emit(A, {
      type: 'booking.created',
      entityType: 'booking',
      entityId: uuidv7(),
      version: 1,
    });
    await consume(A, eventId);
    expect(await runsOf(A, wfRescheduled)).toHaveLength(0);
  });

  it('a Contact made by the Contact command (the route, an inbound message and a Meta lead all take it) starts the run', async () => {
    const wf = await publish(A, adminA, 'contact.created');
    const created = await t.db.withTenant(A.tenantId, (tx) =>
      createContact(
        {
          tx,
          clock,
          registry: api.registry,
          actor: { actorType: 'membership', actorId: adminA.id, correlationId: uuidv7() },
          origin: 'user',
          events: { bus: api.bus },
        },
        { name: 'Marigold Thistledown' },
      ),
    );
    const events = await eventsOf(A, created.id);
    expect(events.map((e) => e.type)).toEqual(['contact.created']);
    await consume(A, events[0]?.id as string);
    const runs = await runsOf(A, wf, events[0]?.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ entity_id: created.id, entity_type: 'contact' });
  });

  it('a Contact made without a bus (a caller that feeds no automation) emits nothing and starts nothing', async () => {
    const wf = await publish(A, adminA, 'contact.created');
    const before = (await runsOf(A, wf)).length;
    const created = await t.db.withTenant(A.tenantId, (tx) =>
      createContact(
        {
          tx,
          clock,
          registry: api.registry,
          actor: { actorType: 'membership', actorId: adminA.id, correlationId: uuidv7() },
          origin: 'user',
        },
        { name: 'Juniper Wickersham' },
      ),
    );
    expect(await eventsOf(A, created.id)).toEqual([]);
    expect((await runsOf(A, wf)).length).toBe(before);
  });

  it('a registry with no registerWorkflowTriggers has no such trigger, so the workflow cannot even be saved (the line matters)', async () => {
    const bare = new AutomationRegistry();
    expect(bare.triggers()).toEqual([]);
    registerWorkflowTriggers(bare);
    expect(bare.triggers().map((x) => x.eventType)).toEqual(
      expect.arrayContaining([
        'booking.created',
        'booking.rescheduled',
        'booking.cancelled',
        'contact.created',
      ]),
    );
  });
});

describe('M6-22 criterion 2: a late event follows its trigger policy', () => {
  /**
   * "Late" is what the engine defines: another event for the same record already reports a higher record version.
   * The newer event is a different type, so it starts nothing itself; only the lateness is under test.
   */
  async function lateOf(tenant: Tenant, actor: Actor, f: (typeof ALL)[number]) {
    const wf = await publish(tenant, actor, f.event);
    // control: the current event of this trigger (nothing newer exists for its record) always starts a run
    const control = uuidv7();
    const controlEvent = await emit(tenant, {
      type: f.event,
      entityType: f.entity,
      entityId: control,
      version: 3,
    });
    await consume(tenant, controlEvent);
    expect(await runsOf(tenant, wf, controlEvent), 'control: the current event starts').toHaveLength(1);
    // late: the record has already moved to version 5 (a newer event exists) when the version-4 event arrives
    const late = uuidv7();
    await emit(tenant, { type: `${f.entity}.moved_on`, entityType: f.entity, entityId: late, version: 5 });
    const lateEvent = await emit(tenant, { type: f.event, entityType: f.entity, entityId: late, version: 4 });
    await consume(tenant, lateEvent);
    return runsOf(tenant, wf, lateEvent);
  }

  for (const f of ALL) {
    it(`${f.name} (${f.late === 'start' ? 'a creator' : 'a transition'}): a late ${f.event} ${f.late === 'start' ? 'STARTS a run' : 'is SKIPPED'}`, async () => {
      const runs = await lateOf(A, adminA, f);
      expect(runs).toHaveLength(f.late === 'start' ? 1 : 0);
    });
  }

  it('the skip is about the same RECORD: a newer event of another record does not make this one late', async () => {
    const wf = await publish(A, adminA, 'booking.cancelled');
    await emit(A, { type: 'booking.moved_on', entityType: 'booking', entityId: uuidv7(), version: 9 });
    const eventId = await emit(A, {
      type: 'booking.cancelled',
      entityType: 'booking',
      entityId: uuidv7(),
      version: 1,
    });
    await consume(A, eventId);
    expect(await runsOf(A, wf, eventId)).toHaveLength(1);
  });

  it('a late event is not skipped for ever: the next current event of the record starts its run', async () => {
    const wf = await publish(A, adminA, 'booking.rescheduled');
    const entityId = uuidv7();
    await emit(A, { type: 'booking.moved_on', entityType: 'booking', entityId, version: 5 });
    const late = await emit(A, { type: 'booking.rescheduled', entityType: 'booking', entityId, version: 4 });
    await consume(A, late);
    expect(await runsOf(A, wf, late)).toHaveLength(0);
    const current = await emit(A, {
      type: 'booking.rescheduled',
      entityType: 'booking',
      entityId,
      version: 6,
    });
    await consume(A, current);
    expect(await runsOf(A, wf, current)).toHaveLength(1);
  });
});

describe('M6-22 criterion 3: a restore, a migration, an import and a parameter_change start no run', () => {
  for (const origin of ORIGINS) {
    it(`${origin}: the bus refuses the event, the Contact command writes none, the table refuses the origin, and no run starts`, async () => {
      const wfContact = await publish(A, adminA, 'contact.created');
      const wfBooking = await publish(A, adminA, 'booking.created');
      const runsBefore = (await runsOf(A, wfContact)).length + (await runsOf(A, wfBooking)).length;

      // 1. the bus: no business event with this origin, for any of the four event types
      for (const f of ALL) {
        const entityId = uuidv7();
        await expect(
          t.db.withTenant(A.tenantId, (tx) =>
            api.bus.emit(tx, {
              type: f.event,
              origin: origin as never,
              entityType: f.entity,
              entityId,
              entityVersion: 1,
              correlationId: uuidv7(),
            }),
          ),
          `${origin} ${f.event}`,
        ).rejects.toThrow(/never emits business events/);
        expect(await eventsOf(A, entityId)).toEqual([]);
      }

      // 2. the Contact command with this origin and a bus: the feed entry is written, the event is not
      const created = await t.db.withTenant(A.tenantId, (tx) =>
        createContact(
          {
            tx,
            clock,
            registry: api.registry,
            actor: { actorType: 'membership', actorId: adminA.id, correlationId: uuidv7() },
            origin: origin as never,
            events: { bus: api.bus },
          },
          { name: `Copperbeech ${origin}` },
        ),
      );
      expect(await eventsOf(A, created.id)).toEqual([]);
      const feed = await t.db.withTenant(A.tenantId, ({ db }) =>
        db
          .selectFrom('platform.change_entry')
          .select(['origin'])
          .where('entity_id', '=', created.id)
          .execute(),
      );
      expect(feed.map((x) => x.origin)).toEqual([origin]); // the change was recorded, as a change and nothing else

      // 3. the table: not even a raw insert of such an event is possible
      await expect(
        t.db.withTenant(A.tenantId, ({ db }) =>
          db
            .insertInto('platform.business_event')
            .values({
              type: 'contact.created',
              origin: origin as never,
              entity_type: 'contact',
              entity_id: uuidv7(),
              entity_version: 1,
              correlation_id: uuidv7(),
            })
            .execute(),
        ),
      ).rejects.toThrow(/business_event_origin_check|check constraint/);

      // 4. nothing started: let the worker work through everything that is queued
      for (let i = 0; i < 5; i++) await workerPool().runOnce();
      expect((await runsOf(A, wfContact)).length + (await runsOf(A, wfBooking)).length).toBe(runsBefore);
    });
  }

  it('control: the same Contact command with origin user DOES emit the event and start the run', async () => {
    const wf = await publish(A, adminA, 'contact.created');
    const created = await t.db.withTenant(A.tenantId, (tx) =>
      createContact(
        {
          tx,
          clock,
          registry: api.registry,
          actor: { actorType: 'membership', actorId: adminA.id, correlationId: uuidv7() },
          origin: 'user',
          events: { bus: api.bus },
        },
        { name: 'Copperbeech user' },
      ),
    );
    const events = await eventsOf(A, created.id);
    expect(events).toHaveLength(1);
    await consume(A, events[0]?.id as string);
    expect(await runsOf(A, wf, events[0]?.id)).toHaveLength(1);
  });

  it('a trigger cannot be registered on a restore, migration, import or parameter_change event', () => {
    for (const origin of ORIGINS) {
      const reg = new AutomationRegistry();
      expect(() =>
        reg.registerTrigger({
          name: `from_${origin}`,
          module: 'x',
          eventType: `${origin}.done`,
          entityType: 'contact',
          guards: ['record_state'],
          expiry: { dropAfterMs: 1000 },
          idempotencyKey: 'run_step_anchor',
          onLateEvent: 'start',
        }),
      ).toThrow(/cannot start from/);
    }
  });
});

describe('M6-22 isolation: an event of tenant A starts no run in tenant B', () => {
  for (const f of ALL) {
    it(`${f.event}: A's event starts A's run and none of B's, though B has a published workflow on the same trigger`, async () => {
      const wfA = await publish(A, adminA, f.event);
      const wfB = await publish(B, adminB, f.event);
      const entityId = uuidv7();
      const eventId = await emit(A, { type: f.event, entityType: f.entity, entityId, version: 1 });
      await consume(A, eventId);
      expect(await runsOf(A, wfA, eventId)).toHaveLength(1);
      // B has nothing: no run for A's record or A's event, and B's own workflow table does not hold A's workflow
      expect(await runsOf(B, wfB)).toEqual([]);
      expect(await runsOf(B, wfA)).toEqual([]);
      expect(await eventsOf(B, entityId)).toEqual([]);
      // and B's own event still starts B's run (so the empty answers above are not "the engine is off")
      const eventB = await emit(B, { type: f.event, entityType: f.entity, entityId: uuidv7(), version: 1 });
      await consume(B, eventB);
      expect(await runsOf(B, wfB, eventB)).toHaveLength(1);
      expect(await runsOf(A, wfA, eventB)).toEqual([]);
    });
  }
});
