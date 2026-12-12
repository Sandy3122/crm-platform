// M9-02 (proof A4 gap a, part 2): the trigger filter "only when field X changed" (docs/build/TASKS-M9.md).
// Criteria, each with its tests below:
//   1. a trigger fires when its named field changes and not when a different field on the same record changes
//   3. publishing a trigger on a field the publisher cannot read is refused (same `unknown_field` rule as a field
//      condition or an anchor)
//   (2, the relative offset forward and backward, is the M9-01 anchor and lives in workflow-anchor-field.test.ts.)
//   Isolation (no new table): another tenant's field is refused as a filter at publish, and tenant A's change never
//   starts tenant B's filtered workflow; the same tests prove B's own field filters and fires, so neither passes by
//   seeing nothing.
//
// The contract these tests state (the builder may not change it without the criteria changing):
//   * a definition may carry `triggerFilter: { changedField: <catalogue id> }`, the same text a `field` condition and an
//     anchor use (`catalogueId`, `<entity>.cf_<32 hex>`), on a `contact.field_changed` or `inquiry.field_changed`
//     trigger;
//   * a workflow with the filter starts a run only when the update changed THAT field; an update that changed other
//     fields starts no run for it at all (no `exited`, no `blocked` row: the run never exists);
//   * a workflow without the filter behaves as before: ONE run per update that changed any custom value, however many
//     fields it changed (so the event stays one per update, carrying the changed field ids, not one event per field);
//   * the event carries field ids only, never a value or a field key;
//   * a filter naming a field the publisher cannot read, one that does not exist, an archived one or another tenant's is
//     refused with `{ field: 'triggerFilter.changedField', code: 'unknown_field' }`; a field of another record type
//     is `wrong_entity`.
// Not covered here: a filter on a trigger that is not a field-changed one (the criteria do not say what happens), the
// re-check of the filter at resume, and a date-field "set or changes" start (the M9-01 anchor already waits on it).
// The behaviour is driven through the real update commands and the production wiring, so it holds for whatever the
// event stores.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { type ContactCtx, createContact, updateContact } from '../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  updateInquiry,
} from '../src/modules/inquiry/index.ts';
import { createWorkflowEngine, type WorkflowDefinition } from '../src/platform/automation/engine.ts';
import { createDraft, publishDraft } from '../src/platform/automation/lifecycle.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type Config, loadConfig } from '../src/platform/config/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import {
  archiveFieldDefinition,
  catalogueFor,
  catalogueId,
  createFieldDefinition,
  type FieldDefinition,
} from '../src/platform/fields/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { createAccess, Grants } from '../src/platform/policy/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };
type Entity = 'contact' | 'inquiry';
type Step = WorkflowDefinition['steps'][number];

const clock = new TestClock('2026-12-11T09:00:00Z');
const config = (): Config =>
  loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv);
const catalogue = buildPermissionCatalogue();
const FIELD_GRANTS = new Grants([{ permission: 'locations.view', scope: { type: 'tenant' } }]);
const FILTER_PATH = 'triggerFilter.changedField';
const VALUE = 424242; // a value that must never appear in an event row

let t: TestDb;
let api: Runtime;
let worker: Runtime;
let A: Tenant;
let B: Tenant;
let adminA: Actor;
let adminB: Actor;
let seq = 0;
/** `${tenantId}:${entity}:${key}` -> the number field */
const fields = new Map<string, FieldDefinition>();
const field = (tenant: Tenant, entity: Entity, key: 'score' | 'visits' | 'referrals'): FieldDefinition =>
  fields.get(`${tenant.tenantId}:${entity}:${key}`) as FieldDefinition;

const inTenant = <R>(
  tenant: Tenant,
  actor: Actor,
  fn: (tx: TenantTx, a: ReturnType<typeof createAccess>) => Promise<R>,
) => t.db.withTenant(tenant.tenantId, (tx) => fn(tx, createAccess({ tx, catalogue, actor, clock })));

const notify: Step = {
  id: 's1',
  type: 'action',
  action: 'notify_staff',
  params: { notice: 'changed_alert' },
} as Step;
const withFilter = (changedField?: string): WorkflowDefinition =>
  ({
    ...(changedField === undefined ? {} : { triggerFilter: { changedField } }),
    steps: [notify],
  }) as unknown as WorkflowDefinition;

/** Draft and publish; resolves to the workflow id. A refusal rejects with the ProblemError. */
async function publish(tenant: Tenant, actor: Actor, entity: Entity, changedField?: string): Promise<string> {
  const { id } = await inTenant(tenant, actor, (tx, access) =>
    createDraft(tx, { access, automation: api.automation }, clock, {
      name: `ff ${entity} ${++seq} ${uuidv7().slice(-6)}`,
      triggerEvent: `${entity}.field_changed`,
      definition: withFilter(changedField),
    }),
  );
  await inTenant(tenant, actor, (tx, access) =>
    publishDraft(tx, { clock, access, automation: api.automation, actor, correlationId: uuidv7() }, id),
  );
  return id;
}
/** 'accepted', or the first `{ field, code }` the refusal names (never just any thrown error). */
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted' as const,
    (e: unknown) => {
      if (!(e instanceof ProblemError)) throw e;
      return (e.extra?.errors?.[0] ?? { code: e.code }) as { field?: string; code: string };
    },
  );

const ctx = (tx: TenantTx, actor: Actor) =>
  ({
    tx,
    clock,
    registry: api.registry,
    actor: { actorType: 'membership', actorId: actor.id, correlationId: uuidv7() },
    origin: 'user' as never,
    events: { bus: api.bus },
    bus: api.bus,
  }) as ContactCtx & InquiryCtx;

/** A fresh record of the type. */
async function newRecord(tenant: Tenant, actor: Actor, entity: Entity): Promise<string> {
  return t.db.withTenant(tenant.tenantId, async (tx) => {
    const contact = await createContact(ctx(tx, actor), {
      name: 'Ottoline Brackenridge-Vasquez',
      locationId: tenant.locationIds[0] as string,
    });
    if (entity === 'contact') return contact.id;
    return (
      await createInquiry(ctx(tx, actor), {
        contactId: contact.id,
        locationId: tenant.locationIds[0] as string,
      })
    ).id;
  });
}
/** One real update command writing these fields (field definition -> value) in one call. */
async function writeFields(
  tenant: Tenant,
  actor: Actor,
  entity: Entity,
  id: string,
  changes: [FieldDefinition, number][],
): Promise<void> {
  await t.db.withTenant(tenant.tenantId, async (tx) => {
    const custom = {
      changes: Object.fromEntries(changes.map(([d, v]) => [d.id, v])),
      grants: FIELD_GRANTS,
      catalogue: await catalogueFor(tx, catalogue, entity),
    };
    if (entity === 'contact') await updateContact(ctx(tx, actor), id, { custom });
    else await updateInquiry(ctx(tx, actor), id, { custom });
  });
}

const eventsOf = (tenant: Tenant, entityId: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('platform.business_event')
      .selectAll()
      .where('entity_id', '=', entityId)
      .where('type', 'like', '%.field_changed')
      .execute(),
  );
const runsOf = (tenant: Tenant, workflowId: string, entityId: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('platform.workflow_run')
      .select(['id', 'state', 'reason'])
      .where('workflow_id', '=', workflowId)
      .where('entity_id', '=', entityId)
      .execute(),
  );

const pool = () =>
  new WorkerPool(t.db, worker.registry, clock, { pool: 'b', workerId: 'wf-ff', concurrency: 4 });
/** The worker takes every field-changed event of the record, one after the other (a second call starts nothing). */
async function consumeAll(tenant: Tenant, entityId: string): Promise<void> {
  for (const ev of await eventsOf(tenant, entityId)) {
    for (let i = 0; i < 60; i++) {
      const done = await t.db.withTenant(tenant.tenantId, ({ db }) =>
        db
          .selectFrom('platform.processed_event')
          .select('event_id')
          .where('event_id', '=', ev.id)
          .where('consumer', '=', 'workflow')
          .executeTakeFirst(),
      );
      if (done) break;
      await pool().runOnce();
      if (i === 59) throw new Error('the worker did not take the event');
    }
  }
}

beforeAll(async () => {
  t = await createTestDb();
  api = composeRuntime(t.db, clock);
  worker = composeWorkerRuntime({ config: config(), db: t.db, clock, logger: createLogger({ clock }) });
  A = await makeTenant(t.db, 'FF Filter A', 'AE');
  B = await makeTenant(t.db, 'FF Filter B', 'IN');
  const keys = testKeys();
  const mk = async (tenant: Tenant, label: string): Promise<Actor> => {
    const m = await addStaffMember(t.db, keys, {
      tenantId: tenant.tenantId,
      email: `${label}@example.invalid`,
    });
    const a: Actor = { kind: 'membership', id: m.membershipId };
    // deliberately NOT sensitive_data.view: a field behind it is one the publisher cannot read
    await grantPermissions(t.db, tenant.tenantId, a, [
      'workflows.manage',
      'workflows.publish',
      'tasks.manage',
      'inquiries.manage',
      'locations.view',
    ]);
    return a;
  };
  adminA = await mk(A, 'ff-a');
  adminB = await mk(B, 'ff-b');
  const make = (tenant: Tenant, entity: Entity, key: string, permission: string) =>
    t.db.withTenant(tenant.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        catalogue,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        { entityType: entity, key, label: key, type: 'number', permission, filterable: true },
      ),
    );
  for (const [tenant, actor] of [
    [A, adminA],
    [B, adminB],
  ] as const) {
    await t.db.withTenant(tenant.tenantId, (tx) => ensureInquirySetup(ctx(tx, actor)));
    for (const entity of ['contact', 'inquiry'] as const)
      for (const key of ['score', 'visits', 'referrals'] as const)
        fields.set(`${tenant.tenantId}:${entity}:${key}`, await make(tenant, entity, key, 'locations.view'));
  }
}, 120_000);
afterAll(async () => t?.dispose());

// ---- criterion 1 ------------------------------------------------------------------------------------------------------

describe('M9-02 a trigger fires when its named field changes and not when a different field changes', () => {
  for (const entity of ['contact', 'inquiry'] as const) {
    it(`${entity}: a filter on score starts a run when score changes, and none when visits changes on the same record`, async () => {
      const score = field(A, entity, 'score');
      const visits = field(A, entity, 'visits');
      const onScore = await publish(A, adminA, entity, catalogueId(score));
      const onVisits = await publish(A, adminA, entity, catalogueId(visits));
      const rec = await newRecord(A, adminA, entity);

      await writeFields(A, adminA, entity, rec, [[score, 7]]);
      await consumeAll(A, rec);
      expect(await runsOf(A, onScore, rec)).toHaveLength(1);
      // not a run that exited or blocked: the other workflow's run does not exist at all
      expect(await runsOf(A, onVisits, rec)).toEqual([]);

      // the record still HOLDS a score; only visits changes now. A filter on score must stay quiet
      await writeFields(A, adminA, entity, rec, [[visits, 3]]);
      await consumeAll(A, rec);
      expect(await runsOf(A, onScore, rec)).toHaveLength(1); // still the one from before
      expect(await runsOf(A, onVisits, rec)).toHaveLength(1);
    });

    it(`${entity}: a workflow without a filter still starts on any field change, one run per update`, async () => {
      const any = await publish(A, adminA, entity); // today's behaviour, the regression case
      const rec = await newRecord(A, adminA, entity);
      // two fields in ONE update: one run, not one per field
      await writeFields(A, adminA, entity, rec, [
        [field(A, entity, 'score'), 5],
        [field(A, entity, 'visits'), 2],
      ]);
      await consumeAll(A, rec);
      expect(await runsOf(A, any, rec)).toHaveLength(1);
      const other = await newRecord(A, adminA, entity);
      await writeFields(A, adminA, entity, other, [[field(A, entity, 'referrals'), 1]]);
      await consumeAll(A, other);
      expect(await runsOf(A, any, other)).toHaveLength(1);
    });

    it(`${entity}: one update that changes two fields starts both filtered workflows, and not one on a third field it left alone`, async () => {
      const score = field(A, entity, 'score');
      const visits = field(A, entity, 'visits');
      const referrals = field(A, entity, 'referrals');
      const onScore = await publish(A, adminA, entity, catalogueId(score));
      const onVisits = await publish(A, adminA, entity, catalogueId(visits));
      const onReferrals = await publish(A, adminA, entity, catalogueId(referrals));
      const rec = await newRecord(A, adminA, entity);

      await writeFields(A, adminA, entity, rec, [
        [score, 9],
        [visits, 4],
      ]);
      await consumeAll(A, rec);
      expect(await runsOf(A, onScore, rec)).toHaveLength(1);
      expect(await runsOf(A, onVisits, rec)).toHaveLength(1);
      expect(await runsOf(A, onReferrals, rec)).toEqual([]);

      // writing the same values again is no change, so no filtered workflow starts a second run
      await writeFields(A, adminA, entity, rec, [
        [score, 9],
        [visits, 4],
      ]);
      await consumeAll(A, rec);
      expect(await runsOf(A, onScore, rec)).toHaveLength(1);
      expect(await runsOf(A, onVisits, rec)).toHaveLength(1);
    });
  }

  it('the event row names no value and no field key: ids and version only', async () => {
    const score = field(A, 'inquiry', 'score');
    const rec = await newRecord(A, adminA, 'inquiry');
    await writeFields(A, adminA, 'inquiry', rec, [[score, VALUE]]);
    const events = await eventsOf(A, rec);
    expect(events.length).toBeGreaterThan(0);
    const raw = JSON.stringify(events);
    expect(raw).not.toContain(String(VALUE));
    expect(raw).not.toContain('"score"');
    expect(raw).not.toContain('Ottoline');
  });
});

// ---- rolling deploy: a field-changed event without the list ---------------------------------------------------------
// M9 milestone review (MEDIUM): an API copy older than schema 54 writes `contact.field_changed` with no
// `data.changedFields` (the `data` column stays null). A filtered workflow must then start NOTHING (failing closed: a
// message meant for one field never goes out on any change), and the skip is logged `automation.filter_no_data`.
// Mutation this must catch: `if (only !== undefined && Array.isArray(ev.data?.changedFields) && !changed.includes(only))`.

describe('M9-02 a field-changed event without changedFields (older API copy) starts no filtered workflow', () => {
  it('production wiring: the filtered workflow gets no run at all, while an unfiltered one on the same event does', async () => {
    const onScore = await publish(A, adminA, 'contact', catalogueId(field(A, 'contact', 'score')));
    const any = await publish(A, adminA, 'contact'); // the control: proves the old-shape event was consumed
    const rec = await newRecord(A, adminA, 'contact');
    // what an older copy writes: the event with no `data` at all
    await t.db.withTenant(A.tenantId, (tx) =>
      api.bus.emit(tx, {
        type: 'contact.field_changed',
        origin: 'user',
        entityType: 'contact',
        entityId: rec,
        entityVersion: 2,
        correlationId: uuidv7(),
      }),
    );
    const [ev] = await eventsOf(A, rec);
    expect(ev?.data ?? null).toBeNull(); // really the old shape, not an empty list
    await consumeAll(A, rec);
    expect(await runsOf(A, any, rec)).toHaveLength(1);
    expect(await runsOf(A, onScore, rec)).toEqual([]); // not exited, not blocked: no row
  });

  it('the skip is logged automation.filter_no_data with the event id, and still no run starts', async () => {
    const onVisits = await publish(A, adminA, 'contact', catalogueId(field(A, 'contact', 'visits')));
    const rec = await newRecord(A, adminA, 'contact');
    const eventId = await t.db.withTenant(A.tenantId, async ({ db }) => {
      const r = await db
        .insertInto('platform.business_event')
        .values({
          type: 'contact.field_changed',
          origin: 'user',
          entity_type: 'contact',
          entity_id: rec,
          entity_version: 2,
          correlation_id: uuidv7(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return r.id;
    });
    // The runtimes give the engine no logger, so an engine with one (same triggers, same database) takes the event.
    const lines: string[] = [];
    const log = createLogger({
      clock,
      destination: { write: (l: string) => lines.push(l) > 0 } as never,
    }).with({ tenantId: A.tenantId, correlationId: 'ff-no-data' });
    const registry = new WorkRegistry();
    const engine = createWorkflowEngine({
      clock,
      registry,
      bus: new EventBus(registry, clock),
      automation: worker.automation,
      executor: async () => {
        throw new Error('no action may run in this test');
      },
      log,
    });
    const result = await engine.eventKind.handler({
      item: { id: uuidv7() },
      clock,
      signal: new AbortController().signal,
      details: async () => ({
        refType: 'business_event',
        refId: eventId,
        membershipId: null,
        correlationId: uuidv7(),
      }),
      inTenant: <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.withTenant(A.tenantId, fn),
      completeIn: async () => {},
    } as never);
    expect(result).toMatchObject({ status: 'done' });
    expect(await runsOf(A, onVisits, rec)).toEqual([]);
    const noData = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.event === 'automation.filter_no_data');
    expect(noData).toHaveLength(1);
    expect(noData[0]).toMatchObject({ level: 'warn', reason_code: 'filter_no_data', ref_id: eventId });
    expect(noData[0]?.count).toBeGreaterThanOrEqual(1);
  });
});

// ---- criterion 3 ------------------------------------------------------------------------------------------------------

describe('M9-02 publishing a trigger on a field the publisher cannot read is refused', () => {
  it('a readable field is accepted; one the publisher cannot read, one that is not there and an archived one are unknown_field', async () => {
    // the control first: with a field the publisher may read the same publish is accepted, so the refusals below are
    // about the field and not about the definition shape
    expect(await outcome(publish(A, adminA, 'inquiry', catalogueId(field(A, 'inquiry', 'score'))))).toBe(
      'accepted',
    );

    const hidden = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        catalogue,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'inquiry',
          key: 'private_score',
          label: 'private_score',
          type: 'number',
          permission: 'sensitive_data.view',
          filterable: true,
        },
      ),
    );
    const refused = { field: FILTER_PATH, code: 'unknown_field' };
    expect(await outcome(publish(A, adminA, 'inquiry', catalogueId(hidden)))).toEqual(refused);
    // a field that does not exist answers the same, so the answer never confirms a hidden field is there
    expect(
      await outcome(publish(A, adminA, 'inquiry', `inquiry.cf_${uuidv7().replaceAll('-', '')}`)),
    ).toEqual(refused);

    const retired = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        catalogue,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'inquiry',
          key: 'retired_score',
          label: 'retired_score',
          type: 'number',
          permission: 'locations.view',
          filterable: true,
        },
      ),
    );
    expect(await outcome(publish(A, adminA, 'inquiry', catalogueId(retired)))).toBe('accepted');
    await t.db.withTenant(A.tenantId, (tx) =>
      archiveFieldDefinition(
        tx,
        clock,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        retired.id,
      ),
    );
    expect(await outcome(publish(A, adminA, 'inquiry', catalogueId(retired)))).toEqual(refused);
  });

  it('a field that is unreadable AND not indexed is unknown_field, never not_indexed: readability is checked first', async () => {
    const both = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        catalogue,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'inquiry',
          key: 'private_unindexed',
          label: 'private_unindexed',
          type: 'number',
          permission: 'sensitive_data.view',
          filterable: false,
        },
      ),
    );
    expect(await outcome(publish(A, adminA, 'inquiry', catalogueId(both)))).toEqual({
      field: FILTER_PATH,
      code: 'unknown_field',
    });
  });

  it("a contact's field cannot filter an inquiry trigger: wrong_entity", async () => {
    expect(await outcome(publish(A, adminA, 'inquiry', catalogueId(field(A, 'contact', 'score'))))).toEqual({
      field: FILTER_PATH,
      code: 'wrong_entity',
    });
  });
});

// ---- isolation --------------------------------------------------------------------------------------------------------

describe("M9-02 another tenant's field is never a filter target, and its changes start nothing here", () => {
  it("B cannot publish a filter on A's field; B's own field filters and fires, and A's change starts nothing in B", async () => {
    const entity: Entity = 'inquiry';
    const fieldA = field(A, entity, 'score');
    const fieldB = field(B, entity, 'score');
    // refused like any unknown field, never "found but forbidden"
    expect(await outcome(publish(B, adminB, entity, catalogueId(fieldA)))).toEqual({
      field: FILTER_PATH,
      code: 'unknown_field',
    });

    // the control: each tenant filters on its own field
    const wfA = await publish(A, adminA, entity, catalogueId(fieldA));
    const wfB = await publish(B, adminB, entity, catalogueId(fieldB));
    const recA = await newRecord(A, adminA, entity);
    await writeFields(A, adminA, entity, recA, [[fieldA, 11]]);
    await consumeAll(A, recA);
    expect(await runsOf(A, wfA, recA)).toHaveLength(1);
    expect(await runsOf(B, wfB, recA)).toEqual([]); // A's record, A's event: nothing in B

    const recB = await newRecord(B, adminB, entity);
    await writeFields(B, adminB, entity, recB, [[fieldB, 12]]);
    await consumeAll(B, recB);
    expect(await runsOf(B, wfB, recB)).toHaveLength(1);
    expect(await runsOf(A, wfA, recB)).toEqual([]);
  });
});
