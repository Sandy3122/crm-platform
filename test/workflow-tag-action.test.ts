// M6-10 slice 3: the workflow action `tag_or_list` and the condition `contact_tag` (PADR-086 points 4 and 7).
// Real engine, real actions, real PostgreSQL, a real run started by the real `contact.created` event. Synthetic data only.
//
// Criteria, each with its tests below:
//   1. a workflow tags and untags a Contact through the Contact module with origin `automation`; the execution is
//      idempotent (a carried tag is a no-op that emits nothing) and a real change publishes `contact.tags_changed`
//      through the engine's own emitter (chain depth and causation, for loop protection)
//   2. publish: the tag must exist in this tenant, a retired tag cannot be ADDED (it can be removed), the publisher
//      needs `contacts.manage`, the record type must reach a Contact; another tenant's tag id answers like an unknown one
//   3. at run time a tag retired or deleted since publish stops the step with a code; a merged, erased or held Contact is
//      not written to; a plan limit and bad params fail loudly (dead letters), never silently
//   4. the Contact is found from a Contact run, an Inquiry run, or every booked/confirmed attendee of a booking run
//   5. the `contact_tag` condition is true and false, and FAILS CLOSED (blocked, never "does not carry it") when the tag
//      is gone or retired, no Contact can be reached, the Contact is merged or erased, or attendees disagree
//   6. isolation: tenant A's tag id is unknown in B for the action, the condition and the publish, and B's own tag works
//   7. no label or name reaches a log line

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkTagParams, registerWorkflowTags } from '../src/app/workflow-tags.ts';
import { registerWorkflowTriggers } from '../src/app/workflow-triggers.ts';
import {
  addContactTag,
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  createTagDefinition,
  eraseContact,
  placeContactHold,
  proposeMerge,
  registerContactGuards,
  registerContactPermissions,
  type TagCtx,
  tagsOfContact,
  updateTagDefinition,
} from '../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import { evaluateCondition } from '../src/platform/automation/conditions.ts';
import {
  type ActionRequest,
  createWorkflowEngine,
  publishWorkflow,
  validateDefinition,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { PLANS } from '../src/platform/limits/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
interface World {
  tn: Tenant;
  admin: { kind: 'membership'; id: string };
  serviceId: string;
}
const clock = new TestClock('2026-12-04T09:00:00Z');
const catalogue = registerContactPermissions(platformPermissions());
const keys = testKeys();
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);
const automation = new AutomationRegistry();
const fpKeys = fingerprintKeys(randomBytes(32));
const ERASE_GRANTS = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
    permission,
    scope: { type: 'tenant' as const },
  })),
);
/** a label that must never show up in a log line, a run line or an audit row */
const SECRET_LABEL = 'Okapi Meridian Label';
const logLines: string[] = [];
const engineLog = createLogger({
  clock,
  destination: {
    write: (l: string) => {
      logLines.push(l);
      return true;
    },
  } as never,
}).with({ tenantId: 'platform', correlationId: 'm610tags-engine' });

registerWorkflowTriggers(automation);
registerContactGuards(automation);
registerWorkflowTags(automation, { clock, registry });
// a trigger on a record that has no Contact behind it: the publish check must refuse a tag step and a tag condition
automation.registerTrigger({
  name: 'm610tags.task_event',
  module: 'tests',
  eventType: 'm610tags.task_event',
  entityType: 'task',
  guards: ['record_state'],
  expiry: { dropAfterMs: 86_400_000 },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});

// an action that works on any record, so a condition can be tried on a record that reaches no Contact
automation.registerAction({
  name: 'm610tags_plain',
  module: 'tests',
  kind: 'assign',
  guards: ['record_state'],
  expiry: { dropAfterMs: 3_600_000 },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'tests',
  pool: 'b',
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  emits: [],
  noEmitReason: 'a test fixture publishes no business event',
});

let t: TestDb;
let seq = 0;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(contactErasureKind(t.db));
  createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor: async () => {
      throw new Error('no executor');
    },
    log: engineLog,
  });
}, 60_000);
afterAll(async () => t?.dispose());

const run = <R>(tn: Tenant, fn: (tx: TenantTx) => Promise<R>) => t.db.withTenant(tn.tenantId, fn);
const root = () => t.raw('postgres');
const contactCtx = (tx: TenantTx, events = true): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
  ...(events ? { events: { bus } } : {}),
});
const tagCtx = (tx: TenantTx, o: Partial<TagCtx> = {}): TagCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
  ...o,
});
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e) => {
      if (!(e instanceof ProblemError)) return `other:${(e as Error).message}`;
      const f = e.extra?.errors?.[0];
      return f ? `${e.code}:${f.field}:${f.code}` : e.code;
    },
  );

async function world(label: string, extra: string[] = []): Promise<World> {
  const tn = await makeTenant(t.db, `M610T ${label}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tn.tenantId,
    email: `m610t-${++seq}.example@example.invalid`,
  });
  const admin = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tn.tenantId, admin, [
    'workflows.publish',
    'contacts.view',
    'contacts.manage',
    'locations.view',
    'scheduling.overbook',
    ...extra,
  ]);
  const serviceId = await run(
    tn,
    async (tx) =>
      (
        await tx.db
          .insertInto('platform.booking_service')
          .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 6 })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  return { tn, admin, serviceId };
}
const define = (w: World, code: string, label = `Label ${code}`) =>
  run(w.tn, (tx) => createTagDefinition(tagCtx(tx), { code, label }));
const retire = (w: World, id: string) =>
  run(w.tn, (tx) => updateTagDefinition(tagCtx(tx), id, { retired: true }));
/** only the database owner may delete a definition (the application role has no such right): "the tag is gone" */
const deleteDefinition = async (id: string) =>
  (await root()).query('delete from contact.tag_definition where id = $1', [id]);
const newContact = (w: World, name = `Tagrun Person ${++seq}`, events = true) =>
  run(w.tn, (tx) =>
    createContact(contactCtx(tx, events), { name, locationId: w.tn.locationIds[0] as string }),
  );
const tag = (w: World, contactId: string, tagId: string, o: Partial<TagCtx> = {}) =>
  run(w.tn, (tx) => addContactTag(tagCtx(tx, o), contactId, tagId));
const codesOf = (w: World, contactId: string) =>
  run(w.tn, async (tx) => (await tagsOfContact(tx, contactId)).map((x) => x.code));
const publish = (w: World, triggerEvent: string, definition: WorkflowDefinition, actor = w.admin) =>
  run(w.tn, (tx) =>
    publishWorkflow(
      tx,
      {
        clock,
        access: createAccess({ tx, catalogue, actor, clock }),
        automation,
        actor,
        correlationId: uuidv7(),
      },
      { name: `wf-${++seq}`, triggerEvent, definition, allowChained: false },
    ),
  );
const tagStep = (op: string, tagId: string, id = 'tag') => ({
  id,
  type: 'action' as const,
  action: 'tag_or_list' as const,
  params: { op, tag_id: tagId },
});
const onContact = (...steps: WorkflowDefinition['steps']): WorkflowDefinition => ({ steps });
const cond = (tagId: string, has: boolean, id = 'if') =>
  ({
    id,
    type: 'condition',
    kind: 'contact_tag',
    tag: tagId,
    has,
  }) as unknown as WorkflowDefinition['steps'][number];

async function drain() {
  for (let i = 0; i < 60; i++) {
    let got = 0;
    for (const pool of ['b', 'a'] as const)
      got += (
        await new WorkerPool(t.db, registry, clock, { pool, workerId: 'm610t', concurrency: 4 }).runOnce()
      ).length;
    if (got === 0) return;
  }
  throw new Error('queue did not drain');
}
const runsOf = (w: World, entityId: string) =>
  run(w.tn, async (tx) =>
    (
      await sql<{ state: string; reason: string | null }>`
        select state, reason from platform.workflow_run where entity_id = ${entityId} order by created_at`.execute(
        tx.db,
      )
    ).rows.map((r) => `${r.state}:${r.reason}`),
  );
const eventsOf = (w: World, entityId: string) =>
  run(
    w.tn,
    async (tx) =>
      (
        await sql<{
          origin: string;
          chain_depth: number;
          entity_version: string;
          causation_id: string | null;
        }>`
        select origin, chain_depth, entity_version, causation_id from platform.business_event
         where entity_id = ${entityId} and type = 'contact.tags_changed' order by entity_version`.execute(
          tx.db,
        )
      ).rows,
  );
const versionOf = (w: World, id: string) =>
  run(w.tn, async (tx) =>
    Number(
      (
        await sql<{ version: string }>`select version::text from contact.contact where id = ${id}`.execute(
          tx.db,
        )
      ).rows[0]?.version,
    ),
  );

// ---- a request the way the engine hands it to the action (for the cases that need no whole run) --------------------
import { tagOrListAction } from '../src/app/workflow-tags.ts';

const act = tagOrListAction({ clock, registry });
const emitted: { type: string; entityId: string; entityVersion: number }[] = [];
const reqOf = (entityType: string, entityId: string, params: Record<string, string>): ActionRequest =>
  ({
    key: uuidv7(),
    stepId: 's1',
    dropAfter: null,
    action: 'tag_or_list',
    params,
    run: { id: uuidv7(), workflowId: uuidv7(), entityType, entityId, chainDepth: 0, correlationId: uuidv7() },
    emit: async (_tx: TenantTx, e: { type: string; entityId: string; entityVersion: number }) => {
      emitted.push(e);
      return '';
    },
  }) as unknown as ActionRequest;
const direct = (w: World, entityType: string, entityId: string, params: Record<string, string>) =>
  run(w.tn, (tx) => act(tx, reqOf(entityType, entityId, params)));

let resourceSeq = 0;
async function book(w: World, contactIds: string[]): Promise<string> {
  const resource = await run(
    w.tn,
    async ({ db }) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ location_id: w.tn.locationIds[0] as string, name: `Chair ${++resourceSeq}` })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  const startsAt = new Date(clock.now().getTime() + 2 * 86_400_000);
  startsAt.setUTCMinutes(0, 0, 0);
  return run(
    w.tn,
    async (tx) =>
      (
        await createBooking(
          tx,
          {
            clock,
            access: createAccess({ tx, catalogue, actor: w.admin, clock }),
            events: { bus, origin: 'user', correlationId: uuidv7() },
          },
          {
            locationId: w.tn.locationIds[0] as string,
            serviceId: w.serviceId,
            startsAt,
            resourceIds: [resource],
            contactIds,
          },
        )
      ).id,
  );
}
const inquiryFor = (w: World, contactId: string) =>
  run(w.tn, (tx) =>
    createInquiry(
      { ...(contactCtx(tx, false) as InquiryCtx) },
      { contactId, locationId: w.tn.locationIds[0] as string },
    ),
  ).then((i) => i.id);

// =====================================================================================================================
describe('publish: the tag must exist, a retired one cannot be added, the publisher needs contacts.manage', () => {
  it('checks the params shape: op is add or remove, the tag is an id, nothing else is a param', () => {
    const id = uuidv7();
    expect(checkTagParams({ op: 'add', tag_id: id })).toBeNull();
    expect(checkTagParams({ op: 'remove', tag_id: id })).toBeNull();
    expect(checkTagParams({ op: 'toggle', tag_id: id })).toBe('op_invalid');
    expect(checkTagParams({ tag_id: id })).toBe('op_invalid');
    expect(checkTagParams({ op: 'add' })).toBe('tag_required');
    expect(checkTagParams({ op: 'add', tag_id: 'vip' })).toBe('tag_required'); // a label or code is never a param
    expect(checkTagParams({ op: 'add', tag_id: id, label: 'VIP' })).toBe('param_unknown');
  });

  it('refuses a step whose params are wrong at validation, before any database is asked', () => {
    const bad = (params: Record<string, string>) =>
      refusal(
        Promise.resolve().then(() =>
          validateDefinition(
            onContact({ id: 's', type: 'action', action: 'tag_or_list', params }),
            'contact.created',
            automation,
          ),
        ),
      );
    return Promise.all([
      bad({ op: 'toggle', tag_id: uuidv7() }).then((r) => expect(r).not.toBe('accepted')),
      bad({ op: 'add', tag_id: 'vip' }).then((r) => expect(r).not.toBe('accepted')),
      bad({ op: 'add', tag_id: uuidv7() }).then((r) => expect(r).toBe('accepted')),
    ]);
  });

  it('declares what it emits so the loop check sees it, and needs contacts.manage', () => {
    expect(automation.emitsOfKind('tag_or_list')).toEqual(['contact.tags_changed']);
    const def = automation.actions().find((a) => a.kind === 'tag_or_list');
    expect(def?.permissions).toEqual(['contacts.manage']);
  });

  it('accepts a live tag; refuses a retired one for ADD with tag_retired, but accepts it for REMOVE', async () => {
    const w = await world('Publish retired');
    const live = await define(w, 'live_one');
    const old = await define(w, 'old_one');
    await retire(w, old.id);
    expect(await refusal(publish(w, 'contact.created', onContact(tagStep('add', live.id))))).toBe('accepted');
    expect(await refusal(publish(w, 'contact.created', onContact(tagStep('add', old.id))))).toBe(
      'bad_request:steps.params:tag_retired',
    );
    expect(await refusal(publish(w, 'contact.created', onContact(tagStep('remove', old.id))))).toBe(
      'accepted',
    );
  });

  it("refuses an unknown tag id, and another tenant's tag id gets the very same answer", async () => {
    const A = await world('Publish iso A');
    const B = await world('Publish iso B');
    const aTag = await define(A, 'a_only');
    const bTag = await define(B, 'b_only');
    const unknown = await refusal(publish(B, 'contact.created', onContact(tagStep('add', uuidv7()))));
    expect(unknown).toBe('bad_request:steps.params:tag_unknown');
    expect(await refusal(publish(B, 'contact.created', onContact(tagStep('add', aTag.id))))).toBe(unknown);
    expect(await refusal(publish(B, 'contact.created', onContact(tagStep('remove', aTag.id))))).toBe(unknown);
    // tenant B still publishes its own tag
    expect(await refusal(publish(B, 'contact.created', onContact(tagStep('add', bTag.id))))).toBe('accepted');
    expect(await refusal(publish(A, 'contact.created', onContact(tagStep('add', aTag.id))))).toBe('accepted');
  });

  it('a publisher without contacts.manage is refused (403); with it, the same definition is accepted', async () => {
    const w = await world('Publish perm');
    const d = await define(w, 'needs_manage');
    const m = await addStaffMember(t.db, keys, {
      tenantId: w.tn.tenantId,
      email: `m610t-${++seq}.example@example.invalid`,
    });
    const weak = { kind: 'membership' as const, id: m.membershipId };
    await grantPermissions(t.db, w.tn.tenantId, weak, ['workflows.publish', 'contacts.view']);
    expect(await refusal(publish(w, 'contact.created', onContact(tagStep('add', d.id)), weak))).toBe(
      'forbidden',
    );
    await grantPermissions(t.db, w.tn.tenantId, weak, ['contacts.manage']);
    expect(await refusal(publish(w, 'contact.created', onContact(tagStep('add', d.id)), weak))).toBe(
      'accepted',
    );
  });

  it('is offered only on a record that reaches a Contact: a Contact, an Inquiry or a booking, not a Task', async () => {
    const w = await world('Publish entity');
    const d = await define(w, 'entity_tag');
    for (const trigger of ['contact.created', 'inquiry.created', 'booking.created'])
      expect(await refusal(publish(w, trigger, onContact(tagStep('add', d.id)))), trigger).toBe('accepted');
    expect(await refusal(publish(w, 'm610tags.task_event', onContact(tagStep('add', d.id))))).not.toBe(
      'accepted',
    );
  });
});

describe('a real run: contact.created starts a workflow that tags the Contact', () => {
  it('adds the tag with origin automation, raises the version once, and publishes contact.tags_changed through the engine (chain depth 1)', async () => {
    const w = await world('Run add');
    const d = await define(w, 'welcome_new', SECRET_LABEL);
    await publish(w, 'contact.created', onContact(tagStep('add', d.id)));
    const c = await newContact(w);
    await drain();
    expect(await runsOf(w, c.id)).toEqual(['completed:null']);
    const rows = await run(w.tn, async (tx) => tagsOfContact(tx, c.id));
    expect(rows.map((r) => [r.code, r.addedByOrigin])).toEqual([['welcome_new', 'automation']]);
    expect(await versionOf(w, c.id)).toBe(2);
    const events = await eventsOf(w, c.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ origin: 'automation', chain_depth: 1 });
    expect(events[0]?.causation_id).not.toBeNull(); // the loop check can follow it back to the run's event
    // the audit says an automation did it, with ids only
    const audit = await run(
      w.tn,
      async (tx) =>
        (
          await sql<{ actor_type: string; data: unknown }>`
          select actor_type, data from platform.audit_log where entity_id = ${c.id} and action = 'contact.tag_added'`.execute(
            tx.db,
          )
        ).rows,
    );
    expect(audit).toEqual([{ actor_type: 'automation', data: { version: 2, tag_id: d.id } }]);
    expect(JSON.stringify(audit)).not.toContain('Okapi');
  });

  it('a Contact that already carries the tag: the run completes, nothing changes, nothing is emitted', async () => {
    const w = await world('Run add twice');
    const d = await define(w, 'already_there');
    await publish(w, 'contact.created', onContact(tagStep('add', d.id)));
    const c = await newContact(w);
    await tag(w, c.id, d.id); // staff got there before the run did
    const v = await versionOf(w, c.id);
    const before = (await eventsOf(w, c.id)).length;
    await drain();
    expect(await runsOf(w, c.id)).toEqual(['completed:null']);
    expect(await versionOf(w, c.id)).toBe(v);
    expect((await eventsOf(w, c.id)).length).toBe(before);
    expect((await run(w.tn, (tx) => tagsOfContact(tx, c.id)))[0]?.addedByOrigin).toBe('user'); // not overwritten
  });

  it('remove takes the tag off; removing one that is not there is a successful no-op', async () => {
    const w = await world('Run remove');
    const d = await define(w, 'to_clear');
    const e = await define(w, 'never_had');
    await publish(w, 'contact.created', onContact(tagStep('remove', d.id), tagStep('remove', e.id, 'tag2')));
    const c = await newContact(w);
    await tag(w, c.id, d.id);
    await drain();
    expect(await runsOf(w, c.id)).toEqual(['completed:null']);
    expect(await codesOf(w, c.id)).toEqual([]);
    // one real removal after the manual add: add (v2) then remove (v3); the second step changed nothing
    expect(await versionOf(w, c.id)).toBe(3);
  });

  it('a tag retired after publish: add stops the run with tag_retired and tags nobody; remove still works', async () => {
    const w = await world('Run retired');
    const d = await define(w, 'retire_me');
    await publish(w, 'contact.created', onContact(tagStep('add', d.id)));
    const gone = await define(w, 'retire_me_too');
    await publish(w, 'contact.created', onContact(tagStep('remove', gone.id, 'rm')));
    const c = await newContact(w);
    await tag(w, c.id, gone.id);
    await retire(w, d.id);
    await retire(w, gone.id);
    await drain();
    expect((await runsOf(w, c.id)).sort()).toEqual(['completed:null', 'exited:tag_retired']);
    expect(await codesOf(w, c.id)).toEqual([]); // the retired one was removed; the other was never added
  });

  it('a tag that no longer exists stops the run with tag_unknown and changes nothing', async () => {
    const w = await world('Run deleted');
    const d = await define(w, 'soon_gone');
    await publish(w, 'contact.created', onContact(tagStep('add', d.id)));
    const c = await newContact(w);
    await deleteDefinition(d.id);
    await drain();
    expect(await runsOf(w, c.id)).toEqual(['exited:tag_unknown']);
    expect(await codesOf(w, c.id)).toEqual([]);
    expect(await versionOf(w, c.id)).toBe(1);
  });

  it('a held Contact is not written to (contact_unavailable) and a merged one is left alone; the survivor gets nothing', async () => {
    const w = await world('Run unavailable');
    const d = await define(w, 'no_write');
    await publish(w, 'contact.created', onContact(tagStep('add', d.id)));
    const held = await newContact(w);
    const loser = await newContact(w);
    const survivor = await newContact(w, undefined, false);
    await run(w.tn, (tx) =>
      placeContactHold(contactCtx(tx, false), held.id, { reason: 'dispute', reviewOn: '2027-06-01' }),
    );
    const p = await run(w.tn, (tx) =>
      proposeMerge(contactCtx(tx, false), { loserId: loser.id, survivorId: survivor.id }),
    );
    await run(w.tn, (tx) => confirmMerge(contactCtx(tx, false), p.id));
    await drain();
    expect(await runsOf(w, held.id)).toEqual(['exited:contact_unavailable']);
    expect(await codesOf(w, held.id)).toEqual([]);
    expect((await runsOf(w, loser.id))[0]).toMatch(/^exited:/); // the merge ended its run
    expect(await codesOf(w, loser.id)).toEqual([]);
    expect(await codesOf(w, survivor.id)).toEqual([]);
  });

  it('privacy: no label, name or code reaches a log line, the run history or the action log', async () => {
    const w = await world('Run privacy');
    const d = await define(w, 'privacy_code', SECRET_LABEL);
    await publish(w, 'contact.created', onContact(tagStep('add', d.id)));
    const c = await newContact(w, 'Philippa Privacytest');
    await drain();
    expect(await runsOf(w, c.id)).toEqual(['completed:null']);
    const stored = await run(w.tn, async (tx) =>
      JSON.stringify([
        (await sql`select * from platform.workflow_run_step`.execute(tx.db)).rows,
        (await sql`select * from platform.workflow_action_log`.execute(tx.db)).rows,
        (await sql`select * from platform.workflow_run`.execute(tx.db)).rows,
      ]),
    );
    for (const text of [stored, logLines.join('\n')]) {
      expect(text).not.toContain('Okapi');
      expect(text).not.toContain('Philippa');
      expect(text).not.toContain('privacy_code');
    }
  });

  it('isolation: two tenants run the same trigger with their own tags; each Contact gets only its own', async () => {
    const A = await world('Run iso A');
    const B = await world('Run iso B');
    const aTag = await define(A, 'iso_a');
    const bTag = await define(B, 'iso_b');
    await publish(A, 'contact.created', onContact(tagStep('add', aTag.id)));
    await publish(B, 'contact.created', onContact(tagStep('add', bTag.id)));
    const ca = await newContact(A);
    const cb = await newContact(B);
    await drain();
    expect(await codesOf(A, ca.id)).toEqual(['iso_a']);
    expect(await codesOf(B, cb.id)).toEqual(['iso_b']);
    expect(await runsOf(A, ca.id)).toEqual(['completed:null']);
    expect(await runsOf(B, cb.id)).toEqual(['completed:null']);
    // and B's transaction cannot read A's Contact tags at all
    expect(await codesOf(B, ca.id)).toEqual([]);
  });
});

describe('the Contact is found from a Contact, an Inquiry or a booking run', () => {
  it("an Inquiry run tags the Inquiry's Contact", async () => {
    const w = await world('Inquiry run');
    const d = await define(w, 'from_inquiry');
    const c = await newContact(w, undefined, false);
    const other = await newContact(w, undefined, false);
    const inq = await inquiryFor(w, c.id);
    expect(await direct(w, 'inquiry', inq, { op: 'add', tag_id: d.id })).toBeUndefined();
    expect(await codesOf(w, c.id)).toEqual(['from_inquiry']);
    expect(await codesOf(w, other.id)).toEqual([]);
    expect(emitted.at(-1)).toMatchObject({ type: 'contact.tags_changed', entityId: c.id, entityVersion: 2 });
  });

  it('a real run started by inquiry.created tags the Inquiry Contact', async () => {
    const w = await world('Inquiry real run');
    const d = await define(w, 'from_inquiry_run');
    await publish(w, 'inquiry.created', onContact(tagStep('add', d.id)));
    const c = await newContact(w, undefined, false);
    const inq = await run(w.tn, (tx) =>
      createInquiry(
        { ...(contactCtx(tx, false) as InquiryCtx), bus },
        { contactId: c.id, locationId: w.tn.locationIds[0] as string },
      ),
    );
    await drain();
    expect(await runsOf(w, inq.id)).toEqual(['completed:null']);
    expect(await codesOf(w, c.id)).toEqual(['from_inquiry_run']);
  });

  it('an Inquiry that is gone fails loudly instead of "nothing to do"', async () => {
    const w = await world('Inquiry gone');
    const d = await define(w, 'gone_inquiry');
    await expect(direct(w, 'inquiry', uuidv7(), { op: 'add', tag_id: d.id })).rejects.toThrow(
      'inquiry_not_found',
    );
  });

  it('a record with no Contact (a Task) fails loudly', async () => {
    const w = await world('Task run');
    const d = await define(w, 'task_tag');
    await expect(direct(w, 'task', uuidv7(), { op: 'add', tag_id: d.id })).rejects.toThrow(
      'tag_or_list_unsupported_record',
    );
  });

  it('a booking run tags every booked attendee, once each; running it again changes and emits nothing', async () => {
    const w = await world('Booking run');
    const d = await define(w, 'family_tag');
    const [a, b, outsider] = [await newContact(w), await newContact(w), await newContact(w)];
    const booking = await book(w, [a.id, b.id]);
    const before = emitted.length;
    expect(await direct(w, 'booking', booking, { op: 'add', tag_id: d.id })).toBeUndefined();
    expect(await codesOf(w, a.id)).toEqual(['family_tag']);
    expect(await codesOf(w, b.id)).toEqual(['family_tag']);
    expect(await codesOf(w, outsider.id)).toEqual([]);
    expect(
      emitted
        .slice(before)
        .map((e) => e.entityId)
        .sort(),
    ).toEqual([a.id, b.id].sort());
    // the same step again: both already carry it
    const after = emitted.length;
    expect(await direct(w, 'booking', booking, { op: 'add', tag_id: d.id })).toBeUndefined();
    expect(emitted).toHaveLength(after);
    // and remove clears both
    await direct(w, 'booking', booking, { op: 'remove', tag_id: d.id });
    expect(await codesOf(w, a.id)).toEqual([]);
    expect(await codesOf(w, b.id)).toEqual([]);
  });

  it('a booking run reaches only booked and confirmed attendees, not one who cancelled or did not come', async () => {
    const w = await world('Booking statuses');
    const d = await define(w, 'status_tag');
    const people = [await newContact(w), await newContact(w), await newContact(w), await newContact(w)];
    const booking = await book(
      w,
      people.map((p) => p.id),
    );
    const pg = await root();
    for (const [person, status] of [
      [people[1], 'confirmed'],
      [people[2], 'cancelled'],
      [people[3], 'no_show'],
    ] as const)
      await pg.query(
        'update platform.booking_attendee set status = $1 where booking_id = $2 and contact_id = $3',
        [status, booking, person?.id],
      );
    expect(await direct(w, 'booking', booking, { op: 'add', tag_id: d.id })).toBeUndefined();
    expect(await codesOf(w, (people[0] as { id: string }).id)).toEqual(['status_tag']);
    expect(await codesOf(w, (people[1] as { id: string }).id)).toEqual(['status_tag']);
    expect(await codesOf(w, (people[2] as { id: string }).id)).toEqual([]);
    expect(await codesOf(w, (people[3] as { id: string }).id)).toEqual([]);
  });

  it('a booking where one attendee is held: the other is tagged and the step is not stopped; where all are, it stops contact_unavailable', async () => {
    const w = await world('Booking held');
    const d = await define(w, 'mixed');
    const [free, held, held2] = [await newContact(w), await newContact(w), await newContact(w)];
    for (const c of [held, held2])
      await run(w.tn, (tx) =>
        placeContactHold(contactCtx(tx, false), c.id, { reason: 'dispute', reviewOn: '2027-06-01' }),
      );
    const mixed = await book(w, [free.id, held.id]);
    expect(await direct(w, 'booking', mixed, { op: 'add', tag_id: d.id })).toBeUndefined();
    expect(await codesOf(w, free.id)).toEqual(['mixed']);
    expect(await codesOf(w, held.id)).toEqual([]);
    const allHeld = await book(w, [held.id, held2.id]);
    expect(await direct(w, 'booking', allHeld, { op: 'add', tag_id: d.id })).toEqual({
      stopped: 'contact_unavailable',
    });
  });

  it('stops with a code for a retired tag (add), an unknown tag, and a merged Contact; remove of a retired tag works', async () => {
    const w = await world('Direct stops');
    const old = await define(w, 'direct_old');
    const live = await define(w, 'direct_live');
    const c = await newContact(w, undefined, false);
    const loser = await newContact(w, undefined, false);
    await tag(w, c.id, old.id);
    await retire(w, old.id);
    expect(await direct(w, 'contact', c.id, { op: 'add', tag_id: old.id })).toEqual({
      stopped: 'tag_retired',
    });
    expect(await direct(w, 'contact', c.id, { op: 'add', tag_id: uuidv7() })).toEqual({
      stopped: 'tag_unknown',
    });
    expect(await direct(w, 'contact', c.id, { op: 'remove', tag_id: old.id })).toBeUndefined();
    expect(await codesOf(w, c.id)).toEqual([]);
    const p = await run(w.tn, (tx) =>
      proposeMerge(contactCtx(tx, false), { loserId: loser.id, survivorId: c.id }),
    );
    await run(w.tn, (tx) => confirmMerge(contactCtx(tx, false), p.id));
    expect(await direct(w, 'contact', loser.id, { op: 'add', tag_id: live.id })).toEqual({
      stopped: 'contact_unavailable',
    });
    // an erased one, too
    const gone = await newContact(w, undefined, false);
    await run(w.tn, (tx) =>
      eraseContact(contactCtx(tx, false), gone.id, { keys: fpKeys, grants: ERASE_GRANTS }),
    );
    expect(await direct(w, 'contact', gone.id, { op: 'add', tag_id: live.id })).toEqual({
      stopped: 'contact_unavailable',
    });
  });

  it('a step that got past publish with bad params fails loudly, and a Contact at the 50-tag cap fails loudly with the plan limit', async () => {
    const w = await world('Direct loud');
    const c = await newContact(w, undefined, false);
    await expect(direct(w, 'contact', c.id, { op: 'toggle', tag_id: uuidv7() })).rejects.toThrow(
      'tag_or_list_bad_params',
    );
    await expect(direct(w, 'contact', c.id, { op: 'add', tag_id: 'vip' })).rejects.toThrow(
      'tag_or_list_bad_params',
    );
    await run(w.tn, async (tx) => {
      for (let i = 0; i < 50; i++) {
        const d = await createTagDefinition(tagCtx(tx), { code: `full_${i}`, label: `Full ${i}` });
        await addContactTag(tagCtx(tx), c.id, d.id);
      }
    });
    const extra = await define(w, 'one_more');
    const err = await direct(w, 'contact', c.id, { op: 'add', tag_id: extra.id }).catch((e) => e);
    expect(err).toBeInstanceOf(ProblemError);
    expect((err as ProblemError).code).toBe('plan_limit_reached');
    expect(PLANS.plan1.tags_per_contact).toBe(50);
    expect(await run(w.tn, async (tx) => (await tagsOfContact(tx, c.id)).length)).toBe(50);
  });

  it("isolation: another tenant's tag id stops the step as an unknown tag and writes nothing anywhere; B's own tag works", async () => {
    const A = await world('Direct iso A');
    const B = await world('Direct iso B');
    const aTag = await define(A, 'iso_direct_a');
    const bTag = await define(B, 'iso_direct_b');
    const ca = await newContact(A, undefined, false);
    const cb = await newContact(B, undefined, false);
    expect(await direct(B, 'contact', cb.id, { op: 'add', tag_id: aTag.id })).toEqual({
      stopped: 'tag_unknown',
    });
    expect(await direct(B, 'contact', cb.id, { op: 'remove', tag_id: aTag.id })).toEqual({
      stopped: 'tag_unknown',
    });
    // A's Contact id inside B's transaction is a Contact that is not there: "contact_unavailable", and nothing changes
    expect(await direct(B, 'contact', ca.id, { op: 'add', tag_id: bTag.id })).toEqual({
      stopped: 'contact_unavailable',
    });
    expect(await codesOf(A, ca.id)).toEqual([]);
    expect(await codesOf(B, cb.id)).toEqual([]);
    expect(await direct(B, 'contact', cb.id, { op: 'add', tag_id: bTag.id })).toBeUndefined();
    expect(await codesOf(B, cb.id)).toEqual(['iso_direct_b']);
  });
});

// ---- the condition ---------------------------------------------------------------------------------------------------
describe('the contact_tag condition in a run: true, false, and blocked when the tag is gone', () => {
  it('true goes on to the action; false ends the run condition_false and the action never runs', async () => {
    const w = await world('Cond');
    const gate = await define(w, 'gate_tag');
    const mark = await define(w, 'mark_tag');
    const mark2 = await define(w, 'mark_two');
    await publish(w, 'contact.created', onContact(cond(gate.id, true), tagStep('add', mark.id)));
    await publish(w, 'contact.created', onContact(cond(gate.id, false), tagStep('add', mark2.id)));
    const has = await newContact(w);
    const lacks = await newContact(w);
    await tag(w, has.id, gate.id);
    await drain();
    // carries the gate tag: the first workflow (has: true) marks it, the second (has: false) ends
    expect(await codesOf(w, has.id)).toEqual(['gate_tag', 'mark_tag']);
    expect((await runsOf(w, has.id)).sort()).toEqual(['completed:null', 'exited:condition_false']);
    // lacks it: the first ends, the second (has: false) marks it
    expect(await codesOf(w, lacks.id)).toEqual(['mark_two']);
    expect((await runsOf(w, lacks.id)).sort()).toEqual(['completed:null', 'exited:condition_false']);
  });

  it('a tag retired or deleted after publish BLOCKS the run (blocked_unknown_tag): it is never read as "does not carry it"', async () => {
    const w = await world('Cond blocked');
    const retiring = await define(w, 'will_retire');
    const deleting = await define(w, 'will_vanish');
    const mark = await define(w, 'blocked_mark');
    // "has: false" is the dangerous one: a guess of "no" would run it for exactly the people it was meant to spare
    await publish(w, 'contact.created', onContact(cond(retiring.id, false), tagStep('add', mark.id)));
    await publish(
      w,
      'contact.created',
      onContact(cond(deleting.id, false, 'if2'), tagStep('add', mark.id, 'tag2')),
    );
    const c = await newContact(w);
    await tag(w, c.id, retiring.id);
    await retire(w, retiring.id);
    await deleteDefinition(deleting.id).catch(() => undefined); // none carries it, so the owner may delete the row
    await drain();
    expect((await runsOf(w, c.id)).sort()).toEqual([
      'blocked:blocked_unknown_tag',
      'blocked:blocked_unknown_tag',
    ]);
    expect(await codesOf(w, c.id)).toEqual(['will_retire']); // the action did not run
    // each block is on the audit trail with its reason and step, codes only
    const blocks = await run(
      w.tn,
      async (tx) =>
        (
          await sql<{ actor_type: string; data: Record<string, unknown> }>`
          select actor_type, data from platform.audit_log where action = 'workflow.run_blocked'`.execute(
            tx.db,
          )
        ).rows,
    );
    expect(blocks).toHaveLength(2);
    expect(
      blocks.every((b) => b.actor_type === 'automation' && b.data.reason === 'blocked_unknown_tag'),
    ).toBe(true);
    expect(blocks.map((b) => b.data.step).sort()).toEqual(['if', 'if2']);
    expect(
      logLines.some((l) => l.includes('automation.run_blocked') && l.includes('blocked_unknown_tag')),
    ).toBe(true);
  });

  it('publish refuses a condition on a retired tag, on a tag that is not there, and on another tenant tag, all with the same answer', async () => {
    const A = await world('Cond publish A');
    const B = await world('Cond publish B');
    const live = await define(B, 'cond_live');
    const old = await define(B, 'cond_old');
    const aTag = await define(A, 'cond_a');
    await retire(B, old.id);
    const mark = await define(B, 'cond_mark');
    const withIf = (id: string) => onContact(cond(id, true), tagStep('add', mark.id));
    expect(await refusal(publish(B, 'contact.created', withIf(live.id)))).toBe('accepted');
    const unknown = await refusal(publish(B, 'contact.created', withIf(uuidv7())));
    expect(unknown).toBe('bad_request:steps.condition:unknown_tag');
    expect(await refusal(publish(B, 'contact.created', withIf(old.id)))).toBe(unknown); // never says which
    expect(await refusal(publish(B, 'contact.created', withIf(aTag.id)))).toBe(unknown);
  });

  it('publish refuses the condition on a record that reaches no Contact, and a malformed condition', async () => {
    const w = await world('Cond shape');
    const d = await define(w, 'shape_tag');
    const plain = { id: 'plain', type: 'action' as const, action: 'assign' as const };
    // control: the same trigger accepts a step with no tag condition ...
    expect(await refusal(publish(w, 'm610tags.task_event', onContact(plain)))).toBe('accepted');
    // ... and refuses the tag condition, because a Task reaches no Contact
    expect(await refusal(publish(w, 'm610tags.task_event', onContact(cond(d.id, true), plain)))).toBe(
      'bad_request:steps.condition:not_available',
    );
    for (const trigger of ['contact.created', 'inquiry.created', 'booking.created'])
      expect(
        await refusal(publish(w, trigger, onContact(cond(d.id, true), tagStep('add', d.id)))),
        trigger,
      ).toBe('accepted');
    const shape = (s: Record<string, unknown>) =>
      refusal(
        Promise.resolve().then(() =>
          validateDefinition(onContact(s as never), 'contact.created', automation),
        ),
      );
    expect(await shape({ id: 'c', type: 'condition', kind: 'contact_tag', tag: 'vip', has: true })).not.toBe(
      'accepted',
    ); // a label
    expect(await shape({ id: 'c', type: 'condition', kind: 'contact_tag', tag: d.id, has: 'yes' })).not.toBe(
      'accepted',
    );
    expect(await shape({ id: 'c', type: 'condition', kind: 'contact_tag', tag: d.id })).not.toBe('accepted');
    expect(
      await shape({ id: 'c', type: 'condition', kind: 'contact_tag', tag: d.id, has: true, extra: 1 }),
    ).not.toBe('accepted');
  });
});

describe('the contact_tag condition on its own: what each record type answers, and what fails closed', () => {
  const ask = (w: World, entityType: string, entityId: string, tagId: string, port = true) =>
    run(w.tn, (tx) =>
      evaluateCondition(
        tx,
        { id: 'c', type: 'condition', kind: 'contact_tag', tag: tagId, has: true },
        { entityType, entityId },
        {
          clock,
          locationId: async () => null,
          ...(port
            ? {
                contactTags: automation.contactTags() as NonNullable<
                  ReturnType<typeof automation.contactTags>
                >,
              }
            : {}),
        },
      ),
    );

  it('a Contact: true when it carries the tag, false when it does not, and the same for has: false', async () => {
    const w = await world('Cond contact');
    const d = await define(w, 'cc_tag');
    const has = await newContact(w, undefined, false);
    const lacks = await newContact(w, undefined, false);
    await tag(w, has.id, d.id);
    expect(await ask(w, 'contact', has.id, d.id)).toBe('true');
    expect(await ask(w, 'contact', lacks.id, d.id)).toBe('false');
    const neg = (id: string) =>
      run(w.tn, (tx) =>
        evaluateCondition(
          tx,
          { id: 'c', type: 'condition', kind: 'contact_tag', tag: d.id, has: false },
          { entityType: 'contact', entityId: id },
          { clock, locationId: async () => null, contactTags: automation.contactTags() as never },
        ),
      );
    expect(await neg(has.id)).toBe('false');
    expect(await neg(lacks.id)).toBe('true');
  });

  it('an Inquiry answers for its Contact; a booking only when every attendee agrees', async () => {
    const w = await world('Cond record types');
    const d = await define(w, 'rt_tag');
    const [a, b, c] = [
      await newContact(w, undefined, false),
      await newContact(w, undefined, false),
      await newContact(w, undefined, false),
    ];
    await tag(w, a.id, d.id);
    await tag(w, b.id, d.id);
    const inq = await inquiryFor(w, a.id);
    expect(await ask(w, 'inquiry', inq, d.id)).toBe('true');
    expect(await ask(w, 'inquiry', await inquiryFor(w, c.id), d.id)).toBe('false');
    expect(await ask(w, 'booking', await book(w, [a.id, b.id]), d.id)).toBe('true'); // both carry it
    expect(await ask(w, 'booking', await book(w, [c.id]), d.id)).toBe('false'); // none does
    // one carries it and one does not: there is no single answer, so the run is blocked, not guessed
    expect(await ask(w, 'booking', await book(w, [a.id, c.id]), d.id)).toEqual({
      blocked: 'blocked_no_contact',
    });
  });

  it('fails closed: no port, a missing or retired tag, an unknown record, a record type with no Contact, a merged and an erased Contact', async () => {
    const w = await world('Cond closed');
    const d = await define(w, 'closed_tag');
    const old = await define(w, 'closed_old');
    const c = await newContact(w, undefined, false);
    await tag(w, c.id, d.id);
    await tag(w, c.id, old.id);
    await retire(w, old.id);
    expect(await ask(w, 'contact', c.id, d.id, false)).toEqual({ blocked: 'blocked_unknown_tag' }); // no port wired
    expect(await ask(w, 'contact', c.id, uuidv7())).toEqual({ blocked: 'blocked_unknown_tag' });
    expect(await ask(w, 'contact', c.id, old.id)).toEqual({ blocked: 'blocked_unknown_tag' }); // retired = gone, even if carried
    expect(await ask(w, 'contact', uuidv7(), d.id)).toEqual({ blocked: 'blocked_no_contact' }); // no such Contact
    expect(await ask(w, 'inquiry', uuidv7(), d.id)).toEqual({ blocked: 'blocked_no_contact' });
    expect(await ask(w, 'task', uuidv7(), d.id)).toEqual({ blocked: 'blocked_no_contact' });
    const loser = await newContact(w, undefined, false);
    await tag(w, loser.id, d.id);
    const p = await run(w.tn, (tx) =>
      proposeMerge(contactCtx(tx, false), { loserId: loser.id, survivorId: c.id }),
    );
    await run(w.tn, (tx) => confirmMerge(contactCtx(tx, false), p.id));
    expect(await ask(w, 'contact', loser.id, d.id)).toEqual({ blocked: 'blocked_no_contact' }); // merged: not "no tags"
    const gone = await newContact(w, undefined, false);
    await tag(w, gone.id, d.id);
    await run(w.tn, (tx) =>
      eraseContact(contactCtx(tx, false), gone.id, { keys: fpKeys, grants: ERASE_GRANTS }),
    );
    expect(await ask(w, 'contact', gone.id, d.id)).toEqual({ blocked: 'blocked_record_gone' });
  });

  it("isolation: tenant A's tag id is an unknown tag in B (blocked), and B's own tag answers true", async () => {
    const A = await world('Cond iso A');
    const B = await world('Cond iso B');
    const aTag = await define(A, 'ci_a');
    const bTag = await define(B, 'ci_b');
    const ca = await newContact(A, undefined, false);
    const cb = await newContact(B, undefined, false);
    await tag(A, ca.id, aTag.id);
    await tag(B, cb.id, bTag.id);
    expect(await ask(B, 'contact', cb.id, aTag.id)).toEqual({ blocked: 'blocked_unknown_tag' });
    expect(await ask(B, 'contact', ca.id, bTag.id)).toEqual({ blocked: 'blocked_no_contact' }); // A's Contact is not there
    expect(await ask(B, 'contact', cb.id, bTag.id)).toBe('true');
    expect(await ask(A, 'contact', ca.id, aTag.id)).toBe('true');
  });
});
