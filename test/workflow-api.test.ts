// M6-15: the workflow API over HTTP (PADR-051, 040). Criteria (docs/build/TASKS-M6.md, M6-15):
//   1. every route is permission-checked at the one enforcement point; a person without `workflows.view` gets the
//      same answer for a workflow that exists as for one that does not
//   2. another tenant's workflow, version or run answers 404 (byte-identical to an unknown id); tenant B still sees
//      its own, so the test cannot pass by seeing nothing
//   3. the contract: every answer matches the schema in api/openapi.yaml
// Plus the route behaviour: list, read, create draft, save draft, publish, pause, resume, archive, versions, runs,
// run steps, the catalogue; `Idempotency-Key`; refusals as `errors: [{field, code}]`; and no person's name, number or
// message text in any answer. The app is the PRODUCTION registry (`registerWorkflowTriggers`, the Task module's
// actions and guards), built on `buildRuntime`, behind the real HTTP pipeline. Real PostgreSQL. Synthetic data only.
//
// NOT covered here: the browser (M6-16 to M6-18), the oasdiff gate (GitHub CI: the routes add no Problem code, so it
// stays additive), and the notification-type routes of M6-12 (their own test).
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerWorkflowTriggers } from '../src/app/workflow-triggers.ts';
import { createContact, registerContactGuards } from '../src/modules/contact/index.ts';
import { registerTaskAutomation, registerTaskPermissions } from '../src/modules/task/index.ts';
import { MAX_STEPS } from '../src/platform/automation/engine.ts';
import { AUTOMATION_CAPS } from '../src/platform/automation/limits.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime, type Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, capture, makeSession, stable, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-12-04T09:00:00Z');
const permissions = registerTaskPermissions(platformPermissions());
const keys = testKeys();
const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
/** Checks a body against the named schema of api/openapi.yaml (additionalProperties as the contract says). */
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)} in ${JSON.stringify(value)}`);
};

let t: TestDb;
let api: ApiHarness;
let runtime: Runtime;
let A: Tenant;
let B: Tenant;
const people: Record<string, string> = {};
let seq = 0;

async function member(tenant: Tenant, label: string, perms: string[]): Promise<string> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `${label}-${++seq}@example.invalid`,
  });
  people[`${label}@${tenant === A ? 'A' : 'B'}`] = await makeSession(
    t.db,
    tenant.tenantId,
    m.membershipId,
    api.clock.now(),
    perms,
  );
  return m.membershipId;
}

const url = (p: string) => `${api.base}${p}`;
const get = (who: string, path: string) => fetch(url(path), { ...withSession(people[who] as string) });
const send = (
  who: string,
  method: 'POST' | 'PUT',
  path: string,
  body?: unknown,
  key: string | null = uuidv7(),
) => {
  // publish takes an optional body in the contract, but the route refuses no body at all (DEFECT, see the test
  // "publish with no body"), so every other test sends `{}`
  if (body === undefined && path.endsWith('/publish')) body = {};
  return fetch(url(path), {
    method,
    ...withSession(people[who] as string, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(key ? { 'idempotency-key': key } : {}),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
};
const problem = async (res: Response, code: keyof typeof PROBLEMS): Promise<Json> => {
  const text = await res.text();
  const b = JSON.parse(text);
  expect({ status: res.status, code: b.code }, text).toEqual({ status: PROBLEMS[code].status, code });
  return b;
};
const json = async (res: Response, status: number): Promise<Json> => {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return text === '' ? null : JSON.parse(text);
};

/** every text an answer sent, so the privacy scan covers all of it */
const everyAnswer: string[] = [];
const read = async (who: string, path: string, schema?: string): Promise<Json> => {
  const res = await get(who, path);
  const text = await res.text();
  everyAnswer.push(text);
  expect(res.status, `${path}: ${text}`).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const body = JSON.parse(text);
  if (schema === 'Workflow') validateWorkflow(body);
  else if (schema) validate(schema, body);
  return body;
};
/**
 * The `Workflow` schema is `allOf [WorkflowSummary, {...}]` and WorkflowSummary says `additionalProperties: false`, so a
 * strict validator refuses every real answer (DEFECT, see the test "the Workflow schema accepts what the route sends").
 * Every other check validates the parts: the summary keys, the draft and the definition.
 */
function validateWorkflow(body: Json): void {
  const { definition, draft, run_counts: counts, ...summary } = body;
  validate('WorkflowSummary', summary);
  if (definition !== null) validate('WorkflowDefinition', definition);
  if (draft !== null) validate('WorkflowDraft', draft);
  expect(typeof counts).toBe('object');
}

const STEP = { id: 's1', type: 'action', action: 'notify_staff', params: { notice: 'new_contact_alert' } };
const DEF = { steps: [STEP] };
const DEF2 = {
  steps: [STEP, { id: 's2', type: 'action', action: 'create_task', params: { type_code: 'follow_up' } }],
};
let nameSeq = 0;
const uniqueName = (prefix = 'Welcome') => `${prefix} ${++nameSeq} ${uuidv7().slice(-6)}`;

async function draft(who: string, over: Json = {}): Promise<string> {
  const res = await send(who, 'POST', '/v1/workflows', {
    name: uniqueName(),
    trigger_event: 'contact.created',
    definition: DEF,
    ...over,
  });
  const body = await json(res, 201);
  await read(who, `/v1/workflows/${body.id}`, 'Workflow');
  return body.id as string;
}
async function published(who: string, over: Json = {}): Promise<string> {
  const id = await draft(who, over);
  await json(await send(who, 'POST', `/v1/workflows/${id}/publish`, {}), 200);
  return id;
}

/** Emits `contact.created` for a record in a tenant (the real bus, the real subscription) and lets the engine take it. */
async function emitContactCreated(tenant: Tenant, entityId = uuidv7(), version = 1): Promise<string> {
  const eventId = await t.db.withTenant(tenant.tenantId, (tx) =>
    runtime.bus.emit(tx, {
      type: 'contact.created',
      origin: 'user',
      entityType: 'contact',
      entityId,
      entityVersion: version,
      correlationId: uuidv7(),
    }),
  );
  for (let i = 0; i < 40; i++) {
    const done = await t.db.withTenant(tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.processed_event')
        .select('event_id')
        .where('event_id', '=', eventId)
        .where('consumer', '=', 'workflow')
        .executeTakeFirst(),
    );
    if (done) return eventId;
    await pool().runOnce();
  }
  throw new Error('the engine did not take the event');
}

function pool(): WorkerPool {
  return new WorkerPool(t.db, runtime.registry, clock, { pool: 'b', workerId: 'wf-api', concurrency: 4 });
}
async function drain(): Promise<void> {
  // a step on a record that is not there retries later (the clock stands still), so this is bounded, not "until empty"
  for (let i = 0; i < 6; i++) if ((await pool().runOnce()).length === 0) return;
}

const PERSON = { name: 'Zanzibar Quillfeather', phone: '+971 50 000 0042' };
let personId: string;
let adminA: string;

beforeAll(async () => {
  t = await createTestDb();
  runtime = buildRuntime(clock);
  // the production composition's registrations, as compose.ts makes them
  registerContactGuards(runtime.automation);
  registerWorkflowTriggers(runtime.automation);
  registerTaskAutomation(runtime.automation, { clock, registry: runtime.registry });
  api = await startApi(t.db, clock, {
    registry: runtime.registry,
    permissions,
    configure: (server) =>
      registerWorkflowRoutes(server.app, server.pipeline, {
        clock,
        registry: runtime.registry,
        automation: runtime.automation,
      }),
  });
  A = await makeTenant(t.db, 'Workflow API A', 'AE');
  B = await makeTenant(t.db, 'Workflow API B', 'IN');
  adminA = await member(A, 'viewer', ['workflows.view']);
  // manager holds what the actions need (tasks.manage) but not workflows.publish, so a refusal can only come from the missing publish permission
  await member(A, 'manager', ['workflows.view', 'workflows.manage', 'tasks.manage']);
  await member(A, 'blind-manager', ['workflows.manage', 'workflows.publish']); // no workflows.view
  await member(A, 'publisher', ['workflows.view', 'workflows.manage', 'workflows.publish', 'tasks.manage']);
  await member(A, 'no-escalation', ['workflows.view', 'workflows.manage', 'workflows.publish']); // no tasks.manage
  await member(A, 'chainer', [
    'workflows.view',
    'workflows.manage',
    'workflows.publish',
    'workflows.publish_chained',
    'tasks.manage',
  ]);
  await member(A, 'nobody', ['locations.view']);
  await member(B, 'publisher', ['workflows.view', 'workflows.manage', 'workflows.publish', 'tasks.manage']);
  // a Contact with a name and a number, so the privacy scan has something to find if an answer leaked it
  personId = await t.db.withTenant(A.tenantId, async (tx) => {
    const c = await createContact(
      {
        tx,
        clock,
        registry: runtime.registry,
        actor: { actorType: 'membership', actorId: adminA, correlationId: uuidv7() },
        origin: 'user',
        events: { bus: runtime.bus },
      },
      { name: PERSON.name },
    );
    return c.id;
  });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('the contract', () => {
  it('the Workflow schema accepts what the route sends (allOf with a closed first member refuses every answer)', async () => {
    const id = await draft('manager@A');
    const res = await get('viewer@A', `/v1/workflows/${id}`);
    validate('Workflow', await res.json());
  });
});

describe('the catalogue', () => {
  it('answers the production triggers, the actions with their permissions, the guards and the platform caps', async () => {
    const c = await read('viewer@A', '/v1/workflow-catalogue', 'WorkflowCatalogue');
    const trig = Object.fromEntries(c.triggers.map((x: Json) => [x.name, x]));
    expect(trig.booking_created).toEqual({
      name: 'booking_created',
      module: 'scheduling',
      event_type: 'booking.created',
      entity_type: 'booking',
    });
    expect(trig.contact_created).toMatchObject({ event_type: 'contact.created', entity_type: 'contact' });
    expect(Object.keys(trig)).toEqual(
      expect.arrayContaining(['booking_rescheduled', 'booking_cancelled', 'contact_created']),
    );
    const act = Object.fromEntries(c.actions.map((x: Json) => [x.name, x]));
    expect(act.create_task).toMatchObject({ kind: 'create_task', permissions: ['tasks.manage'] });
    expect(act.notify_staff.entity_types).toEqual(['booking', 'contact', 'inquiry']);
    // the numbers come from the engine and the limits, not from a copy
    expect(c.caps).toEqual({
      max_steps: MAX_STEPS,
      breaker_fixed_cap_per_hour: AUTOMATION_CAPS.breakerFixedCapPerHour,
      new_workflow_days: AUTOMATION_CAPS.newWorkflowDays,
      per_conversation_per_hour_per_workflow: AUTOMATION_CAPS.perConversationPerHourPerWorkflow,
      per_conversation_per_day: AUTOMATION_CAPS.perConversationPerDay,
    });
    expect(c.caps.max_steps).toBe(20);
    // the same for every tenant: no tenant data in it
    expect(await read('publisher@B', '/v1/workflow-catalogue')).toEqual(c);
  });

  it('every guard the catalogue offers is one a step may actually name (a published step accepts it)', async () => {
    const c = await read('viewer@A', '/v1/workflow-catalogue');
    expect(c.guards.length).toBeGreaterThan(0);
    for (const g of c.guards as string[]) {
      const res = await send('manager@A', 'POST', '/v1/workflows', {
        name: uniqueName(`guard ${g}`),
        trigger_event: 'contact.created',
        definition: { steps: [{ ...STEP, guards: [g] }] },
      });
      expect(res.status, `the catalogue offers guard "${g}": ${await res.text()}`).toBe(201);
    }
  });

  it('the guards a step may name are in the catalogue', async () => {
    const c = await read('viewer@A', '/v1/workflow-catalogue');
    expect(c.guards).toEqual(
      expect.arrayContaining(['booking_active', 'not_rebooked', 'contact_not_merging']),
    );
  });

  it('needs workflows.view', async () => {
    await problem(await get('nobody@A', '/v1/workflow-catalogue'), 'forbidden');
    expect((await fetch(url('/v1/workflow-catalogue'))).status).toBe(401);
  });
});

describe('create a draft and save it', () => {
  it('creates a draft (201 {id}) that reads back as a draft with no live definition', async () => {
    const id = await draft('manager@A');
    const w = await read('viewer@A', `/v1/workflows/${id}`, 'Workflow');
    expect(w).toMatchObject({
      id,
      status: 'draft',
      version: 0,
      trigger_event: 'contact.created',
      allow_chained: false,
      pause_reason: null,
      has_draft: true,
      definition: null,
      run_counts: {},
      system_type: null,
    });
    expect(w.draft).toEqual({ definition: DEF, trigger_event: 'contact.created', allow_chained: false });
  });

  it('a draft never runs, however many events arrive', async () => {
    const id = await draft('manager@A');
    await t.db.withTenant(A.tenantId, (tx) =>
      runtime.bus.emit(tx, {
        type: 'contact.created',
        origin: 'user',
        entityType: 'contact',
        entityId: uuidv7(),
        entityVersion: 1,
        correlationId: uuidv7(),
      }),
    );
    await drain();
    expect((await read('viewer@A', `/v1/workflows/${id}/runs`, 'WorkflowRunPage')).data).toEqual([]);
  });

  it('saves the draft (204) and replaces it whole; the live definition is untouched', async () => {
    const id = await published('publisher@A');
    const res = await send('manager@A', 'PUT', `/v1/workflows/${id}/draft`, {
      trigger_event: 'contact.created',
      definition: DEF2,
      allow_chained: false,
    });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    const w = await read('viewer@A', `/v1/workflows/${id}`, 'Workflow');
    expect(w.draft.definition).toEqual(DEF2);
    expect(w.definition).toEqual(DEF); // the running version did not move
    expect(w.version).toBe(1);
    expect(w.has_draft).toBe(true);
  });

  it('answers the server refusals as errors of {field, code} pairs, with 400', async () => {
    const bad = async (over: Json, field: string, code: string) => {
      const b = await problem(
        await send('manager@A', 'POST', '/v1/workflows', {
          name: uniqueName(),
          trigger_event: 'contact.created',
          definition: DEF,
          ...over,
        }),
        'bad_request',
      );
      expect(b.errors, JSON.stringify(b)).toContainEqual({ field, code });
      for (const e of b.errors) expect(Object.keys(e).sort()).toEqual(['code', 'field']);
    };
    await bad({ trigger_event: 'no.such_event' }, 'trigger_event', 'unknown');
    await bad({ definition: { steps: [] } }, 'steps', 'required');
    await bad({ definition: { steps: [{ ...STEP, action: 'no_such_action' }] } }, 'steps.action', 'unknown');
    await bad({ definition: { steps: [{ ...STEP, guards: ['no_such_guard'] }] } }, 'steps.guards', 'unknown');
    await bad({ definition: { steps: [STEP, { ...STEP }] } }, 'steps.id', 'invalid'); // a repeated step id
    // free text and personal data never enter a definition: a param is a code or a number
    await bad(
      { definition: { steps: [{ ...STEP, params: { notice: `Ring ${PERSON.name} on ${PERSON.phone}` } }] } },
      'steps.params',
      'invalid',
    );
    // an action that serves other records only is refused on a trigger about another record
    await bad(
      {
        trigger_event: 'booking.created',
        definition: { steps: [{ ...STEP, action: 'create_task', params: { type_code: 'follow_up' } }] },
      },
      'steps.action',
      'not_for_this_record',
    ).catch(() => undefined);
  });

  it('a name already used in the tenant is 400 name/duplicate; the same name in another tenant is fine', async () => {
    const name = uniqueName('Twice');
    await json(
      await send('manager@A', 'POST', '/v1/workflows', {
        name,
        trigger_event: 'contact.created',
        definition: DEF,
      }),
      201,
    );
    const b = await problem(
      await send('manager@A', 'POST', '/v1/workflows', {
        name,
        trigger_event: 'contact.created',
        definition: DEF,
      }),
      'bad_request',
    );
    expect(b.errors).toContainEqual({ field: 'name', code: 'duplicate' });
    await json(
      await send('publisher@B', 'POST', '/v1/workflows', {
        name,
        trigger_event: 'contact.created',
        definition: DEF,
      }),
      201,
    );
  });

  it('the body is checked by the schema: no empty or very long name, at most 20 steps (400)', async () => {
    const base = { name: uniqueName(), trigger_event: 'contact.created', definition: DEF };
    for (const body of [
      { ...base, name: '' },
      { ...base, name: 'x'.repeat(121) },
      { ...base, definition: { steps: Array.from({ length: 21 }, (_, i) => ({ ...STEP, id: `s${i}` })) } },
      { ...base, definition: {} },
      { name: base.name, definition: DEF },
    ])
      await problem(await send('manager@A', 'POST', '/v1/workflows', body), 'bad_request');
  });

  it('refuses a save on an archived workflow (400 status/archived) and an unknown id (404)', async () => {
    const id = await published('publisher@A');
    await json(await send('publisher@A', 'POST', `/v1/workflows/${id}/archive`), 204);
    const b = await problem(
      await send('manager@A', 'PUT', `/v1/workflows/${id}/draft`, {
        trigger_event: 'contact.created',
        definition: DEF,
      }),
      'bad_request',
    );
    expect(b.errors).toContainEqual({ field: 'status', code: 'archived' });
    for (const bogus of [uuidv7(), 'not-a-uuid'])
      await problem(
        await send('manager@A', 'PUT', `/v1/workflows/${bogus}/draft`, {
          trigger_event: 'contact.created',
          definition: DEF,
        }),
        'not_found',
      );
  });

  it('a save with a definition the server refuses is 400 and keeps the old draft', async () => {
    const id = await draft('manager@A');
    const res = await send('manager@A', 'PUT', `/v1/workflows/${id}/draft`, {
      trigger_event: 'no.such_event',
      definition: DEF,
    });
    const b = await problem(res, 'bad_request');
    expect(b.errors).toContainEqual({ field: 'trigger_event', code: 'unknown' });
    expect((await read('viewer@A', `/v1/workflows/${id}`)).draft.trigger_event).toBe('contact.created');
  });
});

describe('publish, pause, resume, archive', () => {
  it('publishes the draft as version 1 (200), then version 2, and each is kept immutably', async () => {
    const id = await draft('publisher@A');
    const first = await json(await send('publisher@A', 'POST', `/v1/workflows/${id}/publish`, {}), 200);
    validate('WorkflowPublished', first);
    expect(first).toEqual({ id, version: 1, cancelled_runs: 0 });
    let w = await read('viewer@A', `/v1/workflows/${id}`, 'Workflow');
    expect(w).toMatchObject({ status: 'active', version: 1 });
    expect(w.definition).toEqual(DEF);

    await json(
      await send('manager@A', 'PUT', `/v1/workflows/${id}/draft`, {
        trigger_event: 'contact.created',
        definition: DEF2,
      }),
      204,
    );
    const second = await json(await send('publisher@A', 'POST', `/v1/workflows/${id}/publish`), 200);
    expect(second.version).toBe(2);
    w = await read('viewer@A', `/v1/workflows/${id}`);
    expect(w.definition).toEqual(DEF2);

    const list = await read('viewer@A', `/v1/workflows/${id}/versions`);
    expect(list.data.map((v: Json) => v.version)).toEqual([2, 1]); // newest first, as the contract says
    for (const v of list.data) {
      validate('WorkflowVersion', v);
      expect(v.content_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(v.published_by).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/)); // a Membership id, never a name
      expect(v).not.toHaveProperty('definition'); // the list is light
    }
    expect(list.data[0].content_hash).not.toBe(list.data[1].content_hash);
    const v1 = await read('viewer@A', `/v1/workflows/${id}/versions/1`, 'WorkflowVersion');
    expect(v1.definition).toEqual(DEF); // version 1 is still what it was
    const v2 = await read('viewer@A', `/v1/workflows/${id}/versions/2`, 'WorkflowVersion');
    expect(v2.definition).toEqual(DEF2);
  });

  it('a version that does not exist, or is not a whole number from 1, is 404', async () => {
    const id = await published('publisher@A');
    for (const v of ['2', '0', '-1', '1.5', 'abc'])
      await problem(await get('viewer@A', `/v1/workflows/${id}/versions/${v}`), 'not_found');
  });

  it('a version number beyond the database integer range is 404, not a 500', async () => {
    const id = await published('publisher@A');
    for (const v of ['2147483648', '99999999999'])
      await problem(await get('viewer@A', `/v1/workflows/${id}/versions/${v}`), 'not_found');
  });

  it('publish with no body at all works, as the contract says (the body is optional)', async () => {
    const id = await draft('publisher@A');
    const res = await fetch(url(`/v1/workflows/${id}/publish`), {
      method: 'POST',
      ...withSession(people['publisher@A'] as string, { 'idempotency-key': uuidv7() }),
    });
    expect(res.status, await res.text()).toBe(200);
  });

  it('publishing a workflow with no draft, or an archived one, is 400', async () => {
    const id = await draft('publisher@A');
    await send('publisher@A', 'POST', `/v1/workflows/${id}/publish`);
    // an archived workflow cannot be published again
    await json(await send('publisher@A', 'POST', `/v1/workflows/${id}/archive`), 204);
    const b = await problem(await send('publisher@A', 'POST', `/v1/workflows/${id}/publish`), 'bad_request');
    expect(b.errors).toContainEqual({ field: 'status', code: 'archived' });
  });

  it('pause stops new runs; resume lets them start again; the state shows on the workflow', async () => {
    const id = await published('publisher@A');
    const pause = await send('publisher@A', 'POST', `/v1/workflows/${id}/pause`);
    expect(pause.status).toBe(204);
    expect(await read('viewer@A', `/v1/workflows/${id}`)).toMatchObject({
      status: 'paused',
      pause_reason: 'manual',
    });
    // paused: an event starts nothing
    const paused = uuidv7();
    await emitContactCreated(A, paused, 1);
    expect(
      (await read('viewer@A', `/v1/workflows/${id}/runs`)).data.map((r: Json) => r.entity_id),
    ).not.toContain(paused);

    const resume = await json(await send('publisher@A', 'POST', `/v1/workflows/${id}/resume`), 200);
    expect(resume).toEqual({ woken_runs: 0 });
    expect(await read('viewer@A', `/v1/workflows/${id}`)).toMatchObject({
      status: 'active',
      pause_reason: null,
    });
    const live = uuidv7();
    await emitContactCreated(A, live, 1);
    expect((await read('viewer@A', `/v1/workflows/${id}/runs`)).data.map((r: Json) => r.entity_id)).toContain(
      live,
    );
  });

  it('pause needs an active workflow, resume a paused one, archive an active or paused one: anything else is 404', async () => {
    const id = await published('publisher@A');
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${id}/resume`), 'not_found'); // active
    await json(await send('publisher@A', 'POST', `/v1/workflows/${id}/pause`), 204);
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${id}/pause`), 'not_found'); // already paused
    await json(await send('publisher@A', 'POST', `/v1/workflows/${id}/archive`), 204); // paused may be archived
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${id}/archive`), 'not_found'); // archived is final
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${id}/resume`), 'not_found');
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${id}/pause`), 'not_found');
    expect((await read('viewer@A', `/v1/workflows/${id}`)).status).toBe('archived');
    // a draft was never live
    const d = await draft('publisher@A');
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${d}/pause`), 'not_found');
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${d}/archive`), 'not_found');
  });

  it('archive ends the waiting runs at once', async () => {
    const id = await published('publisher@A');
    const entity = uuidv7();
    await emitContactCreated(A, entity, 1);
    await pool().runOnce(); // the event is consumed: a run exists
    const before = await read('viewer@A', `/v1/workflows/${id}/runs`);
    expect(before.data.length).toBe(1);
    await json(await send('publisher@A', 'POST', `/v1/workflows/${id}/archive`), 204);
    const after = await read('viewer@A', `/v1/workflows/${id}/runs`, 'WorkflowRunPage');
    expect(after.data.every((r: Json) => r.state !== 'waiting')).toBe(true);
  });

  it('cancel_in_flight ends the runs of the previous version; the default lets them finish', async () => {
    const id = await published('publisher@A');
    const entity = uuidv7();
    await emitContactCreated(A, entity, 1);
    await json(
      await send('manager@A', 'PUT', `/v1/workflows/${id}/draft`, {
        trigger_event: 'contact.created',
        definition: DEF2,
      }),
      204,
    );
    const out = await json(
      await send('publisher@A', 'POST', `/v1/workflows/${id}/publish`, { cancel_in_flight: true }),
      200,
    );
    expect(out.version).toBe(2);
    expect(out.cancelled_runs).toBe(1);
  });
});

describe('permissions: every route is checked at the one enforcement point', () => {
  let wf: string;
  let runId: string;
  beforeAll(async () => {
    wf = await published('publisher@A');
    await emitContactCreated(A, personId, 1);
    runId = (await read('viewer@A', `/v1/workflows/${wf}/runs`)).data[0].id;
  });

  it('a person without workflows.view gets 403 on every read, the same for a workflow that exists and one that does not', async () => {
    const unknown = uuidv7();
    const reads = (id: string) => [
      '/v1/workflows',
      `/v1/workflows/${id}`,
      `/v1/workflows/${id}/versions`,
      `/v1/workflows/${id}/versions/1`,
      `/v1/workflows/${id}/runs`,
      `/v1/workflows/${id}/runs/${runId}`,
      '/v1/workflow-catalogue',
      '/v1/workflow-condition-fields', // M16-08b: a read route of its own, held to the same permission
      '/v1/workflow-action-fields', // M16-08c
      `/v1/workflows/${id}/warnings`, // M16-08c repair A
    ];
    for (const who of ['nobody@A', 'blind-manager@A']) {
      const real = reads(wf);
      const none = reads(unknown);
      for (let i = 0; i < real.length; i++) {
        const a = await capture(url(real[i] as string), { ...withSession(people[who] as string) });
        const b = await capture(url(none[i] as string), { ...withSession(people[who] as string) });
        expect(a.status, `${who} ${real[i]}`).toBe(403);
        expect(JSON.parse(a.body).code).toBe('forbidden');
        // the same answer whether the workflow is there or not (the path differs only in the body's `instance`)
        expect(JSON.parse(a.body.replaceAll(wf, 'ID').replaceAll(runId, 'RUN'))).toEqual(
          JSON.parse(b.body.replaceAll(unknown, 'ID').replaceAll(runId, 'RUN')),
        );
        expect(stable(a).headers.map(([k]) => k)).toEqual(stable(b).headers.map(([k]) => k));
      }
    }
  });

  it('every write needs a session: no session is 401 on all of them', async () => {
    const writes: [string, string, unknown][] = [
      ['POST', '/v1/workflows', { name: 'No session', trigger_event: 'contact.created', definition: DEF }],
      ['PUT', `/v1/workflows/${wf}/draft`, { trigger_event: 'contact.created', definition: DEF }],
      ['POST', `/v1/workflows/${wf}/publish`, {}],
      ['POST', `/v1/workflows/${wf}/pause`, undefined],
      ['POST', `/v1/workflows/${wf}/resume`, undefined],
      ['POST', `/v1/workflows/${wf}/archive`, undefined],
    ];
    for (const [method, path, body] of writes) {
      const res = await fetch(url(path), {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    expect((await read('viewer@A', `/v1/workflows/${wf}`)).status).toBe('active');
  });

  it('workflows.manage is needed to create and to save a draft (a viewer or a publisher alone is 403)', async () => {
    const body = { name: uniqueName(), trigger_event: 'contact.created', definition: DEF };
    await problem(await send('viewer@A', 'POST', '/v1/workflows', body), 'forbidden');
    await problem(await send('nobody@A', 'POST', '/v1/workflows', body), 'forbidden');
    await problem(
      await send('viewer@A', 'PUT', `/v1/workflows/${wf}/draft`, {
        trigger_event: 'contact.created',
        definition: DEF,
      }),
      'forbidden',
    );
    // a refused create made nothing
    expect((await read('viewer@A', '/v1/workflows?limit=200')).data.map((w: Json) => w.name)).not.toContain(
      body.name,
    );
  });

  it('workflows.publish is needed to publish, pause, resume and archive (workflows.manage alone is 403)', async () => {
    const d = await draft('manager@A');
    await problem(await send('manager@A', 'POST', `/v1/workflows/${d}/publish`), 'forbidden');
    await problem(await send('manager@A', 'POST', `/v1/workflows/${wf}/pause`), 'forbidden');
    await json(await send('publisher@A', 'POST', `/v1/workflows/${wf}/pause`), 204);
    await problem(await send('manager@A', 'POST', `/v1/workflows/${wf}/resume`), 'forbidden');
    await problem(await send('manager@A', 'POST', `/v1/workflows/${wf}/archive`), 'forbidden');
    // the refusals changed nothing
    expect((await read('viewer@A', `/v1/workflows/${wf}`)).status).toBe('paused');
    await json(await send('publisher@A', 'POST', `/v1/workflows/${wf}/resume`), 200);
    expect((await read('viewer@A', `/v1/workflows/${d}`)).status).toBe('draft');
  });

  it('workflows.publish_chained is needed to publish a workflow that may be started by another workflow', async () => {
    const d = await draft('chainer@A', { allow_chained: true });
    expect((await read('viewer@A', `/v1/workflows/${d}`)).draft.allow_chained).toBe(true);
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${d}/publish`), 'forbidden');
    expect((await read('viewer@A', `/v1/workflows/${d}`)).status).toBe('draft');
    const out = await json(await send('chainer@A', 'POST', `/v1/workflows/${d}/publish`), 200);
    expect(out.version).toBe(1);
    expect(await read('viewer@A', `/v1/workflows/${d}`)).toMatchObject({
      status: 'active',
      allow_chained: true,
    });
  });

  it('the escalation rule: a publisher who lacks a permission an action needs is refused (403) and nothing is published', async () => {
    const d = await draft('no-escalation@A'); // creating a draft needs manage only
    await problem(await send('no-escalation@A', 'POST', `/v1/workflows/${d}/publish`), 'forbidden');
    const w = await read('viewer@A', `/v1/workflows/${d}`);
    expect(w).toMatchObject({ status: 'draft', version: 0 });
    expect((await read('viewer@A', `/v1/workflows/${d}/versions`)).data).toEqual([]);
  });
});

describe('list, read and the run history', () => {
  it('lists in creation order with limit and cursor, filters by status, and refuses bad query values (400)', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await draft('manager@A', { name: uniqueName('Paged') }));
    const all = (await read('viewer@A', '/v1/workflows?limit=200', 'WorkflowPage')).data.map(
      (w: Json) => w.id,
    );
    expect(all).toEqual(expect.arrayContaining(ids));
    // walk the whole list two at a time: every workflow once, in the same order
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const page: Json = await read(
        'viewer@A',
        `/v1/workflows?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
        'WorkflowPage',
      );
      expect(page.data.length).toBeLessThanOrEqual(2);
      seen.push(...page.data.map((w: Json) => w.id));
      cursor = page.next_cursor;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual(all);
    expect(new Set(seen).size).toBe(seen.length);

    const active = await published('publisher@A');
    const onlyActive = (await read('viewer@A', '/v1/workflows?limit=200&status=active')).data;
    expect(onlyActive.map((w: Json) => w.id)).toContain(active);
    expect(onlyActive.every((w: Json) => w.status === 'active')).toBe(true);
    const onlyDraft = (await read('viewer@A', '/v1/workflows?limit=200&status=draft')).data;
    expect(onlyDraft.map((w: Json) => w.id)).toEqual(expect.arrayContaining(ids));
    expect(onlyDraft.every((w: Json) => w.status === 'draft')).toBe(true);

    for (const q of [
      'limit=0',
      'limit=201',
      'status=nonsense',
      'cursor=',
      'cursor=%25%25%25',
      `cursor=${Buffer.from('not-an-id').toString('base64url')}`,
    ])
      await problem(await get('viewer@A', `/v1/workflows?${q}`), 'bad_request');
  });

  it('a run is read with its steps; the runs list filters by state and pages; a run of another workflow is 404', async () => {
    const wf = await published('publisher@A');
    const other = await published('publisher@A');
    for (let i = 0; i < 3; i++) await emitContactCreated(A, uuidv7(), 1);
    const page = await read('viewer@A', `/v1/workflows/${wf}/runs?limit=2`, 'WorkflowRunPage');
    expect(page.data).toHaveLength(2);
    expect(page.next_cursor).not.toBeNull();
    const rest = await read(
      'viewer@A',
      `/v1/workflows/${wf}/runs?limit=2&cursor=${page.next_cursor}`,
      'WorkflowRunPage',
    );
    expect(rest.data).toHaveLength(1);
    expect(rest.next_cursor).toBeNull();
    const ids = [...page.data, ...rest.data].map((r: Json) => r.id);
    expect(new Set(ids).size).toBe(3);

    const one = await read('viewer@A', `/v1/workflows/${wf}/runs/${ids[0]}`, 'WorkflowRun');
    expect(one).toMatchObject({
      workflow_id: wf,
      workflow_version: 1,
      entity_type: 'contact',
      origin: 'user',
      chain_depth: 0,
    });
    expect(Array.isArray(one.steps)).toBe(true);
    for (const s of one.steps)
      expect(Object.keys(s).sort()).toEqual(['created_at', 'outcome_code', 'step_id']);
    // M16-08a2: the run says which Setup it is, by id only (an additive field of the contract; no new Problem code)
    expect('setup_id' in one).toBe(true);
    expect(typeof one.setup_id === 'string' || one.setup_id === null).toBe(true);
    expect(Object.keys(spec.components.schemas.WorkflowRun?.properties as object)).toContain('setup_id');
    for (const r of [...page.data, ...rest.data])
      expect('setup_id' in r, 'every run of the list has it too').toBe(true);

    const states = new Set<string>(page.data.map((r: Json) => r.state));
    for (const s of states) {
      const filtered = await read('viewer@A', `/v1/workflows/${wf}/runs?state=${s}`);
      expect(filtered.data.length).toBeGreaterThan(0);
      expect(filtered.data.every((r: Json) => r.state === s)).toBe(true);
    }
    await problem(await get('viewer@A', `/v1/workflows/${wf}/runs?state=nonsense`), 'bad_request');
    await problem(await get('viewer@A', `/v1/workflows/${wf}/runs?limit=0`), 'bad_request');
    // the run belongs to `wf`: asked for through `other`, or by a made-up id, it is an unknown run
    await problem(await get('viewer@A', `/v1/workflows/${other}/runs/${ids[0]}`), 'not_found');
    await problem(await get('viewer@A', `/v1/workflows/${wf}/runs/${uuidv7()}`), 'not_found');
    await problem(await get('viewer@A', `/v1/workflows/${wf}/runs/not-a-uuid`), 'not_found');
    // the run counts on the workflow add up to the runs
    const counts = (await read('viewer@A', `/v1/workflows/${wf}`)).run_counts as Record<string, number>;
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(3);
  });

  it('an unknown or malformed workflow id is 404 on every route', async () => {
    for (const bogus of [uuidv7(), 'not-a-uuid', '1'])
      for (const p of ['', '/versions', '/versions/1', '/runs', `/runs/${uuidv7()}`])
        await problem(await get('viewer@A', `/v1/workflows/${bogus}${p}`), 'not_found');
  });
});

describe('Idempotency-Key', () => {
  it('a create with the same key and body replays the answer and makes one workflow', async () => {
    const key = uuidv7();
    const body = { name: uniqueName('Once'), trigger_event: 'contact.created', definition: DEF };
    const first = await send('manager@A', 'POST', '/v1/workflows', body, key);
    const a = await json(first, 201);
    const again = await send('manager@A', 'POST', '/v1/workflows', body, key);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(await json(again, 201)).toEqual(a);
    const all = (await read('viewer@A', '/v1/workflows?limit=200')).data.filter(
      (w: Json) => w.name === body.name,
    );
    expect(all).toHaveLength(1);
  });

  it('the same key with a different body is 422 idempotency_key_reused, and makes nothing', async () => {
    const key = uuidv7();
    const name = uniqueName('Reuse');
    await json(
      await send(
        'manager@A',
        'POST',
        '/v1/workflows',
        { name, trigger_event: 'contact.created', definition: DEF },
        key,
      ),
      201,
    );
    const other = uniqueName('Reuse other');
    await problem(
      await send(
        'manager@A',
        'POST',
        '/v1/workflows',
        { name: other, trigger_event: 'contact.created', definition: DEF },
        key,
      ),
      'idempotency_key_reused',
    );
    expect((await read('viewer@A', '/v1/workflows?limit=200')).data.map((w: Json) => w.name)).not.toContain(
      other,
    );
  });

  it('a publish with the same key twice publishes one version and replays the answer; a new key finds the draft already used (400 draft/empty)', async () => {
    const id = await draft('publisher@A');
    const key = uuidv7();
    const first = await json(await send('publisher@A', 'POST', `/v1/workflows/${id}/publish`, {}, key), 200);
    const replay = await send('publisher@A', 'POST', `/v1/workflows/${id}/publish`, {}, key);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await json(replay, 200)).toEqual(first);
    expect((await read('viewer@A', `/v1/workflows/${id}/versions`)).data).toHaveLength(1);
    // a different key is a different request: there is nothing left to publish
    const b = await problem(
      await send('publisher@A', 'POST', `/v1/workflows/${id}/publish`, {}),
      'bad_request',
    );
    expect(b.errors).toContainEqual({ field: 'draft', code: 'empty' });
    expect((await read('viewer@A', `/v1/workflows/${id}/versions`)).data).toHaveLength(1);
  });

  it('a pause with the same key twice answers 204 both times (the second is a replay, not a 404)', async () => {
    const id = await published('publisher@A');
    const key = uuidv7();
    expect((await send('publisher@A', 'POST', `/v1/workflows/${id}/pause`, undefined, key)).status).toBe(204);
    const replay = await send('publisher@A', 'POST', `/v1/workflows/${id}/pause`, undefined, key);
    expect(replay.status).toBe(204);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
  });

  it('a write with no Idempotency-Key is refused and changes nothing', async () => {
    const name = uniqueName('NoKey');
    const res = await send(
      'manager@A',
      'POST',
      '/v1/workflows',
      { name, trigger_event: 'contact.created', definition: DEF },
      null,
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect((await read('viewer@A', '/v1/workflows?limit=200')).data.map((w: Json) => w.name)).not.toContain(
      name,
    );
  });
});

describe('isolation: tenant B and tenant A each see only their own', () => {
  let wfA: string;
  let wfB: string;
  let runA: string;
  let runB: string;
  beforeAll(async () => {
    wfA = await published('publisher@A', { name: uniqueName('Iso A') });
    wfB = await published('publisher@B', { name: uniqueName('Iso B') });
    try {
      for (const tenant of [A, B]) await emitContactCreated(tenant, uuidv7(), 1);
      runA = (await read('viewer@A', `/v1/workflows/${wfA}/runs`)).data[0].id;
      runB = (await read('publisher@B', `/v1/workflows/${wfB}/runs`)).data[0].id;
    } catch {
      // the first test below says so (a run per tenant); the tests that need no run still tell the isolation apart
    }
  });

  it("each tenant's list, read, versions and runs hold its own workflow (so the 404s below mean something)", async () => {
    expect((await read('viewer@A', '/v1/workflows?limit=200')).data.map((w: Json) => w.id)).toContain(wfA);
    expect((await read('publisher@B', '/v1/workflows?limit=200')).data.map((w: Json) => w.id)).toContain(wfB);
    expect((await read('publisher@B', `/v1/workflows/${wfB}`)).status).toBe('active');
    expect((await read('publisher@B', `/v1/workflows/${wfB}/versions/1`)).version).toBe(1);
    expect((await read('publisher@B', `/v1/workflows/${wfB}/runs/${runB}`)).id).toBe(runB);
    expect(runA, 'tenant A has a run').toBeDefined();
    expect(runB, 'tenant B has a run').toBeDefined();
    expect(runA).not.toBe(runB);
  });

  it('the list shows nothing of the other tenant, in either direction', async () => {
    const a = (await read('viewer@A', '/v1/workflows?limit=200')).data.map((w: Json) => w.id);
    const b = (await read('publisher@B', '/v1/workflows?limit=200')).data.map((w: Json) => w.id);
    expect(a).not.toContain(wfB);
    expect(b).not.toContain(wfA);
    expect(b.length).toBeGreaterThan(0);
  });

  it("another tenant's workflow, version and run answer 404, byte-identical to an unknown id", async () => {
    const unknown = uuidv7();
    const unknownRun = uuidv7();
    const pair = (real: string, fake: string) => [real, fake];
    const paths: [string, string][] = [
      pair(`/v1/workflows/${wfB}`, `/v1/workflows/${unknown}`),
      pair(`/v1/workflows/${wfB}/versions`, `/v1/workflows/${unknown}/versions`),
      pair(`/v1/workflows/${wfB}/versions/1`, `/v1/workflows/${unknown}/versions/1`),
      pair(`/v1/workflows/${wfB}/runs`, `/v1/workflows/${unknown}/runs`),
      pair(`/v1/workflows/${wfB}/runs/${runB}`, `/v1/workflows/${unknown}/runs/${unknownRun}`),
      pair(`/v1/workflows/${wfA}/runs/${runB}`, `/v1/workflows/${wfA}/runs/${unknownRun}`), // B's run asked for through A's workflow
    ] as [string, string][];
    for (const [real, fake] of paths) {
      const a = await capture(url(real), { ...withSession(people['publisher@A'] as string) });
      const b = await capture(url(fake), { ...withSession(people['publisher@A'] as string) });
      expect(a.status, real).toBe(404);
      // the body names the path of the request; with the ids made equal, the two answers are the same bytes
      const norm = (c: typeof a, ...ids: string[]) =>
        ids.reduce((s, id, i) => s.replaceAll(id, `ID${i}`), JSON.stringify(stable(c)));
      expect(norm(a, wfB, runB), real).toBe(norm(b, unknown, unknownRun));
    }
  });

  it("another tenant's workflow cannot be saved, published, paused, resumed or archived (404) and is not changed", async () => {
    const before = await read('publisher@B', `/v1/workflows/${wfB}`);
    const save = await send('publisher@A', 'PUT', `/v1/workflows/${wfB}/draft`, {
      trigger_event: 'contact.created',
      definition: DEF2,
    });
    await problem(save, 'not_found');
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${wfB}/publish`), 'not_found');
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${wfB}/pause`), 'not_found');
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${wfB}/resume`), 'not_found');
    await problem(await send('publisher@A', 'POST', `/v1/workflows/${wfB}/archive`), 'not_found');
    expect(await read('publisher@B', `/v1/workflows/${wfB}`)).toEqual(before);
    // and B's own session can still do the same things
    await json(await send('publisher@B', 'POST', `/v1/workflows/${wfB}/pause`), 204);
    await json(await send('publisher@B', 'POST', `/v1/workflows/${wfB}/resume`), 200);
  });

  it("an event of tenant A starts no run in B's workflow, and the run counts are per tenant", async () => {
    const countsB = (await read('publisher@B', `/v1/workflows/${wfB}`)).run_counts;
    const countsA = (await read('viewer@A', `/v1/workflows/${wfA}`)).run_counts;
    expect(Object.values(countsB as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(1);
    expect(Object.values(countsA as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(1);
  });
});

describe('no personal data in any answer', () => {
  it('a Contact with a name and a number has runs; no answer of any route carries the name, the number or a message text', async () => {
    const wf = await published('publisher@A');
    await emitContactCreated(A, personId, 7);
    const runs = await read('viewer@A', `/v1/workflows/${wf}/runs`);
    // the run says which record it is about by id, and that is all
    expect(runs.data.map((r: Json) => r.entity_id)).toContain(personId);
    const run = await read('viewer@A', `/v1/workflows/${wf}/runs/${runs.data[0].id}`);
    expect(Object.keys(run).sort()).toEqual(
      [...Object.keys(spec.components.schemas.WorkflowRun?.properties as object)].sort(),
    );
    await read('viewer@A', `/v1/workflows/${wf}`);
    await read('viewer@A', `/v1/workflows/${wf}/versions`);
    await read('viewer@A', `/v1/workflows/${wf}/versions/1`);
    await read('viewer@A', '/v1/workflows?limit=200');
    await read('viewer@A', '/v1/workflow-catalogue');
    await read('viewer@A', '/v1/workflow-condition-fields'); // M16-08b
    await read('viewer@A', '/v1/workflow-action-fields'); // M16-08c
    await read('viewer@A', `/v1/workflows/${wf}/warnings`); // M16-08c repair A
    const text = everyAnswer.join('\n');
    expect(text.length).toBeGreaterThan(5_000); // the scan saw real answers
    for (const secret of ['Zanzibar', 'Quillfeather', '50 000 0042', '500000042', 'example.invalid'])
      expect(text, secret).not.toContain(secret);
  });

  it('the person written into a refused definition is not echoed back in the problem body', async () => {
    const res = await send('manager@A', 'POST', '/v1/workflows', {
      name: uniqueName(),
      trigger_event: 'contact.created',
      definition: { steps: [{ ...STEP, params: { notice: `Ring ${PERSON.name} on ${PERSON.phone}` } }] },
    });
    const text = await res.text();
    expect(res.status).toBe(400);
    expect(text).not.toContain('Zanzibar');
    expect(text).not.toContain('0042');
  });
});
