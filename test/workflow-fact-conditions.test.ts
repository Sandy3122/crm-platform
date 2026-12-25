// M16-08b part 1 (PADR-051, 101, amendment 3 to PADR-101): conditions on every ordinary field of a lead. Written BEFORE the code,
// from the task (docs/build/TASKS-M16.md, M16-08b), the approved plan and its two lists "CHANGES AFTER THE PLAN CHECK" (points A to D)
// and "DECIDED". Tests 1 to 7 of the plan's section 8; test 8 (web) and part 2 (URL values, click ids) are not here.
//
//   plan 1  isolation: another business's stage, reason, source, person, Location or field is refused at publish, with the
//           same answer as one that does not exist, and the other business still publishes its own  -> `isolation at publish`
//   plan 2  no `inquiries.view` (tenant-wide) or no right to the field: refused, again at resume          -> `rights`
//   plan 3  typed text on a sensitive or health field: refused in a DRAFT, at publish and at resume; the conditions of today
//           on such a field still publish and still RUN                                                    -> `sensitive and health`
//   plan 4  an e-mail or phone look-alike is refused; the answer, the log and the audit do not hold it    -> `personal look-alikes`
//   plan 5  a real run THROUGH THE WORKER'S COMPOSITION: matching lead acts, other does not, one case per operator family,
//           empty values, capitals and outer spaces                                                        -> `real runs`
//   plan 6  erased Contact (before EVERY kind of condition: field, fact, visit, tag), no port, archived field -> `fails closed`
//   plan 7  history, log, audit, notices and every answer hold neither the typed nor the stored value     -> `nothing typed or stored leaks`
//   A       a condition on a field the viewer may not read reads `condition_hidden` in the run history      -> `run history`
//   C       the list of condition fields never holds a sensitive or health field, name, phone, e-mail, note or message
//   D       the own route GET /v1/workflow-condition-fields, no-store, tenant-bound; the catalogue stays free of tenant data
//
// What this file does NOT cover (said in the report): the web guard (test 8), URL values and click ids (part 2), a merged Contact for
// `repeated` (`blocked_no_contact`), a Contact erased between two Setups, the editor wording, and the oasdiff gate (GitHub CI).
//
// Assumptions the plan leaves open (each is one place; the builder tells the test writer when a name differs):
//   - a lead fact step is `{ id, type: 'condition', kind: 'fact', fact, op, value | values }`; fact ids `inquiry.stage`,
//     `inquiry.lost_reason`, `inquiry.location`, `inquiry.assignee`, `inquiry.source`, `inquiry.source_category`,
//     `inquiry.customer_kind`, `inquiry.repeated`; the value of an id fact is the row's uuid, of `source_category` its code
//     (`google_ads`), of `customer_kind` `new` | `existing`, of `repeated` a boolean;
//   - refusals are `bad_request` with `errors[0] = { field: 'steps.condition', code }`; codes `unknown_option` (another business's or a
//     retired stage/reason/source/person/Location), `unknown_field` (a fact or field the publisher may not read, or that is not
//     there), `operator_not_allowed`, `value_personal`, `value_too_long`, `values_invalid`, `value_not_allowed` (typed text on a field
//     that may not take it, found at DRAFT time);
//   - the route answers `{ condition_fields: [{ id, entity_type, type, label, operators, options_from }], condition_limits: {...} }`
//     for people with `workflows.view`; lead facts only for a viewer who holds `inquiries.view` tenant-wide;
//   - `operatorsFor(type, classification, presenceOnly)` is exported from src/platform/automation/conditions.ts (plan section 2);
//   - the Setups-free forms are used: a condition STEP before the action (Setup conditions cannot be published before M16-08d).
// A new Problem code is NOT used (the codes above are `errors[].code` values), so the oasdiff gate in GitHub CI sees only the added path
// and schemas; the plan runs oasdiff v1.46.0 locally before the push.
//
// Real PostgreSQL, real composition roots (composeRuntime for the API side, composeWorkerRuntime for the worker side, as
// test/lead-starts-automations.test.ts does). Synthetic data only; time from the TestClock.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import {
  addContactTag,
  type ContactCtx,
  confirmMerge,
  createContact,
  createTagDefinition,
  eraseContact,
  proposeMerge,
  type TagCtx,
  tagsOfContact,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  inquiryErasureHook,
  listLostReasons,
  listSources,
  listStages,
  makeInquiryMergeMover,
  moveStage,
  updateStage,
} from '../src/modules/inquiry/index.ts';
import { createTask, taskErasureHook } from '../src/modules/task/index.ts';
import { evaluateCondition } from '../src/platform/automation/conditions.ts';
import { createWorkflowEngine } from '../src/platform/automation/engine.ts';
import {
  createDraft,
  editDraft,
  pauseWorkflow,
  publishDraft,
  resumeWorkflow,
} from '../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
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
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };
// biome-ignore lint/suspicious/noExplicitAny: bodies and rows are read as loose JSON
type Json = any;

const clock = new TestClock('2026-12-24T09:00:00Z');
const catalogue = buildPermissionCatalogue();
const keys = testKeys();
const fpKeys = fingerprintKeys(randomBytes(32));
const ERASE_GRANTS = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
    permission,
    scope: { type: 'tenant' as const },
  })),
);
const TYPED = 'zibbleflux'; // a word a business TYPES into a condition: it must stay in the definition and nowhere else
const STORED = 'quartzmarker'; // a word STORED in a lead's field: it must never reach history, logs, audit or notices
const MIN = 60_000;

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: Record<string, unknown>;
  paths: Record<string, Json>;
};
const ajv = (addFormatsModule as unknown as typeof addFormatsModule.default)(new Ajv2020({ strict: false }));

let t: TestDb;
let api: Runtime;
let worker: Runtime;
let http: ApiHarness;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;
const logLines: string[] = [];
const sink = (l: string) => {
  logLines.push(l);
  return true;
};

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  root = await t.raw('postgres');
  api = composeRuntime(t.db, clock);
  worker = composeWorkerRuntime({
    config: loadConfig({ ...process.env, CRM_HTTP_PORT: '0', NODE_ENV: 'test' } as NodeJS.ProcessEnv),
    db: t.db,
    clock,
    logger: createLogger({ clock, destination: { write: sink } as never }),
  });
  http = await startApi(t.db, clock, {
    registry: api.registry,
    permissions: catalogue,
    logSink: (l) => void sink(l),
    configure: (server) =>
      registerWorkflowRoutes(server.app, server.pipeline, {
        clock,
        registry: api.registry,
        automation: api.automation,
      }),
  });
}, 180_000);
afterAll(async () => {
  await http?.stop();
  await t?.dispose();
});

// ---- the world of one business -----------------------------------------------------------------------------------------------
const inTn = <R>(tn: Tenant, fn: (tx: TenantTx) => Promise<R>) => t.db.withTenant(tn.tenantId, fn);
const actorOf = (): InquiryCtx['actor'] => ({ actorType: 'system', actorId: null, correlationId: uuidv7() });
/** the module context of a command: origin `import`, so no event starts an automation by itself */
const ictx = (tx: TenantTx): InquiryCtx & ContactCtx & TagCtx => ({
  tx,
  clock,
  registry: worker.registry,
  actor: actorOf(),
  origin: 'import',
  bus: worker.bus,
});
const accessFor = (tx: TenantTx, actor: Actor) => createAccess({ tx, catalogue, actor, clock });

interface World {
  tn: Tenant;
  maker: Actor; // may save drafts only
  publisher: Actor; // may publish, may read leads everywhere
  writer: Actor; // writes field values of every class
  staff: Actor; // an assignee
  stage: Record<string, string>;
  reason: Record<string, string>;
  source: Record<string, string>;
  loc: string[];
}

async function staffOf(tn: Tenant, permissions: string[]): Promise<Actor> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tn.tenantId,
    email: `m16-08b-${++seq}.example@example.invalid`,
  });
  const actor: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, tn.tenantId, actor, permissions);
  return actor;
}
const PUBLISH_RIGHTS = [
  'workflows.manage',
  'workflows.publish',
  'tasks.manage',
  'inquiries.view',
  'contacts.view',
  'contacts.manage',
];

async function world(label: string, o: { locations?: number } = {}): Promise<World> {
  const tn = await makeTenant(t.db, `M16-08b ${label} ${++seq}`);
  const maker = await staffOf(tn, ['workflows.manage']);
  const publisher = await staffOf(tn, PUBLISH_RIGHTS);
  const writer = await staffOf(tn, ['sensitive_data.view', 'health_data.view', 'clinical_record.view']);
  const staff = await staffOf(tn, []);
  const loc = [...tn.locationIds];
  for (let i = 1; i < (o.locations ?? 1); i++)
    loc.push(
      await inTn(
        tn,
        async (tx) =>
          (
            await tx.db
              .insertInto('platform.location')
              .values({
                name: `Second ${++seq}`,
                country_code: 'AE',
                time_zone: 'Asia/Dubai',
                phone_country: 'AE',
              })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id,
      ),
    );
  const ids = await inTn(tn, async (tx) => {
    await ensureInquirySetup(ictx(tx));
    return {
      stage: Object.fromEntries((await listStages(tx)).map((s) => [s.key, s.id])),
      reason: Object.fromEntries((await listLostReasons(tx)).map((s) => [s.key, s.id])),
      source: Object.fromEntries((await listSources(tx)).map((s) => [s.key, s.id])),
    };
  });
  return { tn, maker, publisher, writer, staff, loc, ...ids };
}

const newField = (
  w: World,
  key: string,
  type: 'text' | 'number' | 'date' | 'choice',
  o: {
    entity?: string;
    classification?: 'normal' | 'sensitive' | 'health';
    filterable?: boolean;
    options?: string[];
  } = {},
): Promise<FieldDefinition> =>
  inTn(w.tn, (tx) =>
    createFieldDefinition(
      tx,
      clock,
      catalogue,
      { actorType: 'system', actorId: null, correlationId: uuidv7() },
      {
        entityType: o.entity ?? 'inquiry',
        key,
        label: key,
        type,
        classification: o.classification ?? 'normal',
        permission:
          o.classification === 'sensitive'
            ? 'sensitive_data.view'
            : o.classification === 'health'
              ? 'health_data.view'
              : null,
        filterable: o.filterable ?? true,
        ...(o.options ? { options: o.options.map((label) => ({ label })) } : {}),
      },
    ),
  );
const ref = (d: FieldDefinition) => catalogueId(d);
const ghostField = () => `inquiry.cf_${uuidv7().replaceAll('-', '')}`;

interface LeadOpts {
  contact?: string;
  loc?: string;
  stage?: string;
  reason?: string;
  source?: string; // a key of the business's own source list
  category?: string;
  assignee?: string;
  kind?: 'new' | 'existing';
  values?: Record<string, unknown>; // by field definition id
}
/** A lead, written through the module's own command. `values` are written with every class of field readable. */
async function lead(w: World, o: LeadOpts = {}): Promise<{ id: string; contactId: string }> {
  return inTn(w.tn, async (tx) => {
    const c = ictx(tx);
    const contactId =
      o.contact ??
      (await createContact(c, { name: `Synthetic Person ${++seq}`, locationId: w.loc[0] as string })).id;
    const custom = o.values
      ? {
          changes: o.values,
          grants: await accessFor(tx, w.writer).grants(),
          catalogue: await catalogueFor(tx, catalogue, 'inquiry'),
        }
      : undefined;
    const inq = await createInquiry(c, {
      contactId,
      locationId: o.loc ?? (w.loc[0] as string),
      ...(o.source ? { sourceId: w.source[o.source] as string } : {}),
      ...(o.category ? { sourceCategory: o.category } : {}),
      ...(o.assignee ? { assigneeMembershipId: o.assignee } : {}),
      patientKind: o.kind ?? 'new',
      ...(custom ? { custom } : {}),
    });
    if (o.stage)
      await moveStage(c, inq.id, {
        stageId: w.stage[o.stage] as string,
        ...(o.reason ? { lostReasonId: w.reason[o.reason] as string } : {}),
      });
    return { id: inq.id, contactId };
  });
}

const newContact = (w: World) =>
  inTn(
    w.tn,
    async (tx) =>
      (await createContact(ictx(tx), { name: `Synthetic Person ${++seq}`, locationId: w.loc[0] as string }))
        .id,
  );

// ---- definitions, drafts, publish, resume --------------------------------------------------------------------------------------
const TELL = { id: 'tell', type: 'action', action: 'notify_staff', params: { notice: 'new_enquiry' } };
const TRIGGER = 'inquiry.created';
const fact = (id: string, name: string, op: string, more: Json = {}) => ({
  id,
  type: 'condition',
  kind: 'fact',
  fact: name,
  op,
  ...more,
});
const fcond = (id: string, d: FieldDefinition | string, op: string, more: Json = {}) => ({
  id,
  type: 'condition',
  kind: 'field',
  field: typeof d === 'string' ? d : ref(d),
  op,
  ...more,
});
const steps = (...s: Json[]) => ({ steps: [...s, TELL] });

const draftAs = (w: World, who: Actor, definition: Json, triggerEvent = TRIGGER) =>
  inTn(w.tn, (tx) =>
    createDraft(tx, { access: accessFor(tx, who), automation: api.automation }, clock, {
      name: `m16-08b-${uuidv7()}`,
      triggerEvent,
      definition: definition as never,
    }),
  );
const editAs = (w: World, who: Actor, id: string, definition: Json) =>
  inTn(w.tn, (tx) =>
    editDraft(tx, { access: accessFor(tx, who), automation: api.automation }, clock, id, {
      triggerEvent: TRIGGER,
      definition: definition as never,
    }),
  );
const publishAs = (w: World, who: Actor, id: string) =>
  inTn(w.tn, (tx) =>
    publishDraft(
      tx,
      { clock, access: accessFor(tx, who), automation: api.automation, actor: who, correlationId: uuidv7() },
      id,
    ),
  );
const pauseAs = (w: World, who: Actor, id: string) =>
  inTn(w.tn, (tx) =>
    pauseWorkflow(tx, { access: accessFor(tx, who), actor: who, correlationId: uuidv7() }, id),
  );
const resumeAs = (w: World, who: Actor, id: string) =>
  inTn(w.tn, (tx) =>
    resumeWorkflow(
      tx,
      {
        access: accessFor(tx, who),
        actor: who,
        correlationId: uuidv7(),
        automation: api.automation,
        clock,
        registry: api.registry,
      },
      id,
    ),
  );
/** the code of a refusal (`errors[0].code`), or `accepted`; anything that is not a refusal is `other:...` and fails loudly */
const refused = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'accepted',
    (e) =>
      e instanceof ProblemError ? (e.extra?.errors?.[0]?.code ?? e.code) : `other:${(e as Error).message}`,
  );
/** the WHOLE answer of a refusal (code and everything attached), so two answers can be compared byte for byte */
const wholeAnswer = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'accepted',
    (e) =>
      e instanceof ProblemError
        ? JSON.stringify({ code: e.code, extra: e.extra })
        : `other:${(e as Error).message}`,
  );
/** save as maker, publish as publisher; the first refusal's code, or `accepted` (a draft may already be refused) */
async function lifecycle(w: World, definition: Json, who: Actor = w.publisher): Promise<string> {
  let id: string;
  try {
    id = (await draftAs(w, w.maker, definition)).id;
  } catch (e) {
    return e instanceof ProblemError
      ? (e.extra?.errors?.[0]?.code ?? e.code)
      : `other:${(e as Error).message}`;
  }
  return refused(publishAs(w, who, id));
}
/** a live definition stored below the application, as an older release (or a restore) could have left it */
async function storeBelow(workflowId: string, definition: unknown, where: 'draft' | 'live' = 'live') {
  const json = JSON.stringify(definition);
  if (where === 'draft')
    return void (await root.query('update platform.workflow set draft_definition = $2::jsonb where id = $1', [
      workflowId,
      json,
    ]));
  await root.query('update platform.workflow set definition = $2::jsonb where id = $1', [workflowId, json]);
  await root.query('update platform.workflow_version set definition = $2::jsonb where workflow_id = $1', [
    workflowId,
    json,
  ]);
}
/** a published workflow (the owner of the rights publishes) */
async function live(
  w: World,
  definition: Json,
  who: Actor = w.publisher,
  trigger: string = TRIGGER,
): Promise<string> {
  const { id } = await draftAs(w, who, definition, trigger);
  await publishAs(w, who, id);
  return id;
}

// ---- events, runs, queue -------------------------------------------------------------------------------------------------------
const emit = (w: World, leadId: string, version = 1) =>
  inTn(w.tn, (tx) =>
    worker.bus.emit(tx, {
      type: TRIGGER,
      origin: 'user',
      entityType: 'inquiry',
      entityId: leadId,
      entityVersion: version,
      correlationId: uuidv7(),
    }),
  );
async function drain() {
  const pool = new WorkerPool(t.db, worker.registry, clock, {
    pool: 'b',
    workerId: 'm16-08b',
    concurrency: 4,
  });
  for (let i = 0; i < 300; i++) if ((await pool.runOnce()).length === 0) return;
  throw new Error('the queue did not drain');
}
const stateOf = async (workflowId: string, entityId: string): Promise<string> => {
  const r = await root.query(
    'select state, reason from platform.workflow_run where workflow_id = $1 and entity_id = $2 order by id',
    [workflowId, entityId],
  );
  return r.rows.map((x) => `${x.state}/${x.reason ?? ''}`).join(',') || 'no run';
};
const stepLines = async (workflowId: string, entityId: string): Promise<string[]> =>
  (
    await root.query(
      `select s.step_id, s.outcome_code from platform.workflow_run_step s
         join platform.workflow_run r on r.id = s.run_id
        where r.workflow_id = $1 and r.entity_id = $2 order by s.id`,
      [workflowId, entityId],
    )
  ).rows.map((x) => `${x.step_id}:${x.outcome_code}`);

// ---- HTTP -----------------------------------------------------------------------------------------------------------------------
async function sessionFor(w: World, permissions: string[]): Promise<string> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: w.tn.tenantId,
    email: `m16-08b-http-${++seq}.example@example.invalid`,
  });
  return makeSession(t.db, w.tn.tenantId, m.membershipId, clock.now(), permissions);
}
const httpGet = (cookie: string, path: string) => fetch(`${http.base}${path}`, { ...withSession(cookie) });
const httpPost = (cookie: string, path: string, body: unknown) =>
  fetch(`${http.base}${path}`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: JSON.stringify(body),
  });

/** Every run the viewer is shown for a workflow, read page by page through the cursor (3 per page), with `some_hidden`. */
async function readAllRuns(
  cookie: string,
  workflowId: string,
  state?: string,
): Promise<{ ids: string[]; pageSizes: number[]; someHidden: boolean }> {
  const ids: string[] = [];
  const pageSizes: number[] = [];
  let someHidden = false;
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard++) {
    const q: string = `limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}${state ? `&state=${state}` : ''}`;
    const res: Response = await httpGet(cookie, `/v1/workflows/${workflowId}/runs?${q}`);
    const body = (await res.json()) as Json;
    if (res.status !== 200) throw new Error(`runs list ${res.status} ${JSON.stringify(body)}`);
    for (const r of body.data as Json[]) ids.push(r.id as string);
    pageSizes.push((body.data as Json[]).length);
    if (body.some_hidden === true) someHidden = true;
    expect(body.some_hidden === undefined || body.some_hidden === true, 'some_hidden is true or absent').toBe(
      true,
    );
    cursor = (body.next_cursor as string | null) ?? null;
    if (!cursor) break;
  }
  return { ids, pageSizes, someHidden };
}

// =================================================================================================================================
describe('isolation at publish (plan 1): another business never answers, and each business still sees its own', () => {
  it('a stage, reason, source, person and Location of ANOTHER business get the answer of one that does not exist; the same ids in their own business publish', async () => {
    const A = await world('iso A');
    const B = await world('iso B');
    const cases: [string, string, string][] = [
      ['inquiry.stage', A.stage.contacted as string, B.stage.contacted as string],
      ['inquiry.lost_reason', A.reason.price as string, B.reason.price as string],
      ['inquiry.source', A.source.website as string, B.source.website as string],
      ['inquiry.assignee', A.staff.id, B.staff.id],
      ['inquiry.location', A.loc[0] as string, B.loc[0] as string],
    ];
    for (const [name, mine, theirs] of cases) {
      // the business sees its own row (so the test cannot pass by refusing everything) ...
      expect(await lifecycle(A, steps(fact('c', name, 'eq', { value: mine }))), `${name} own`).toBe(
        'accepted',
      );
      expect(await lifecycle(B, steps(fact('c', name, 'eq', { value: theirs }))), `${name} own B`).toBe(
        'accepted',
      );
      // ... and the other business's id answers exactly like a made-up one, in `eq`, `in` and `not_in`
      const unknown = uuidv7();
      for (const [op, shape] of [
        ['eq', (v: string) => ({ value: v })],
        ['in', (v: string) => ({ values: [mine, v] })],
        ['not_in', (v: string) => ({ values: [v] })],
      ] as const) {
        const foreign = await wholeAnswer(publishFresh(A, steps(fact('c', name, op, shape(theirs)))));
        const missing = await wholeAnswer(publishFresh(A, steps(fact('c', name, op, shape(unknown)))));
        expect(foreign, `${name} ${op}`).toBe(missing);
        expect(JSON.parse(foreign).extra.errors[0].code, `${name} ${op}`).toBe('unknown_option');
      }
    }
    // a custom field of the other business: the same answer as a field that is not there
    const theirField = await newField(B, 'iso_text', 'text');
    const myField = await newField(A, 'iso_text', 'text');
    const foreign = await wholeAnswer(publishFresh(A, steps(fcond('c', ref(theirField), 'is_set'))));
    const missing = await wholeAnswer(publishFresh(A, steps(fcond('c', ghostField(), 'is_set'))));
    expect(foreign).toBe(missing);
    expect(JSON.parse(foreign).extra.errors[0].code).toBe('unknown_field');
    expect(await lifecycle(A, steps(fcond('c', myField, 'contains', { value: 'x' })))).toBe('accepted');
    expect(await lifecycle(B, steps(fcond('c', theirField, 'contains', { value: 'x' })))).toBe('accepted');
  }, 120_000);

  it('a retired stage, reason or source is refused at publish like an unknown one; a running automation keeps judging a lead that holds it', async () => {
    const w = await world('retired');
    const held = await lead(w, { stage: 'contacted' });
    const running = await live(w, steps(fact('c', 'inquiry.stage', 'eq', { value: w.stage.contacted })));
    await inTn(w.tn, (tx) => updateStage(ictx(tx), w.stage.contacted as string, { retired: true }));
    expect(await lifecycle(w, steps(fact('c', 'inquiry.stage', 'eq', { value: w.stage.contacted })))).toBe(
      'unknown_option',
    );
    // the lead still holds the retired stage: it is compared by id, not read as "empty" and not blocked
    await emit(w, held.id);
    await drain();
    expect(await stateOf(running, held.id)).toBe('completed/');
  }, 60_000);
});
/** a draft saved by the maker and published by the publisher, answering the whole refusal; used for byte comparisons */
async function publishFresh(w: World, definition: Json): Promise<void> {
  const { id } = await draftAs(w, w.maker, definition);
  await publishAs(w, w.publisher, id);
}

// =================================================================================================================================
describe('rights (plan 2): a publisher builds only on what they may read, at publish and again at resume', () => {
  it('without `inquiries.view` anywhere, or with it at ONE Location only, a lead fact is refused like a field that is not there; tenant-wide it is accepted', async () => {
    const w = await world('rights facts', { locations: 2 });
    const noView = await staffOf(w.tn, ['workflows.manage', 'workflows.publish', 'tasks.manage']);
    const oneLocation = await staffOf(w.tn, ['workflows.manage', 'workflows.publish', 'tasks.manage']);
    await grantPermissions(t.db, w.tn.tenantId, oneLocation, ['inquiries.view'], w.loc[0]);
    const { id } = await draftAs(
      w,
      w.maker,
      steps(fact('c', 'inquiry.stage', 'neq', { value: w.stage.lost })),
    );
    const missing = await wholeAnswer(
      (async () => {
        const g = await draftAs(w, w.maker, steps(fcond('c', ghostField(), 'is_set')));
        await publishAs(w, w.publisher, g.id);
      })(),
    );
    for (const who of [noView, oneLocation]) {
      const answer = await wholeAnswer(publishAs(w, who, id));
      expect(answer).toBe(missing); // not "forbidden", not "no permission": it never says the fact is there
      expect(answer).not.toBe('accepted');
    }
    expect(await refused(publishAs(w, w.publisher, id))).toBe('accepted');
  }, 60_000);

  it('resume asks again: a person who lost the right cannot restart a lead-fact automation; after the right is back it restarts', async () => {
    const w = await world('rights resume');
    const id = await live(w, steps(fact('c', 'inquiry.stage', 'neq', { value: w.stage.lost })));
    await pauseAs(w, w.publisher, id);
    const resumer = await staffOf(w.tn, ['workflows.manage', 'workflows.publish', 'tasks.manage']); // no inquiries.view
    expect(await refused(resumeAs(w, resumer, id))).toBe('unknown_field');
    await grantPermissions(t.db, w.tn.tenantId, resumer, ['inquiries.view']);
    expect(await refused(resumeAs(w, resumer, id))).toBe('accepted');
  }, 60_000);

  it('a health field: without its right the condition is refused as an unknown field, at publish and at resume; with it, accepted', async () => {
    const w = await world('rights health');
    const stage = await newField(w, 'triage', 'choice', {
      classification: 'health',
      options: ['Red', 'Green'],
    });
    const red = stage.options[0]?.id as string;
    const def = steps(fcond('c', stage, 'eq', { value: red }));
    const noRight = await staffOf(w.tn, [
      'workflows.manage',
      'workflows.publish',
      'tasks.manage',
      'inquiries.view',
    ]);
    const { id } = await draftAs(w, w.maker, def);
    expect(await refused(publishAs(w, noRight, id))).toBe('unknown_field');
    await grantPermissions(t.db, w.tn.tenantId, noRight, ['health_data.view']);
    expect(await refused(publishAs(w, noRight, id))).toBe('accepted');
    await pauseAs(w, noRight, id);
    const resumer = await staffOf(w.tn, [
      'workflows.manage',
      'workflows.publish',
      'tasks.manage',
      'inquiries.view',
    ]);
    expect(await refused(resumeAs(w, resumer, id))).toBe('unknown_field');
    await grantPermissions(t.db, w.tn.tenantId, resumer, ['health_data.view']);
    expect(await refused(resumeAs(w, resumer, id))).toBe('accepted');
  }, 60_000);
});

// =================================================================================================================================
describe('sensitive and health fields (plan 3, amendment 3): no typed text and no new operator; the conditions of today stay', () => {
  it('typed text on a sensitive or health field, or on one that does not exist, is refused in a DRAFT with one answer; a normal text field takes it', async () => {
    const w = await world('draft text');
    const other = await world('draft text other');
    const sens = await newField(w, 'sens_text', 'text', { classification: 'sensitive' });
    const health = await newField(w, 'health_text', 'text', { classification: 'health' });
    const normal = await newField(w, 'plain_text', 'text');
    const theirs = await newField(other, 'theirs_text', 'text');
    const answers = new Set<string>();
    for (const target of [ref(sens), ref(health), ghostField(), ref(theirs)]) {
      for (const more of [
        { op: 'contains', value: 'abc' },
        { op: 'eq', value: 'abc' },
        { op: 'in', values: ['abc', 'def'] },
      ]) {
        const answer = await wholeAnswer(draftAs(w, w.maker, steps(fcond('c', target, more.op, more))));
        expect(answer, `${target} ${more.op}`).not.toBe('accepted');
        answers.add(answer);
      }
    }
    // one answer for all of them (sensitive, health, missing, another business's): it never says which
    expect(answers.size).toBe(1);
    for (const a of answers) expect(JSON.parse(a).extra.errors[0].code).toBe('value_not_allowed');
    expect(await refused(draftAs(w, w.maker, steps(fcond('c', normal, 'contains', { value: 'abc' }))))).toBe(
      'accepted',
    );
    // an edit of an existing draft is held to the same rule
    const { id } = await draftAs(w, w.maker, steps(fcond('c', normal, 'is_set')));
    expect(await refused(editAs(w, w.maker, id, steps(fcond('c', sens, 'eq', { value: 'abc' }))))).toBe(
      'value_not_allowed',
    );
    expect(await refused(editAs(w, w.maker, id, steps(fcond('c', normal, 'eq', { value: 'abc' }))))).toBe(
      'accepted',
    );
    // typed text on a lead fact that is a list of rows is not a thing either: stopped at the draft or at publish
    expect(await lifecycle(w, steps(fact('c', 'inquiry.stage', 'eq', { value: 'hello there' })))).not.toBe(
      'accepted',
    );
  }, 60_000);

  it('at publish and at resume a sensitive or health field keeps exactly the operators of today (new ones are `operator_not_allowed`)', async () => {
    const w = await world('sens ops');
    const sensText = await newField(w, 'sens_text', 'text', { classification: 'sensitive' });
    const sensNum = await newField(w, 'sens_num', 'number', { classification: 'sensitive' });
    const healthChoice = await newField(w, 'health_choice', 'choice', {
      classification: 'health',
      options: ['A', 'B'],
    });
    const [a, b] = healthChoice.options.map((o) => o.id) as [string, string];
    const owner = await staffOf(w.tn, [...PUBLISH_RIGHTS, 'sensitive_data.view', 'health_data.view']);
    // refused: the new operators (a definition stored below the application, as the draft check would stop it earlier)
    // typed text may be stopped as a value or as an operator; a number or a choice list can only be an operator
    const OP = ['operator_not_allowed'];
    const TEXT = ['operator_not_allowed', 'value_not_allowed'];
    const refusedByPublish: [Json, string[]][] = [
      [fcond('c', sensText, 'contains', { value: 'abc' }), TEXT],
      [fcond('c', sensText, 'eq', { value: 'abc' }), TEXT],
      [fcond('c', sensNum, 'gt', { value: 5 }), OP],
      [fcond('c', sensNum, 'lt', { value: 5 }), OP],
      [fcond('c', healthChoice, 'in', { values: [a, b] }), OP],
    ];
    for (const [step, codes] of refusedByPublish) {
      const { id } = await draftAs(w, owner, steps(fcond('seed', sensNum, 'is_set')));
      await storeBelow(id, steps(step), 'draft');
      expect(codes, `${step.field} ${step.op}`).toContain(await refused(publishAs(w, owner, id)));
    }
    // kept: today's operators on the same fields publish with the right
    for (const step of [
      fcond('c', sensText, 'is_set'),
      fcond('c', sensText, 'is_empty'),
      fcond('c', sensNum, 'gte', { value: 5 }),
      fcond('c', sensNum, 'lte', { value: 5 }),
      fcond('c', sensNum, 'eq', { value: 5 }),
      fcond('c', healthChoice, 'eq', { value: a }),
      fcond('c', healthChoice, 'neq', { value: b }),
    ])
      expect(await lifecycle(w, steps(step), owner), `${step.field} ${step.op}`).toBe('accepted');
    // resume: a live definition carrying a new operator on a sensitive field is not restarted, even by a person with the right
    const id = await live(w, steps(fcond('c', sensText, 'is_set')), owner);
    await pauseAs(w, owner, id);
    await storeBelow(id, steps(fcond('c', sensText, 'contains', { value: 'abc' })));
    expect(['operator_not_allowed', 'value_not_allowed']).toContain(await refused(resumeAs(w, owner, id)));
    const fine = await live(w, steps(fcond('c', sensText, 'is_set')), owner);
    await pauseAs(w, owner, fine);
    expect(await refused(resumeAs(w, owner, fine))).toBe('accepted');
  }, 120_000);

  it('a health condition of today (equals a choice) still publishes AND still runs: the matching lead acts, the other does not', async () => {
    const w = await world('health run');
    const triage = await newField(w, 'triage', 'choice', {
      classification: 'health',
      options: ['Red', 'Green'],
    });
    const [red, green] = triage.options.map((o) => o.id) as [string, string];
    const owner = await staffOf(w.tn, [...PUBLISH_RIGHTS, 'health_data.view']);
    const wf = await live(w, steps(fcond('c', triage, 'eq', { value: red })), owner);
    const hit = await lead(w, { values: { [triage.id]: red } });
    const miss = await lead(w, { values: { [triage.id]: green } });
    await emit(w, hit.id);
    await emit(w, miss.id);
    await drain();
    expect(await stateOf(wf, hit.id)).toBe('completed/');
    expect(await stateOf(wf, miss.id)).toBe('exited/condition_false');
  }, 60_000);

  it('the operator table: ordinary fields gain the new operators, sensitive and health keep exactly today\'s, a click id only asks "is there one"', async () => {
    const { operatorsFor } = await import('../src/platform/automation/conditions.ts');
    const sorted = (x: readonly string[]) => [...x].sort();
    const NEW_TEXT = ['eq', 'neq', 'contains', 'not_contains', 'in', 'not_in', 'is_set', 'is_empty'];
    expect(operatorsFor('text', 'normal', false)).toEqual(expect.arrayContaining(NEW_TEXT));
    expect(operatorsFor('number', 'normal', false)).toEqual(
      expect.arrayContaining(['gt', 'lt', 'gte', 'lte', 'eq', 'neq']),
    );
    expect(operatorsFor('date', 'normal', false)).toEqual(
      expect.arrayContaining(['gt', 'lt', 'gte', 'lte', 'eq']),
    );
    expect(operatorsFor('choice', 'normal', false)).toEqual(
      expect.arrayContaining(['in', 'not_in', 'eq', 'neq']),
    );
    expect(operatorsFor('choice', 'normal', false)).not.toContain('contains');
    expect(operatorsFor('boolean', 'normal', false)).not.toContain('gt');
    for (const cls of ['sensitive', 'health'] as const) {
      expect(sorted(operatorsFor('text', cls, false))).toEqual(sorted(['is_set', 'is_empty']));
      expect(sorted(operatorsFor('number', cls, false))).toEqual(
        sorted(['eq', 'neq', 'gte', 'lte', 'is_set', 'is_empty']),
      );
      expect(sorted(operatorsFor('choice', cls, false))).toEqual(sorted(['eq', 'neq', 'is_set', 'is_empty']));
      expect(sorted(operatorsFor('date', cls, false))).toEqual(
        sorted(['eq', 'gte', 'lte', 'is_set', 'is_empty']),
      );
    }
    expect(sorted(operatorsFor('text', 'normal', true))).toEqual(sorted(['is_set', 'is_empty']));
  });
});

// =================================================================================================================================
describe('personal look-alikes (plan 4): an e-mail or a phone number is refused, and is never repeated', () => {
  const PERSONAL = [
    'jane.doe@example.invalid',
    '+971 50 000 0199',
    '+971500000199',
    '00971500000199',
    '050-000-0199',
    '(050) 000 0199',
    '1234567', // a plain run of 7 digits is refused on a custom field (amendment 3 allows it only on URL values)
  ];
  const FINE = ['implants 2026', 'size 12 crown', 'order 12-34-56-78', 'plan 123456', 'dr. smith'];

  it('refused in a draft and an edit, as `value` and inside `values`; ordinary text and short numbers are accepted', async () => {
    const w = await world('personal');
    const text = await newField(w, 'free', 'text');
    for (const v of PERSONAL) {
      expect(await refused(draftAs(w, w.maker, steps(fcond('c', text, 'contains', { value: v })))), v).toBe(
        'value_personal',
      );
      expect(
        await refused(draftAs(w, w.maker, steps(fcond('c', text, 'in', { values: ['fine', v] })))),
        `values ${v}`,
      ).toBe('value_personal');
    }
    const { id } = await draftAs(w, w.maker, steps(fcond('c', text, 'is_set')));
    expect(
      await refused(editAs(w, w.maker, id, steps(fcond('c', text, 'eq', { value: PERSONAL[0] as string })))),
    ).toBe('value_personal');
    for (const v of FINE)
      expect(await refused(draftAs(w, w.maker, steps(fcond('c', text, 'contains', { value: v })))), v).toBe(
        'accepted',
      );
  }, 60_000);

  it('the refusal repeats nothing: not in the answer, the log or the audit (through HTTP, the whole pipeline)', async () => {
    const w = await world('personal http');
    const text = await newField(w, 'free', 'text');
    const cookie = await sessionFor(w, ['workflows.view', 'workflows.manage']);
    const marker = '+971 50 000 0177';
    const digits = '500000177';
    logLines.length = 0;
    const res = await httpPost(cookie, '/v1/workflows', {
      name: `personal ${seq}`,
      trigger_event: TRIGGER,
      definition: steps(fcond('c', text, 'contains', { value: marker })),
    });
    const body = await res.text();
    expect(res.status, body).toBe(400);
    expect(JSON.parse(body).errors?.[0]?.code).toBe('value_personal');
    expect(body).not.toContain('971');
    expect(body.replaceAll(' ', '')).not.toContain(digits);
    for (const l of logLines) expect(l.replaceAll(' ', '')).not.toContain(digits);
    const audit = JSON.stringify(
      (await root.query('select * from platform.audit_log where tenant_id = $1', [w.tn.tenantId])).rows,
    );
    expect(audit.replaceAll(' ', '')).not.toContain(digits);
    // nothing was stored: a refused draft leaves no workflow row
    expect(
      (
        await root.query('select count(*)::int as n from platform.workflow where tenant_id = $1', [
          w.tn.tenantId,
        ])
      ).rows[0].n,
    ).toBe(0);
  }, 60_000);

  it('limits: 200 characters and 50 values; empty, control characters, duplicates and `values` on a single-value operator are refused', async () => {
    const w = await world('limits');
    const text = await newField(w, 'free', 'text');
    const d = (more: Json, op = 'contains') =>
      refused(draftAs(w, w.maker, steps(fcond('c', text, op, more))));
    expect(await d({ value: 'a'.repeat(200) })).toBe('accepted');
    expect(await d({ value: 'a'.repeat(201) })).toBe('value_too_long');
    expect(await d({ value: `  ${'a'.repeat(200)}  ` })).toBe('accepted'); // counted after trimming
    expect(await d({ value: '   ' })).not.toBe('accepted');
    expect(await d({ value: 'bad\u0007char' })).not.toBe('accepted');
    expect(await d({ values: Array.from({ length: 50 }, (_, i) => `v${i}`) }, 'in')).toBe('accepted');
    expect(await d({ values: Array.from({ length: 51 }, (_, i) => `v${i}`) }, 'in')).toBe('values_invalid');
    expect(await d({ values: [] }, 'in')).toBe('values_invalid');
    expect(await d({ values: ['same', 'same'] }, 'not_in')).toBe('values_invalid');
    expect(await d({ values: ['a', 'b'] }, 'eq')).not.toBe('accepted'); // `values` goes with is one of / is none of only
  }, 60_000);
});

// =================================================================================================================================
describe('real runs (plan 5): through the worker composition, the matching lead acts and no other', () => {
  it('one case per operator family on four leads, with empty values, capitals and outer spaces', async () => {
    const w = await world('runs', { locations: 2 });
    const topic = await newField(w, 'topic', 'text');
    const score = await newField(w, 'score', 'number');
    const visit = await newField(w, 'visit_on', 'date');
    const contactA = await newContact(w); // a person with two leads: the second is the repeated one
    const La = await lead(w, {
      contact: contactA,
      source: 'website',
      category: 'website',
      kind: 'new',
      values: { [topic.id]: 'Teeth WHITENING Package', [score.id]: 5, [visit.id]: '2026-06-10' },
    });
    clock.advance(MIN);
    const Lb = await lead(w, {
      contact: contactA,
      source: 'google_ads',
      category: 'google_ads',
      stage: 'contacted',
      assignee: w.staff.id,
      kind: 'new',
      values: { [topic.id]: 'implant consult', [score.id]: 9 },
    });
    const Lc = await lead(w, {
      loc: w.loc[1],
      category: 'google_ads',
      stage: 'lost',
      reason: 'price',
      kind: 'existing',
    });
    const Ld = await lead(w, {
      source: 'referral',
      category: 'referral',
      stage: 'booked',
      assignee: w.staff.id,
      kind: 'existing',
      values: { [topic.id]: 'Implant Whitening combo', [score.id]: 5, [visit.id]: '2026-06-11' },
    });
    const L = { La, Lb, Lc, Ld };
    // [name, steps, the leads that must act]. Every other lead must end `condition_false`, and nothing is sent for it.
    const cases: [string, Json, (keyof typeof L)[]][] = [
      [
        'stage in',
        fact('c', 'inquiry.stage', 'in', { values: [w.stage.contacted, w.stage.booked] }),
        ['Lb', 'Ld'],
      ],
      [
        'stage not_in',
        fact('c', 'inquiry.stage', 'not_in', { values: [w.stage.contacted] }),
        ['La', 'Lc', 'Ld'],
      ],
      ['stage eq', fact('c', 'inquiry.stage', 'eq', { value: w.stage.lost }), ['Lc']],
      ['reason eq', fact('c', 'inquiry.lost_reason', 'eq', { value: w.reason.price }), ['Lc']],
      [
        'reason neq: no reason is not equal',
        fact('c', 'inquiry.lost_reason', 'neq', { value: w.reason.price }),
        ['La', 'Lb', 'Ld'],
      ],
      ['source eq', fact('c', 'inquiry.source', 'eq', { value: w.source.website }), ['La']],
      ['source is_empty: only a category', fact('c', 'inquiry.source', 'is_empty'), ['Lc']],
      [
        'source category eq',
        fact('c', 'inquiry.source_category', 'eq', { value: 'google_ads' }),
        ['Lb', 'Lc'],
      ],
      ['location eq', fact('c', 'inquiry.location', 'eq', { value: w.loc[1] }), ['Lc']],
      ['assignee eq', fact('c', 'inquiry.assignee', 'eq', { value: w.staff.id }), ['Lb', 'Ld']],
      ['assignee is_empty', fact('c', 'inquiry.assignee', 'is_empty'), ['La', 'Lc']],
      ['existing customer', fact('c', 'inquiry.customer_kind', 'eq', { value: 'existing' }), ['Lc', 'Ld']],
      ['new customer', fact('c', 'inquiry.customer_kind', 'eq', { value: 'new' }), ['La', 'Lb']],
      ['repeated lead', fact('c', 'inquiry.repeated', 'eq', { value: true }), ['Lb']],
      ['not a repeated lead', fact('c', 'inquiry.repeated', 'eq', { value: false }), ['La', 'Lc', 'Ld']],
      [
        'text eq: capitals and outer spaces',
        fcond('c', topic, 'eq', { value: '  teeth whitening PACKAGE ' }),
        ['La'],
      ],
      [
        'text neq: empty is not equal',
        fcond('c', topic, 'neq', { value: 'teeth whitening package' }),
        ['Lb', 'Lc', 'Ld'],
      ],
      ['text contains', fcond('c', topic, 'contains', { value: 'IMPLANT' }), ['Lb', 'Ld']],
      [
        'text not_contains: empty contains nothing',
        fcond('c', topic, 'not_contains', { value: 'implant' }),
        ['La', 'Lc'],
      ],
      ['text in', fcond('c', topic, 'in', { values: ['IMPLANT CONSULT', 'something else'] }), ['Lb']],
      ['text not_in', fcond('c', topic, 'not_in', { values: [' Implant Consult '] }), ['La', 'Lc', 'Ld']],
      ['number gt: equal is not greater', fcond('c', score, 'gt', { value: 5 }), ['Lb']],
      ['number lt: empty is below nothing', fcond('c', score, 'lt', { value: 9 }), ['La', 'Ld']],
      ['number gte (as today)', fcond('c', score, 'gte', { value: 5 }), ['La', 'Lb', 'Ld']],
      ['date gt', fcond('c', visit, 'gt', { value: '2026-06-10' }), ['Ld']],
    ];
    const workflows: [string, string, (keyof typeof L)[]][] = [];
    for (const [name, step, matches] of cases) workflows.push([name, await live(w, steps(step)), matches]);
    for (const l of Object.values(L)) await emit(w, l.id);
    await drain();
    const wrong: string[] = [];
    for (const [name, wf, matches] of workflows)
      for (const [key, l] of Object.entries(L)) {
        const want = matches.includes(key as keyof typeof L) ? 'completed/' : 'exited/condition_false';
        const got = await stateOf(wf, l.id);
        if (got !== want) wrong.push(`${name} on ${key}: ${got} (wanted ${want})`);
      }
    expect(wrong).toEqual([]);
    // nothing was done for a lead that did not match: the `tell` step shows in the history of the matching runs only
    for (const [name, wf, matches] of workflows)
      for (const [key, l] of Object.entries(L))
        expect(
          (await stepLines(wf, l.id)).some((s) => s.startsWith('tell:')),
          `${name} ${key}`,
        ).toBe(matches.includes(key as keyof typeof L));
  }, 240_000);

  it('a condition on a fact blocks, never reads "empty", when the process has no port for it', async () => {
    const w = await world('no port');
    const l = await lead(w, { stage: 'contacted' });
    // the engine of a process that never wired the lead facts: no port in its context
    const verdict = await inTn(w.tn, (tx) =>
      evaluateCondition(
        tx,
        fact('c', 'inquiry.stage', 'not_in', { values: [w.stage.lost] }) as never,
        { entityType: 'inquiry', entityId: l.id },
        { clock, locationId: async () => null },
      ),
    );
    expect(verdict).toEqual({ blocked: 'blocked_unknown_field' });
  });
});

// =================================================================================================================================
describe('fails closed (plan 6, point B): no condition of any kind reads "empty" after an erasure; nothing is sent', () => {
  it('after the Contact is erased, a condition on a field, a lead fact, a visit and a tag each BLOCKS the run (`blocked_record_gone`); a live lead is judged and acts', async () => {
    const w = await world('erased');
    const topic = await newField(w, 'topic', 'text');
    const tag = await inTn(w.tn, (tx) => createTagDefinition(ictx(tx), { code: 'vip', label: 'Vip' }));
    // each of these is TRUE for a lead with nothing left: the very thing that must not send a message
    const flows: [string, string][] = [
      ['field', await live(w, steps(fcond('c', topic, 'is_empty')))],
      ['fact', await live(w, steps(fact('c', 'inquiry.stage', 'not_in', { values: [w.stage.lost] })))],
      [
        'visit',
        await live(
          w,
          steps({ id: 'c', type: 'condition', kind: 'visit', test: 'upcoming_booking', is: 'absent' }),
        ),
      ],
      [
        'tag',
        await live(w, steps({ id: 'c', type: 'condition', kind: 'contact_tag', tag: tag.id, has: false })),
      ],
    ];
    const gone = await lead(w, { stage: 'contacted', values: { [topic.id]: 'something' } });
    const alive = await lead(w, { stage: 'contacted' });
    await inTn(w.tn, (tx) => addContactTag(ictx(tx), gone.contactId, tag.id).then(() => undefined)).catch(
      () => undefined,
    );
    await inTn(w.tn, (tx) =>
      eraseContact(ictx(tx), gone.contactId, {
        keys: fpKeys,
        grants: ERASE_GRANTS,
        hooks: [inquiryErasureHook],
      }),
    );
    await emit(w, gone.id);
    await emit(w, alive.id);
    await drain();
    for (const [kind, wf] of flows) {
      expect(await stateOf(wf, gone.id), `${kind} on the erased lead`).toBe('blocked/blocked_record_gone');
      expect(
        (await stepLines(wf, gone.id)).some((s) => s.startsWith('tell:')),
        `${kind} sent`,
      ).toBe(false);
      expect(await stateOf(wf, alive.id), `${kind} on the live lead`).toBe('completed/'); // the control: the condition itself works
    }
  }, 120_000);

  it('a field archived after publish blocks a NEW operator too (`blocked_unknown_field`), and nothing is sent', async () => {
    const w = await world('archived');
    const topic = await newField(w, 'topic', 'text');
    const wf = await live(w, steps(fcond('c', topic, 'contains', { value: 'implant' })));
    const l = await lead(w, { values: { [topic.id]: 'implant consult' } });
    await inTn(w.tn, (tx) => archiveFieldDefinition(tx, clock, actorOf(), topic.id));
    await emit(w, l.id);
    await drain();
    expect(await stateOf(wf, l.id)).toBe('blocked/blocked_unknown_field');
    expect((await stepLines(wf, l.id)).some((s) => s.startsWith('tell:'))).toBe(false);
  }, 60_000);
});

// =================================================================================================================================
describe('nothing typed or stored leaks (plan 7): not into the history, logs, audit, notices or any answer', () => {
  it('a true run and a blocked run, with a typed word and a stored word, leave neither in any record of what happened', async () => {
    const w = await world('leaks');
    const topic = await newField(w, 'topic', 'text');
    const spare = await newField(w, 'spare', 'text');
    const stage = fact('s', 'inquiry.stage', 'not_in', { values: [w.stage.lost] });
    const okFlow = await live(w, steps(fcond('c', topic, 'contains', { value: TYPED }), stage));
    const gone = await live(w, steps(fcond('c', spare, 'contains', { value: TYPED })));
    const l = await lead(w, {
      stage: 'contacted',
      values: { [topic.id]: `pre ${TYPED} ${STORED} post`, [spare.id]: `${STORED} ${TYPED}` },
    });
    await inTn(w.tn, (tx) => archiveFieldDefinition(tx, clock, actorOf(), spare.id)); // makes `gone` block and notify
    logLines.length = 0;
    await emit(w, l.id);
    await drain();
    expect(await stateOf(okFlow, l.id)).toBe('completed/');
    expect(await stateOf(gone, l.id)).toBe('blocked/blocked_unknown_field');
    // what the definition says is the business's own; what happened is codes and ids only
    const tables = [
      'platform.workflow_run',
      'platform.workflow_run_step',
      'platform.workflow_action_log',
      'platform.audit_log',
      'platform.work_item',
      'platform.business_event',
      'task.task',
    ];
    let rowsSeen = 0;
    for (const table of tables) {
      const rows = (
        await root.query(`select to_jsonb(x)::text as j from ${table} x where x.tenant_id = $1`, [
          w.tn.tenantId,
        ])
      ).rows;
      rowsSeen += rows.length;
      for (const { j } of rows) {
        expect(j, table).not.toContain(TYPED);
        expect(j, table).not.toContain(STORED);
      }
    }
    expect(rowsSeen).toBeGreaterThan(8); // the scan saw real rows (runs, lines, audit, work, events, the blocked notice)
    expect((await stepLines(okFlow, l.id)).sort()).toEqual(
      ['c:condition_true', 's:condition_true', 'tell:done'].sort(),
    );
    // (the composed engine writes its own log lines, which a test cannot reach; the next test reads the engine's log directly)
    for (const line of logLines) {
      expect(line).not.toContain(TYPED); // the process logs the test can reach hold neither word
      expect(line).not.toContain(STORED);
    }
    // the answers of the reading routes: the run, its lines and the list
    const cookie = await sessionFor(w, ['workflows.view', 'sensitive_data.view']);
    const runId = (await root.query('select id from platform.workflow_run where workflow_id = $1', [okFlow]))
      .rows[0].id as string;
    for (const path of [
      `/v1/workflows/${okFlow}/runs/${runId}`,
      `/v1/workflows/${okFlow}/runs`,
      `/v1/workflows/${gone}/runs`,
    ]) {
      const text = await (await httpGet(cookie, path)).text();
      expect(text, path).not.toContain(STORED);
      expect(text, path).not.toContain(TYPED);
    }
  }, 120_000);
});

// =================================================================================================================================
describe('run history (point A): a run with a condition the viewer may not read is not shown to them at all', () => {
  it('the same run read by three viewers: without the field right and without the lead right it answers 404 like an unknown id; with both it is read whole, with the real codes', async () => {
    const w = await world('hidden');
    const secret = await newField(w, 'secret', 'text', { classification: 'sensitive' });
    const score = await newField(w, 'score', 'number');
    const owner = await staffOf(w.tn, [...PUBLISH_RIGHTS, 'sensitive_data.view']);
    const wf = await live(
      w,
      steps(
        fcond('c_secret', secret, 'is_set'),
        fcond('c_open', score, 'gte', { value: 5 }),
        fact('c_fact', 'inquiry.stage', 'neq', { value: w.stage.lost }),
      ),
      owner,
    );
    // a second flow with only a lead fact: it hides from whoever lacks `inquiries.view`
    const factOnly = await live(
      w,
      steps(fact('c_fact', 'inquiry.stage', 'neq', { value: w.stage.lost })),
      owner,
    );
    const l = await lead(w, { stage: 'contacted', values: { [secret.id]: 'confidential', [score.id]: 7 } });
    await emit(w, l.id);
    await drain();
    expect(await stateOf(wf, l.id)).toBe('completed/');
    expect(await stateOf(factOnly, l.id)).toBe('completed/');
    const runOf = async (flow: string) =>
      (await root.query('select id from platform.workflow_run where workflow_id = $1', [flow])).rows[0]
        .id as string;
    const [runId, factRunId] = [await runOf(wf), await runOf(factOnly)];
    const one = async (permissions: string[], flow: string, id: string) =>
      httpGet(await sessionFor(w, permissions), `/v1/workflows/${flow}/runs/${id}`);
    const noField = ['workflows.view', 'inquiries.view'];
    const noLead = ['workflows.view'];
    const both = ['workflows.view', 'inquiries.view', 'sensitive_data.view'];
    const unknown = await one(noField, wf, uuidv7());
    expect(unknown.status).toBe(404);
    const unknownText = await unknown.text();
    for (const [who, perms] of [
      ['no field right', noField],
      ['no lead right', noLead],
    ] as [string, string[]][]) {
      const res = await one(perms, wf, runId);
      expect(res.status, who).toBe(404);
      expect(await res.text(), `${who}: the same answer as an unknown id`).toBe(unknownText);
    }
    // the fact-only automation needs only the lead right
    expect((await one(noLead, factOnly, factRunId)).status).toBe(404);
    expect((await one(noField, factOnly, factRunId)).status).toBe(200);
    // the control: whoever may read everything sees the whole run, with true and false as they were
    const res = await one(both, wf, runId);
    const body = (await res.json()) as Json;
    expect(res.status, JSON.stringify(body)).toBe(200);
    const lines = Object.fromEntries((body.steps as Json[]).map((s) => [s.step_id, s.outcome_code]));
    expect(lines).toMatchObject({
      c_secret: 'condition_true',
      c_open: 'condition_true',
      c_fact: 'condition_true',
      tell: 'done',
    });
    expect(JSON.stringify(body)).not.toContain('condition_hidden');
    // the list agrees
    expect((await readAllRuns(await sessionFor(w, noField), wf)).ids).toEqual([]);
    expect((await readAllRuns(await sessionFor(w, both), wf)).ids).toEqual([runId]);
  }, 120_000);
});

// =================================================================================================================================
describe('what the editor may offer (point C, D): the list of condition fields', () => {
  const validateAgainstContract = (body: unknown) => {
    const schema =
      spec.paths['/v1/workflow-condition-fields']?.get?.responses?.['200']?.content?.['application/json']
        ?.schema;
    expect(schema, 'GET /v1/workflow-condition-fields is not in api/openapi.yaml').toBeDefined();
    const v = ajv.compile({ ...(schema as object), components: spec.components });
    if (!v(body)) throw new Error(`${JSON.stringify(v.errors)} in ${JSON.stringify(body)}`);
  };
  const FACTS = [
    'inquiry.stage',
    'inquiry.lost_reason',
    'inquiry.location',
    'inquiry.assignee',
    'inquiry.source',
    'inquiry.source_category',
    'inquiry.customer_kind',
    'inquiry.repeated',
  ];

  it('offers the lead facts and the ordinary fields this viewer may read; never a sensitive or health field, nor name, phone, e-mail, note or message; no-store', async () => {
    const w = await world('offer');
    const text = await newField(w, 'topic', 'text');
    const score = await newField(w, 'score', 'number');
    const unindexed = await newField(w, 'not_filterable', 'text', { filterable: false });
    const sens = await newField(w, 'sens_text', 'text', { classification: 'sensitive' });
    const sensNum = await newField(w, 'sens_num', 'number', { classification: 'sensitive' });
    const health = await newField(w, 'health_choice', 'choice', {
      classification: 'health',
      options: ['A', 'B'],
    });
    const gone = await newField(w, 'archived_text', 'text');
    await inTn(w.tn, (tx) => archiveFieldDefinition(tx, clock, actorOf(), gone.id));
    // the strongest viewer there is: holds the lead right and every field right. The list still holds none of those fields.
    const cookie = await sessionFor(w, [
      'workflows.view',
      'inquiries.view',
      'sensitive_data.view',
      'health_data.view',
      'clinical_record.view',
    ]);
    const res = await httpGet(cookie, '/v1/workflow-condition-fields');
    const raw = await res.text();
    expect(res.status, raw).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = JSON.parse(raw);
    validateAgainstContract(body);
    const list = body.condition_fields as Json[];
    const ids = list.map((f) => f.id as string);
    expect(ids).toEqual(expect.arrayContaining([...FACTS, ref(text), ref(score)]));
    for (const f of list) {
      expect(Object.keys(f).sort()).toEqual([
        'entity_type',
        'id',
        'label',
        'operators',
        'options_from',
        'type',
      ]);
      expect(f.entity_type).toBe('inquiry');
    }
    for (const bad of [sens, sensNum, health, gone]) expect(ids, bad.key).not.toContain(ref(bad));
    expect(ids).not.toContain(ref(unindexed)); // it could not be published: "not filterable" is not offered
    expect(ids.filter((id) => /(^|[._])(name|phone|e_?mail|note|message)([._]|$)/.test(id))).toEqual([]);
    expect(body.condition_limits).toMatchObject({}); // limits are stated by the platform, not copied by the screen
    expect(JSON.stringify(body.condition_limits)).toContain('200');
    expect(JSON.stringify(body.condition_limits)).toContain('50');
    // operators come from the one rule: ordinary text offers more than "is there one", and a lead fact is a list, not text
    const byId = Object.fromEntries(list.map((f) => [f.id, f]));
    expect(byId[ref(text)].operators).toEqual(
      expect.arrayContaining(['eq', 'neq', 'contains', 'not_contains', 'in', 'not_in', 'is_set', 'is_empty']),
    );
    expect(byId[ref(score)].operators).toEqual(expect.arrayContaining(['gt', 'lt', 'gte', 'lte']));
    expect(byId['inquiry.stage'].operators).toEqual(expect.arrayContaining(['eq', 'neq', 'in', 'not_in']));
    expect(byId['inquiry.stage'].operators).not.toContain('contains');
    // the API refuses what the list does not offer: name, phone, e-mail, note, message of the lead or the Contact
    for (const name of [
      'inquiry.name',
      'inquiry.phone',
      'inquiry.email',
      'inquiry.note',
      'inquiry.message',
      'contact.email',
      'contact.phone',
    ])
      expect(await lifecycle(w, steps(fact('c', name, 'is_set'))), name).not.toBe('accepted');
  }, 120_000);

  it('a viewer without `inquiries.view` is offered no lead fact; without `workflows.view` the route answers 403, without a session 401', async () => {
    const w = await world('offer rights');
    await newField(w, 'topic', 'text');
    const noLeads = JSON.parse(
      await (await httpGet(await sessionFor(w, ['workflows.view']), '/v1/workflow-condition-fields')).text(),
    );
    const ids = (noLeads.condition_fields as Json[]).map((f) => f.id as string);
    for (const f of FACTS) expect(ids, f).not.toContain(f);
    const withLeads = JSON.parse(
      await (
        await httpGet(
          await sessionFor(w, ['workflows.view', 'inquiries.view']),
          '/v1/workflow-condition-fields',
        )
      ).text(),
    );
    expect((withLeads.condition_fields as Json[]).map((f) => f.id)).toEqual(expect.arrayContaining(FACTS));
    expect(
      (await httpGet(await sessionFor(w, ['locations.view']), '/v1/workflow-condition-fields')).status,
    ).toBe(403);
    expect((await fetch(`${http.base}/v1/workflow-condition-fields`)).status).toBe(401);
  }, 60_000);

  it("isolation: tenant A's fields never reach the list of tenant B, and each sees its own", async () => {
    const A = await world('offer iso A');
    const B = await world('offer iso B');
    const fa = await newField(A, 'only_in_a', 'text');
    const fb = await newField(B, 'only_in_b', 'text');
    const rights = ['workflows.view', 'inquiries.view'];
    const idsOf = async (w: World) =>
      (
        JSON.parse(await (await httpGet(await sessionFor(w, rights), '/v1/workflow-condition-fields')).text())
          .condition_fields as Json[]
      ).map((f) => f.id as string);
    const [a, b] = [await idsOf(A), await idsOf(B)];
    expect(a).toContain(ref(fa));
    expect(b).toContain(ref(fb));
    expect(a).not.toContain(ref(fb));
    expect(b).not.toContain(ref(fa));
  }, 60_000);

  it('the catalogue stays the same for every business and holds none of this', async () => {
    const A = await world('catalogue A');
    const B = await world('catalogue B');
    await newField(A, 'secret_topic_a', 'text');
    const read = async (w: World) =>
      (
        await httpGet(await sessionFor(w, ['workflows.view', 'inquiries.view']), '/v1/workflow-catalogue')
      ).json();
    const [ca, cb] = [await read(A), await read(B)];
    expect(ca).toEqual(cb);
    expect(Object.keys(ca)).not.toContain('condition_fields');
    expect(JSON.stringify(ca)).not.toContain('secret_topic_a');
  }, 60_000);
});

// =================================================================================================================================
describe("the engine's own log (plan 7): a blocked run on a typed condition logs the code and the workflow, never the words", () => {
  it('a `contains` condition whose field is archived blocks, is logged and notified, and no line or notice holds the typed or the stored word', async () => {
    const own = new WorkRegistry();
    const ownBus = new EventBus(own, clock);
    const ownAutomation = new AutomationRegistry();
    const lines: string[] = [];
    const noticed: unknown[] = [];
    ownAutomation.registerTrigger({
      name: 'm16b.lead_event',
      module: 'tests',
      eventType: 'm16b.lead_event',
      entityType: 'inquiry',
      guards: ['record_state'],
      expiry: { dropAfterMs: 24 * 3_600_000 },
      idempotencyKey: 'run_step_anchor',
      onLateEvent: 'start',
    });
    ownAutomation.registerAction({
      name: 'm16b_act',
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
    const acted: string[] = [];
    createWorkflowEngine({
      clock,
      registry: own,
      bus: ownBus,
      automation: ownAutomation,
      executor: async (_tx, req) => {
        acted.push(req.run.entityId);
      },
      log: createLogger({
        clock,
        destination: {
          write: (l: string) => {
            lines.push(l);
            return true;
          },
        } as never,
      }).with({
        tenantId: 'platform',
        correlationId: 'm16b-engine',
      }),
      notify: async (_tx, n) => {
        noticed.push(n);
      },
    });
    ownBus.subscribe({ consumer: 'm16b', eventTypes: ['m16b.lead_event'], kind: 'workflow.event' });
    const w = await world('engine log');
    const topic = await newField(w, 'topic', 'text');
    const { id } = await inTn(w.tn, (tx) =>
      createDraft(tx, { access: accessFor(tx, w.publisher), automation: ownAutomation }, clock, {
        name: `m16b-${uuidv7()}`,
        triggerEvent: 'm16b.lead_event',
        definition: {
          steps: [
            fcond('c', topic, 'contains', { value: TYPED }),
            { id: 'act', type: 'action', action: 'assign' },
          ],
        } as never,
      }),
    );
    await inTn(w.tn, (tx) =>
      publishDraft(
        tx,
        {
          clock,
          access: accessFor(tx, w.publisher),
          automation: ownAutomation,
          actor: w.publisher,
          correlationId: uuidv7(),
        },
        id,
      ),
    );
    const l = await lead(w, { values: { [topic.id]: `${STORED} ${TYPED}` } });
    await inTn(w.tn, (tx) => archiveFieldDefinition(tx, clock, actorOf(), topic.id));
    await inTn(w.tn, (tx) =>
      ownBus.emit(tx, {
        type: 'm16b.lead_event',
        origin: 'user',
        entityType: 'inquiry',
        entityId: l.id,
        entityVersion: 1,
        correlationId: uuidv7(),
      }),
    );
    for (let i = 0; i < 40; i++)
      if (
        (await new WorkerPool(t.db, own, clock, { pool: 'b', workerId: 'm16b', concurrency: 2 }).runOnce())
          .length === 0
      )
        break;
    expect(await stateOf(id, l.id)).toBe('blocked/blocked_unknown_field');
    expect(acted).toEqual([]);
    expect(lines.some((x) => x.includes('automation.run_blocked') && x.includes(id))).toBe(true);
    for (const x of [...lines, JSON.stringify(noticed)]) {
      expect(x).not.toContain(TYPED);
      expect(x).not.toContain(STORED);
    }
  }, 60_000);
});

/** A way to book visits in a business: a service, a chair and a staff member who may book. Returns the booking's id. */
async function booker(w: World): Promise<(contactIds: string | string[]) => Promise<string>> {
  const admin = await staffOf(w.tn, ['locations.view', 'contacts.view', 'scheduling.overbook']);
  const [service, resource] = await inTn(w.tn, async (tx) => [
    (
      await tx.db
        .insertInto('platform.booking_service')
        .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 6 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id,
    (
      await tx.db
        .insertInto('platform.bookable_resource')
        .values({ location_id: w.loc[0] as string, name: `Chair ${++seq}` })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id,
  ]);
  let day = 2;
  return (contactIds: string | string[]) =>
    inTn(
      w.tn,
      async (tx) =>
        (
          await createBooking(
            tx,
            {
              clock,
              access: accessFor(tx, admin),
              events: { bus: worker.bus, origin: 'user', correlationId: uuidv7() },
            },
            {
              locationId: w.loc[0] as string,
              serviceId: service,
              startsAt: new Date(Date.UTC(2026, 11, 24 + day++, 9, 0, 0)),
              resourceIds: [resource],
              contactIds: [contactIds].flat(),
            },
          )
        ).id,
    );
}

// =================================================================================================================================
describe('fails closed on contacts, bookings and tasks too (plan 6, point B): the person erased, nothing is judged', () => {
  /** what the engine hands a condition for a run of this record type: every port the composition registered */
  const judgeAs = (w: World, step: unknown, entityType: string, entityId: string) =>
    inTn(w.tn, (tx) => {
      const a = worker.automation as unknown as {
        contactTags(): unknown;
        visits(): unknown;
        recordFacts(t: string): unknown;
        recordPeople?: () => unknown;
      };
      return evaluateCondition(tx, step as never, { entityType, entityId }, {
        clock,
        locationId: async () => null,
        contactTags: a.contactTags(),
        visits: a.visits(),
        facts: a.recordFacts(entityType),
        people: a.recordPeople?.(),
      } as never);
    });
  const THREE = (d: FieldDefinition) =>
    [
      ['is empty', fcond('c', d, 'is_empty')],
      ['is not', fcond('c', d, 'neq', { value: 'zzz' })],
      ['does not contain', fcond('c', d, 'not_contains', { value: 'zzz' })],
    ] as const;
  const erase = (w: World, contactId: string) =>
    inTn(w.tn, (tx) =>
      eraseContact(ictx(tx), contactId, {
        keys: fpKeys,
        grants: ERASE_GRANTS,
        hooks: [inquiryErasureHook, taskErasureHook],
      }),
    );

  it('a contact automation: "is empty", "is not" and "does not contain" on a custom field are blocked after the erasure; a live contact is judged', async () => {
    const w = await world('erased contact run');
    const topic = await newField(w, 'topic', 'text', { entity: 'contact' });
    const make = (value?: string) =>
      inTn(
        w.tn,
        async (tx) =>
          (
            await createContact(ictx(tx), {
              name: `Synthetic Person ${++seq}`,
              locationId: w.loc[0] as string,
              ...(value
                ? {
                    custom: {
                      changes: { [topic.id]: value },
                      grants: await accessFor(tx, w.writer).grants(),
                      catalogue: await catalogueFor(tx, catalogue, 'contact'),
                    },
                  }
                : {}),
            })
          ).id,
      );
    const gone = await make('something');
    const alive = await make();
    await erase(w, gone);
    for (const [name, step] of THREE(topic)) {
      expect(await judgeAs(w, step, 'contact', gone), `${name} on the erased contact`).toEqual({
        blocked: 'blocked_record_gone',
      });
      expect(await judgeAs(w, step, 'contact', alive), `${name} on a live contact`).toBe('true'); // the control: the condition works
    }
  }, 60_000);

  it('a booking automation: the attendee erased, the same three are blocked; a booking of a live person is judged', async () => {
    const w = await world('erased booking run');
    const topic = await newField(w, 'topic', 'text', { entity: 'booking' });
    const book = await booker(w);
    const goneBooking = await book(await newContact(w));
    const aliveBooking = await book(await newContact(w));
    const goneContact = (
      await root.query('select contact_id from platform.booking_attendee where booking_id = $1', [
        goneBooking,
      ])
    ).rows[0].contact_id as string;
    await erase(w, goneContact);
    for (const [name, step] of THREE(topic)) {
      expect(
        await judgeAs(w, step, 'booking', goneBooking),
        `${name} on the booking of the erased person`,
      ).toEqual({
        blocked: 'blocked_record_gone',
      });
      expect(await judgeAs(w, step, 'booking', aliveBooking), `${name} on a live booking`).toBe('true');
    }
  }, 60_000);

  it("a real booking RUN: after the trigger's person is erased the run is blocked and nothing is sent; the booking of a live person acts", async () => {
    const w = await world('erased booking flow');
    const topic = await newField(w, 'topic', 'text', { entity: 'booking' });
    const book = await booker(w);
    const goneBooking = await book(await newContact(w));
    const aliveBooking = await book(await newContact(w));
    const goneContact = (
      await root.query('select contact_id from platform.booking_attendee where booking_id = $1', [
        goneBooking,
      ])
    ).rows[0].contact_id as string;
    await erase(w, goneContact);
    // each of these is TRUE for a booking with no value of its own: exactly what must not send a message
    const flows: [string, string][] = [];
    for (const [name, step] of THREE(topic))
      flows.push([name, await live(w, steps(step), w.publisher, 'booking.created')]);
    for (const id of [goneBooking, aliveBooking])
      await inTn(w.tn, (tx) =>
        worker.bus.emit(tx, {
          type: 'booking.created',
          origin: 'user',
          entityType: 'booking',
          entityId: id,
          entityVersion: 1,
          correlationId: uuidv7(),
        }),
      );
    await drain();
    for (const [name, wf] of flows) {
      expect(await stateOf(wf, goneBooking), `${name} on the erased person's booking`).toBe(
        'blocked/blocked_record_gone',
      );
      expect(
        (await stepLines(wf, goneBooking)).some((x) => x.startsWith('tell:')),
        `${name} sent`,
      ).toBe(false);
      expect(await stateOf(wf, aliveBooking), `${name} on a live booking`).toBe('completed/');
    }
  }, 120_000);

  it('a record that is not there (a deleted task, an unknown id) is `blocked_record_gone`, never "empty"', async () => {
    const w = await world('missing record');
    const topic = await newField(w, 'topic', 'text', { entity: 'task' });
    const taskId = await inTn(w.tn, async (tx) => (await createTask(ictx(tx), { typeCode: 'follow_up' })).id);
    for (const [name, step] of THREE(topic))
      expect(await judgeAs(w, step, 'task', taskId), `${name} before`).toBe('true');
    await root.query('delete from task.task where id = $1', [taskId]);
    for (const id of [taskId, uuidv7()])
      for (const [name, step] of THREE(topic))
        expect(await judgeAs(w, step, 'task', id), `${name} on a missing task`).toEqual({
          blocked: 'blocked_record_gone',
        });
  }, 60_000);

  it('a task automation: a task of an erased person is blocked; a task with no Contact goes on as before', async () => {
    const w = await world('erased task run');
    const topic = await newField(w, 'topic', 'text', { entity: 'task' });
    const person = await newContact(w);
    const mk = (contactId?: string) =>
      inTn(
        w.tn,
        async (tx) =>
          (await createTask(ictx(tx), { typeCode: 'follow_up', ...(contactId ? { contactId } : {}) })).id,
      );
    const ofPerson = await mk(person);
    const alone = await mk();
    await erase(w, person);
    for (const [name, step] of THREE(topic)) {
      expect(await judgeAs(w, step, 'task', ofPerson), `${name} on the task of the erased person`).toEqual({
        blocked: 'blocked_record_gone',
      });
      expect(await judgeAs(w, step, 'task', alone), `${name} on a task with no Contact`).toBe('true');
    }
  }, 60_000);
});

// =================================================================================================================================
describe('"repeated lead" after a merge (plan section 3): blocked while the lead sits on a merged-away Contact, right when the leads were moved together', () => {
  it('the survivor keeps its answer; a lead left on the merged-away Contact blocks (`blocked_no_contact`); a moved lead is the repeated one', async () => {
    const w = await world('merge');
    const repeatedYes = await live(w, steps(fact('c', 'inquiry.repeated', 'eq', { value: true })));
    const repeatedNo = await live(w, steps(fact('c', 'inquiry.repeated', 'eq', { value: false })));
    const [s1, x1, s2, x2] = [
      await newContact(w),
      await newContact(w),
      await newContact(w),
      await newContact(w),
    ];
    const Ls = await lead(w, { contact: s1 });
    clock.advance(MIN);
    const Lx = await lead(w, { contact: x1 });
    clock.advance(MIN);
    const Ls2 = await lead(w, { contact: s2 });
    clock.advance(MIN);
    const Lx2 = await lead(w, { contact: x2 });
    const merge = (loser: string, survivor: string, movers: Parameters<typeof confirmMerge>[2]) =>
      inTn(w.tn, async (tx) => {
        const p = await proposeMerge(ictx(tx), { loserId: loser, survivorId: survivor });
        await confirmMerge(ictx(tx), p.id, movers);
      });
    await merge(x1, s1, {}); // no mover: the lead stays on the merged-away Contact
    await merge(x2, s2, {
      movers: [makeInquiryMergeMover({ reporting: worker.reporting, bus: worker.bus })],
    });
    for (const l of [Ls, Lx, Ls2, Lx2]) await emit(w, l.id);
    await drain();
    const got = async (l: { id: string }) => [
      await stateOf(repeatedYes, l.id),
      await stateOf(repeatedNo, l.id),
    ];
    expect(await got(Ls)).toEqual(['exited/condition_false', 'completed/']);
    expect(await got(Lx)).toEqual(['blocked/blocked_no_contact', 'blocked/blocked_no_contact']);
    expect(await got(Ls2)).toEqual(['exited/condition_false', 'completed/']); // the older lead of the group is still the first
    expect(await got(Lx2)).toEqual(['completed/', 'exited/condition_false']); // moved together: now the repeated one
  }, 120_000);
});

// =================================================================================================================================
describe('run history (point A): one list with runs of several versions and Setups, hidden and shown mixed', () => {
  it('v1 holds a hidden condition, v2 a readable one; a two-Setup automation has one of each: the hidden runs are left out, pages stay full and the cursor meets every shown run once', async () => {
    const w = await world('hidden page');
    const secret = await newField(w, 'secret', 'text', { classification: 'sensitive' });
    const score = await newField(w, 'score', 'number');
    const owner = await staffOf(w.tn, [...PUBLISH_RIGHTS, 'sensitive_data.view']);
    // versions: v1 asks the sensitive field, v2 only the score; the run of each stays pinned to its own version
    const versions = await live(w, steps(fcond('c_secret', secret, 'is_set')), owner);
    const A = await lead(w, { values: { [score.id]: 7 } });
    await emit(w, A.id);
    await drain();
    await editAs(w, owner, versions, steps(fcond('c_open', score, 'gte', { value: 100 })));
    await publishAs(w, owner, versions);
    const later = [];
    for (let i = 0; i < 7; i++) later.push(await lead(w, { values: { [score.id]: i % 2 ? 200 : 7 } }));
    for (const l of later) await emit(w, l.id);
    await drain();
    // Setups: Setup 1 asks the sensitive field, Setup 2 only the score; every lead makes one run in each, so they interleave
    const setups = await live(w, steps(fcond('x', score, 'gte', { value: 1 })), owner);
    await storeBelow(setups, {
      setups: [
        {
          id: 's1',
          title: '',
          mode: 'all',
          conditions: [fcond('c_secret', secret, 'is_set')],
          steps: [TELL],
        },
        {
          id: 's2',
          title: '',
          mode: 'all',
          conditions: [fcond('c_open', score, 'gte', { value: 100 })],
          steps: [TELL],
        },
      ],
    });
    const many = [];
    for (let i = 0; i < 6; i++) many.push(await lead(w, { values: { [score.id]: 7 } }));
    for (const l of many) await emit(w, l.id);
    await drain();
    const blind = await sessionFor(w, ['workflows.view', 'inquiries.view']);
    const sighted = await sessionFor(w, ['workflows.view', 'inquiries.view', 'sensitive_data.view']);
    const all = async (wf: string) =>
      (
        await root.query(
          'select id, setup_id from platform.workflow_run where workflow_id = $1 order by id desc',
          [wf],
        )
      ).rows as { id: string; setup_id: string | null }[];
    // versions flow: only the v1 run is hidden
    const vRuns = await all(versions);
    expect(vRuns).toHaveLength(14); // 1 of v1, 7 + 6 later leads of v2 (every lead starts every automation on this event)
    const v1Run = (
      await root.query('select id from platform.workflow_run where workflow_id = $1 and entity_id = $2', [
        versions,
        A.id,
      ])
    ).rows[0].id as string;
    const blindV = await readAllRuns(blind, versions);
    expect(blindV.ids).toEqual(vRuns.map((r) => r.id).filter((id) => id !== v1Run)); // newest first, the v1 run left out
    expect(blindV.someHidden).toBe(true);
    expect(
      blindV.pageSizes.slice(0, -1).every((n) => n === 3),
      `full pages ${blindV.pageSizes}`,
    ).toBe(true);
    const sightedV = await readAllRuns(sighted, versions);
    expect(sightedV.ids).toEqual(vRuns.map((r) => r.id));
    expect(sightedV.someHidden).toBe(false);
    // setups flow: the s1 runs are hidden, the s2 runs sit between them and are all found once, in full pages
    const sRuns = await all(setups);
    expect(sRuns.length).toBe(12);
    const blindS = await readAllRuns(blind, setups);
    expect(blindS.ids).toEqual(sRuns.filter((r) => r.setup_id === 's2').map((r) => r.id));
    expect(new Set(blindS.ids).size).toBe(blindS.ids.length);
    expect(
      blindS.pageSizes.slice(0, -1).every((n) => n === 3),
      `full pages ${blindS.pageSizes}`,
    ).toBe(true);
    expect(blindS.someHidden).toBe(true);
    const sightedS = await readAllRuns(sighted, setups);
    expect(sightedS.ids).toEqual(sRuns.map((r) => r.id));
    // the reason of a shown run is the real one, and a state filter keeps the same rule
    const body = (await (
      await httpGet(blind, `/v1/workflows/${setups}/runs?limit=50&state=exited`)
    ).json()) as Json;
    for (const r of body.data as Json[]) {
      expect(r.reason).toBe('setup_not_matched');
      expect(sRuns.find((x) => x.id === r.id)?.setup_id).toBe('s2');
    }
    expect(JSON.stringify(body)).not.toContain('condition_hidden');
  }, 180_000);
});

// =================================================================================================================================
describe("office hours on a lead run (`business_hours`): the lead's own Location, its zone and its stored hours decide", () => {
  it("inside and outside the hours of the lead's Location, a Location in another zone, a Location with no hours and one with no locale: the same answer as for a booking", async () => {
    const w = await world('lead hours', { locations: 4 });
    const [ny, tokyo, noHours, noLocale] = w.loc as [string, string, string, string];
    const week = [1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '17:00' }));
    const base = (
      await root.query(
        'select settings, pack_code, pack_version from platform.location_locale where location_id = $1',
        [ny],
      )
    ).rows[0];
    const write = async (loc: string, zone: string, hours: unknown[] | null) => {
      await root.query('update platform.location set time_zone = $2 where id = $1', [loc, zone]);
      await root.query('delete from platform.location_locale where location_id = $1', [loc]);
      if (hours === null) return; // no locale row at all
      await root.query(
        `insert into platform.location_locale (tenant_id, location_id, pack_code, pack_version, settings, updated_at)
         values ($1, $2, $3, $4, jsonb_set(jsonb_set($5::jsonb, '{businessHours}', $6::jsonb), '{holidays}', '[]'::jsonb), $7)`,
        [
          w.tn.tenantId,
          loc,
          base.pack_code,
          base.pack_version,
          JSON.stringify(base.settings),
          JSON.stringify(hours),
          clock.now(),
        ],
      );
    };
    await write(ny, 'America/New_York', week);
    await write(tokyo, 'Asia/Tokyo', week);
    await write(noHours, 'America/New_York', []); // a locale row that stores no opening hours
    await write(noLocale, 'America/New_York', null); // no locale row for this Location
    const open = await live(w, steps({ id: 'h', type: 'condition', kind: 'business_hours', when: 'open' }));
    const closed = await live(
      w,
      steps({ id: 'h', type: 'condition', kind: 'business_hours', when: 'closed' }),
    );
    // what the engine does today for a BOOKING at that Location, asked at the same instant: the lead must get the same
    const forBooking = (loc: string) =>
      inTn(w.tn, (tx) =>
        evaluateCondition(
          tx,
          { id: 'h', type: 'condition', kind: 'business_hours', when: 'open' },
          { entityType: 'booking', entityId: uuidv7() },
          { clock, locationId: async () => loc },
        ),
      );
    const states = (v: unknown): [string, string] =>
      v === 'true'
        ? ['completed/', 'exited/condition_false']
        : v === 'false'
          ? ['exited/condition_false', 'completed/']
          : [
              `blocked/${(v as { blocked: string }).blocked}`,
              `blocked/${(v as { blocked: string }).blocked}`,
            ];
    // Monday 2026-12-28 14:00 UTC is 09:00 in New York (open) and 23:00 in Tokyo (closed);
    // Tuesday 2026-12-29 00:00 UTC is 19:00 Monday in New York (closed) and 09:00 Tuesday in Tokyo (open)
    for (const [at, wantNy, wantTokyo] of [
      ['2026-12-28T14:00:00Z', 'true', 'false'],
      ['2026-12-29T00:00:00Z', 'false', 'true'],
    ] as const) {
      clock.set(at);
      const leads = {
        ny: await lead(w, { loc: ny }),
        tokyo: await lead(w, { loc: tokyo }),
        noHours: await lead(w, { loc: noHours }),
        noLocale: await lead(w, { loc: noLocale }),
      };
      for (const l of Object.values(leads)) await emit(w, l.id);
      await drain();
      const answer = async (l: { id: string }) => [await stateOf(open, l.id), await stateOf(closed, l.id)];
      expect(await forBooking(ny), `booking at New York ${at}`).toBe(wantNy);
      expect(await forBooking(tokyo), `booking at Tokyo ${at}`).toBe(wantTokyo);
      expect(await answer(leads.ny), `lead at New York ${at}`).toEqual(states(wantNy));
      expect(await answer(leads.tokyo), `lead at Tokyo ${at}`).toEqual(states(wantTokyo));
      // a Location with no stored hours and one with no locale: whatever a booking gets, the lead gets
      expect(await answer(leads.noHours), `lead, no hours ${at}`).toEqual(states(await forBooking(noHours)));
      expect(await answer(leads.noLocale), `lead, no locale ${at}`).toEqual(
        states(await forBooking(noLocale)),
      );
      // never "open" without stored hours, never "closed" for a Location the engine cannot read (a message must not go on a guess)
      expect(await forBooking(noLocale), 'no locale row').toEqual({ blocked: 'blocked_no_location' });
      // stored hours that are an empty list: closed all week, as for a booking (so a `closed` flow acts and an `open` flow does not)
      expect(await forBooking(noHours), 'no stored hours').toBe('false');
    }
    // a lead whose record is gone has no Location to ask: blocked, nothing sent (a lead row cannot be without a Location)
    const ghost = uuidv7();
    await emit(w, ghost);
    await drain();
    expect((await stateOf(open, ghost)).startsWith('blocked/')).toBe(true);
    expect((await stateOf(closed, ghost)).startsWith('blocked/')).toBe(true);
  }, 120_000);
});

// =================================================================================================================================
describe('a booking of two people, and records that are not there (review round)', () => {
  const judgeAs = (w: World, step: unknown, entityType: string, entityId: string) =>
    inTn(w.tn, (tx) => {
      const a = worker.automation as unknown as {
        contactTags(): unknown;
        visits(): unknown;
        recordFacts(t: string): unknown;
        recordPeople?: () => unknown;
      };
      return evaluateCondition(tx, step as never, { entityType, entityId }, {
        clock,
        locationId: async () => w.loc[0] as string,
        contactTags: a.contactTags(),
        visits: a.visits(),
        facts: a.recordFacts(entityType),
        people: a.recordPeople?.(),
      } as never);
    });
  const eraseOne = (w: World, contactId: string) =>
    inTn(w.tn, (tx) =>
      eraseContact(ictx(tx), contactId, {
        keys: fpKeys,
        grants: ERASE_GRANTS,
        hooks: [inquiryErasureHook, taskErasureHook],
      }),
    );
  const BLOCKED = { blocked: 'blocked_record_gone' };

  it('two people on one booking: one erased, the condition goes on (the other person is still served); both erased, or the booking gone, it is blocked', async () => {
    const w = await world('two people');
    const topic = await newField(w, 'topic', 'text', { entity: 'booking' });
    const book = await booker(w);
    const [p1, p2, q1, q2] = [
      await newContact(w),
      await newContact(w),
      await newContact(w),
      await newContact(w),
    ];
    const one = await book([p1, p2]); // p1 will be erased, p2 stays
    const both = await book([q1, q2]); // both erased
    const alive = await book([await newContact(w)]);
    await eraseOne(w, p1);
    await eraseOne(w, q1);
    await eraseOne(w, q2);
    const steps3 = [
      fcond('c', topic, 'is_empty'),
      fcond('c', topic, 'neq', { value: 'zzz' }),
      fcond('c', topic, 'not_contains', { value: 'zzz' }),
      { id: 'c', type: 'condition', kind: 'business_hours', when: 'open' },
      { id: 'c', type: 'condition', kind: 'business_hours', when: 'closed' },
    ];
    for (const step of steps3) {
      const label = `${(step as Json).kind} ${(step as Json).op ?? (step as Json).when}`;
      // goes on: a real answer ('true' or 'false'), never a block, while one person is left
      expect(['true', 'false'], `${label} with one person left`).toContain(
        await judgeAs(w, step, 'booking', one),
      );
      expect(['true', 'false'], `${label} on a live booking`).toContain(
        await judgeAs(w, step, 'booking', alive),
      );
      expect(await judgeAs(w, step, 'booking', both), `${label} with both erased`).toEqual(BLOCKED);
    }
    // the booking itself gone (its seats and row deleted by the owner) and a booking that never was
    const deleted = await book([await newContact(w)]);
    // the owner removes the booking row (foreign keys off for this one transaction; what hung on it is left behind)
    try {
      await root.query('begin');
      await root.query("set local session_replication_role = 'replica'");
      await root.query('delete from platform.booking where id = $1', [deleted]);
      await root.query('commit');
    } catch (e) {
      await root.query('rollback');
      throw e;
    }
    for (const id of [deleted, uuidv7()])
      for (const step of steps3)
        expect(
          await judgeAs(w, step, 'booking', id),
          `${(step as Json).op ?? (step as Json).when} on a missing booking`,
        ).toEqual(BLOCKED);
    // a real run: the booking with one person left goes on and acts; the one with both erased is blocked and sends nothing
    const wf = await live(w, steps(fcond('c', topic, 'is_empty')), w.publisher, 'booking.created');
    for (const id of [one, both])
      await inTn(w.tn, (tx) =>
        worker.bus.emit(tx, {
          type: 'booking.created',
          origin: 'user',
          entityType: 'booking',
          entityId: id,
          entityVersion: 1,
          correlationId: uuidv7(),
        }),
      );
    await drain();
    expect(await stateOf(wf, one)).toBe('completed/');
    expect(await stateOf(wf, both)).toBe('blocked/blocked_record_gone');
    expect((await stepLines(wf, both)).some((x) => x.startsWith('tell:'))).toBe(false);
  }, 120_000);

  it('a contact, a booking and a lead that are not there: "is empty", "is not" and "does not contain" are `blocked_record_gone`, never an answer', async () => {
    const w = await world('missing records');
    const fields = {
      contact: await newField(w, 'topic', 'text', { entity: 'contact' }),
      booking: await newField(w, 'topic', 'text', { entity: 'booking' }),
      inquiry: await newField(w, 'topic', 'text'),
    };
    for (const [entity, d] of Object.entries(fields))
      for (const step of [
        fcond('c', d, 'is_empty'),
        fcond('c', d, 'neq', { value: 'zzz' }),
        fcond('c', d, 'not_contains', { value: 'zzz' }),
      ])
        expect(await judgeAs(w, step, entity, uuidv7()), `${entity} ${step.op}`).toEqual(BLOCKED);
    // the lead facts too
    for (const step of [
      fact('c', 'inquiry.stage', 'not_in', { values: [w.stage.lost] }),
      fact('c', 'inquiry.assignee', 'is_empty'),
      fact('c', 'inquiry.repeated', 'eq', { value: false }),
    ])
      expect(await judgeAs(w, step, 'inquiry', uuidv7()), `lead ${step.fact}`).toEqual(BLOCKED);
  }, 60_000);
});

// =================================================================================================================================
describe('run history: a run of a Setup with a condition the viewer may not read is not in the list, and its own address answers 404', () => {
  it('completed, exited and waiting runs are left out of the list, the single run answers like an unknown id, `some_hidden` says so, the counts count only what the viewer may see; a viewer with the right sees all of it', async () => {
    const w = await world('hidden record');
    const secret = await newField(w, 'secret', 'text', { classification: 'sensitive' });
    const score = await newField(w, 'score', 'number');
    const owner = await staffOf(w.tn, [...PUBLISH_RIGHTS, 'sensitive_data.view']);
    const withSecret = await lead(w, { values: { [secret.id]: 'confidential', [score.id]: 7 } });
    const without = await lead(w, { values: { [score.id]: 7 } });
    const flows = {
      hidden: await live(w, steps(fcond('c_secret', secret, 'is_set')), owner), // completes, or exits
      waiting: await live(
        w,
        {
          steps: [
            fcond('c_secret', secret, 'is_set'),
            { id: 'w', type: 'wait', durationMs: 3_600_000 },
            TELL,
          ],
        },
        owner,
      ),
      setups: await live(w, steps(fcond('x', score, 'gte', { value: 1 })), owner),
      open: await live(w, steps(fcond('c_open', score, 'gte', { value: 1 })), owner), // the control: readable
    };
    await storeBelow(flows.setups, {
      setups: [
        {
          id: 's1',
          title: '',
          mode: 'all',
          conditions: [fcond('c_secret', secret, 'is_set')],
          steps: [TELL],
        },
        {
          id: 's2',
          title: '',
          mode: 'all',
          conditions: [fcond('c_open', score, 'gte', { value: 1 })],
          steps: [TELL],
        },
      ],
    });
    for (const l of [withSecret, without]) await emit(w, l.id);
    await drain();
    expect(await stateOf(flows.hidden, withSecret.id)).toBe('completed/');
    expect(await stateOf(flows.hidden, without.id)).toBe('exited/condition_false');
    expect(await stateOf(flows.waiting, withSecret.id)).toBe('waiting/');
    const rows = (
      await root.query(
        'select id, workflow_id, setup_id from platform.workflow_run where workflow_id = any($1::uuid[])',
        [Object.values(flows)],
      )
    ).rows as { id: string; workflow_id: string; setup_id: string | null }[];
    expect(rows.length).toBeGreaterThanOrEqual(8);
    const hiddenInDb = (r: (typeof rows)[number]) =>
      r.workflow_id === flows.hidden ||
      r.workflow_id === flows.waiting ||
      (r.workflow_id === flows.setups && r.setup_id === 's1');
    expect(rows.some(hiddenInDb) && rows.some((r) => !hiddenInDb(r))).toBe(true);

    for (const [who, permissions] of [
      ['without the field right', ['workflows.view', 'inquiries.view']],
      ['without the lead right either', ['workflows.view']],
    ] as [string, string[]][]) {
      const cookie = await sessionFor(w, permissions);
      for (const [name, wf] of Object.entries(flows)) {
        const seen = await readAllRuns(cookie, wf);
        const mine = rows.filter((r) => r.workflow_id === wf);
        const expected = mine
          .filter((r) => !hiddenInDb(r))
          .map((r) => r.id)
          .sort();
        expect(seen.ids.slice().sort(), `${who}: ${name}`).toEqual(expected);
        expect(seen.someHidden, `${who}: ${name} says some are not shown`).toBe(mine.some(hiddenInDb));
        // the address of a left-out run answers exactly like an unknown id; a shown run is still read
        const unknown = await httpGet(cookie, `/v1/workflows/${wf}/runs/${uuidv7()}`);
        for (const r of mine) {
          const one = await httpGet(cookie, `/v1/workflows/${wf}/runs/${r.id}`);
          if (hiddenInDb(r)) {
            expect(one.status, `${who}: hidden run ${name}`).toBe(404);
            expect(await one.text()).toBe(await unknown.clone().text());
          } else expect(one.status, `${who}: shown run ${name}`).toBe(200);
        }
        // the counts per state count exactly the runs this viewer may see (a count that moves tells what the list hides)
        const counted = async (c: string) =>
          Object.values(
            ((await (await httpGet(c, `/v1/workflows/${wf}`)).json()) as Json).run_counts as Record<
              string,
              number
            >,
          ).reduce((sum, n) => sum + n, 0);
        const sightedCookie = await sessionFor(w, [
          'workflows.view',
          'inquiries.view',
          'sensitive_data.view',
        ]);
        expect(await counted(cookie), `${who}: counts of ${name}`).toBe(expected.length);
        expect(await counted(sightedCookie), `counts of ${name} with the right`).toBe(mine.length);
      }
    }
    // a viewer with the right sees every run and never `some_hidden`
    const sighted = await sessionFor(w, ['workflows.view', 'inquiries.view', 'sensitive_data.view']);
    for (const wf of Object.values(flows)) {
      const seen = await readAllRuns(sighted, wf);
      expect(seen.ids.slice().sort()).toEqual(
        rows
          .filter((r) => r.workflow_id === wf)
          .map((r) => r.id)
          .sort(),
      );
      expect(seen.someHidden).toBe(false);
      for (const id of seen.ids)
        expect((await httpGet(sighted, `/v1/workflows/${wf}/runs/${id}`)).status).toBe(200);
    }
    // history lines never say `condition_hidden` any more: a run is shown whole or not at all
    for (const id of rows.map((r) => r.id)) {
      const one = await httpGet(
        sighted,
        `/v1/workflows/${rows.find((r) => r.id === id)?.workflow_id}/runs/${id}`,
      );
      expect(JSON.stringify(await one.json())).not.toContain('condition_hidden');
    }

    // another business learns nothing: tenant A's workflow and runs answer 404 like unknown ids for tenant B, and tenant B,
    // with the same shape of automation, sees its own runs (so "nothing" is not just an empty list)
    const w2 = await world('hidden record other');
    const secret2 = await newField(w2, 'secret', 'text', { classification: 'sensitive' });
    const owner2 = await staffOf(w2.tn, [...PUBLISH_RIGHTS, 'sensitive_data.view']);
    const own = await live(w2, steps(fcond('c_secret', secret2, 'is_set')), owner2);
    const l2 = await lead(w2, { values: { [secret2.id]: 'confidential' } });
    await emit(w2, l2.id);
    await drain();
    const b = await sessionFor(w2, ['workflows.view', 'inquiries.view', 'sensitive_data.view']);
    const bBlind = await sessionFor(w2, ['workflows.view', 'inquiries.view']);
    const unknownList = await httpGet(b, `/v1/workflows/${uuidv7()}/runs`);
    const foreignList = await httpGet(b, `/v1/workflows/${flows.hidden}/runs`);
    expect(foreignList.status).toBe(404);
    expect(await foreignList.text()).toBe(await unknownList.text());
    const foreignRun = await httpGet(b, `/v1/workflows/${own}/runs/${rows[0]?.id}`);
    expect(foreignRun.status).toBe(404);
    expect((await readAllRuns(b, own)).ids).toHaveLength(1);
    const blind2 = await readAllRuns(bBlind, own);
    expect(blind2.ids).toHaveLength(0);
    expect(blind2.someHidden).toBe(true);
  }, 180_000);
});

// =================================================================================================================================
describe('look-alikes in other scripts and the real text comparison (review round)', () => {
  const D = (digits: string, from: number) =>
    [...digits].map((d) => String.fromCodePoint(from + Number(d))).join('');
  const NUMBER = '0500000199';
  const LOOK_ALIKES: [string, string][] = [
    ['full-width digits', D(NUMBER, 0xff10)],
    ['full-width at sign', 'jane\uff20example.invalid'],
    ['Arabic-Indic digits', D(NUMBER, 0x0660)],
    ['Persian digits', D(NUMBER, 0x06f0)],
    ['Devanagari digits', D(NUMBER, 0x0966)],
    ['zero-width space between digits', '0500\u200b0001\u200b99'],
    ['soft hyphen between digits', '0500\u00ad0001\u00ad99'],
    ['word joiner between digits', '+971\u2060500\u2060000\u2060199'],
    ['byte order mark between digits', '0500\ufeff000\ufeff199'],
    ['en dash between digit groups', '050\u2013000\u20130199'],
    ['slash between digit groups', '050/000/0199'],
    ['underscore between digit groups', '050_000_0199'],
    ['hyphen between digit groups', '050-000-0199'],
    ['Arabic-Indic digits with slashes', '\u0660\u0665\u0660/\u0660\u0660\u0660/\u0660\u0661\u0669\u0669'],
    ['a date next to a phone number', '2026-12-24 050-000-0199'],
    ['groups with a year that is not 19xx or 20xx, dashes', '05-01-2345-6789'],
    ['groups with spaces, 4 groups', '12 03 4567 89'],
    ['groups with spaces, mixed sizes', '0501 12 12 567'],
    ['groups with spaces, 4 digits in the middle', '07 11 2345 678'],
  ];

  it('refused in every script: full-width, Arabic-Indic, Persian and Devanagari digits, and invisible characters between digits; ordinary Arabic and Hindi text is accepted', async () => {
    const w = await world('scripts');
    const text = await newField(w, 'free', 'text');
    for (const [name, v] of LOOK_ALIKES) {
      expect(
        await refused(draftAs(w, w.maker, steps(fcond('c', text, 'contains', { value: v })))),
        name,
      ).toBe('value_personal');
      expect(
        await refused(draftAs(w, w.maker, steps(fcond('c', text, 'in', { values: ['fine', v] })))),
        `${name} in values`,
      ).toBe('value_personal');
    }
    for (const fine of [
      'عرض زراعة الأسنان لهذا الشهر',
      'दांतों का इलाज और सफाई',
      'ａｂｃ campaign',
      'ご予約はこちら',
      '2026-12-24',
      '24/12/2026',
      'summer_2026_12',
      'promo_2026_12_24_v2',
      'sale 2026-12-01/2026-12-31',
    ])
      expect(
        await refused(draftAs(w, w.maker, steps(fcond('c', text, 'contains', { value: fine })))),
        fine,
      ).toBe('accepted');
  }, 60_000);

  it('text is compared after NFKC and lower case on both sides: a full-width letter equals its plain one, in a real run', async () => {
    const w = await world('nfkc');
    const topic = await newField(w, 'topic', 'text');
    const wf = await live(w, steps(fcond('c', topic, 'eq', { value: '\uff29mplant' }))); // full-width capital I
    const plain = await lead(w, { values: { [topic.id]: 'implant' } });
    const wide = await lead(w, { values: { [topic.id]: '\uff29\uff2d\uff30\uff2c\uff21\uff2e\uff34' } }); // full-width IMPLANT
    const other = await lead(w, { values: { [topic.id]: 'implants' } });
    for (const l of [plain, wide, other]) await emit(w, l.id);
    await drain();
    expect(await stateOf(wf, plain.id)).toBe('completed/');
    expect(await stateOf(wf, wide.id)).toBe('completed/');
    expect(await stateOf(wf, other.id)).toBe('exited/condition_false');
  }, 60_000);
});

// =================================================================================================================================
describe('typed values on a field the author cannot read, in a draft (review round)', () => {
  it('the answer is `value_not_allowed`, the same as for a field that is not there, whether the author holds the right or not', async () => {
    const w = await world('author');
    const sens = await newField(w, 'sens_text', 'text', { classification: 'sensitive' });
    const health = await newField(w, 'health_text', 'text', { classification: 'health' });
    const reader = await staffOf(w.tn, [
      'workflows.manage',
      'sensitive_data.view',
      'health_data.view',
      'clinical_record.view',
    ]);
    const attempt = (who: Actor, target: string) =>
      wholeAnswer(draftAs(w, who, steps(fcond('c', target, 'contains', { value: 'abc' }))));
    const missing = await attempt(w.maker, ghostField());
    expect(JSON.parse(missing).extra.errors[0].code).toBe('value_not_allowed');
    for (const target of [ref(sens), ref(health)]) {
      expect(await attempt(w.maker, target), 'an author who cannot read it').toBe(missing);
      expect(
        await attempt(reader, target),
        'an author who can read it: a class rule, not a rights rule',
      ).toBe(missing);
    }
  }, 60_000);
});

// =================================================================================================================================
describe('a fact that delivers a Date, and a group booking with an erased person and a step after the condition (review round)', () => {
  it("a `date` fact read as a Date compares with eq, gt, lt, in and not_in on the calendar day, never on the server's zone", async () => {
    const w = await world('date fact');
    const day = (iso: string) => ({
      entityType: 'thing',
      facts: async () => [
        {
          field: {
            id: 'thing.day',
            module: 'tests',
            entity: 'thing',
            type: 'date' as const,
            label: 'Day',
            permission: null,
            classification: 'normal' as const,
          },
        },
      ],
      liveOptions: async () => new Set<string>(),
      read: async () => new Date(iso),
    });
    const ask = (iso: string, op: string, more: Json) =>
      inTn(w.tn, (tx) =>
        evaluateCondition(
          tx,
          { id: 'c', type: 'condition', kind: 'fact', fact: 'thing.day', op, ...more } as never,
          { entityType: 'thing', entityId: uuidv7() },
          { clock, locationId: async () => null, facts: day(iso) } as never,
        ),
      );
    for (const iso of ['2026-06-10T00:00:00Z', '2026-06-10T23:30:00Z']) {
      expect(await ask(iso, 'eq', { value: '2026-06-10' }), `${iso} eq`).toBe('true');
      expect(await ask(iso, 'eq', { value: '2026-06-11' }), `${iso} eq other day`).toBe('false');
      expect(await ask(iso, 'gt', { value: '2026-06-09' }), `${iso} gt`).toBe('true');
      expect(await ask(iso, 'gt', { value: '2026-06-10' }), `${iso} gt the same day`).toBe('false');
      expect(await ask(iso, 'lt', { value: '2026-06-11' }), `${iso} lt`).toBe('true');
      expect(await ask(iso, 'lt', { value: '2026-06-10' }), `${iso} lt the same day`).toBe('false');
      // a date offers no `in`: it is refused as an unknown operator, never answered (not true for anyone by accident)
      expect(await ask(iso, 'in', { values: ['2026-06-10', '2026-07-01'] }), `${iso} in`).toEqual({
        blocked: 'blocked_unknown_operator',
      });
      expect(await ask(iso, 'not_in', { values: ['2026-06-11'] }), `${iso} not_in`).toEqual({
        blocked: 'blocked_unknown_operator',
      });
    }
  }, 60_000);

  it('a group booking with one person erased: the run goes on, a tag step tags the others only, a task step makes its one task for the visit', async () => {
    const w = await world('group steps');
    const topic = await newField(w, 'topic', 'text', { entity: 'booking' });
    const tag = await inTn(w.tn, (tx) => createTagDefinition(ictx(tx), { code: 'group', label: 'Group' }));
    const book = await booker(w);
    const [gone, stays1, stays2] = [await newContact(w), await newContact(w), await newContact(w)];
    const visit = await book([gone, stays1, stays2]);
    await inTn(w.tn, (tx) =>
      eraseContact(ictx(tx), gone, {
        keys: fpKeys,
        grants: ERASE_GRANTS,
        hooks: [inquiryErasureHook, taskErasureHook],
      }),
    );
    const tagFlow = await live(
      w,
      {
        steps: [
          fcond('c', topic, 'is_empty'),
          { id: 'tag', type: 'action', action: 'tag_or_list', params: { op: 'add', tag_id: tag.id } },
        ],
      },
      w.publisher,
      'booking.created',
    );
    const taskFlow = await live(
      w,
      {
        steps: [
          fcond('c', topic, 'is_empty'),
          { id: 'mk', type: 'action', action: 'create_task', params: { type_code: 'follow_up' } },
        ],
      },
      w.publisher,
      'booking.created',
    );
    await inTn(w.tn, (tx) =>
      worker.bus.emit(tx, {
        type: 'booking.created',
        origin: 'user',
        entityType: 'booking',
        entityId: visit,
        entityVersion: 1,
        correlationId: uuidv7(),
      }),
    );
    await drain();
    const tagged = async (id: string) =>
      inTn(w.tn, async (tx) => (await tagsOfContact(tx, id)).map((x) => x.code));
    // what happens, as the code does it today (reported): the condition is not blocked while someone is left ...
    expect(await stateOf(tagFlow, visit)).toBe('completed/');
    expect(await stateOf(taskFlow, visit)).toBe('completed/');
    // ... the tag reaches the people who are still there and the erased person gets nothing ...
    expect(await tagged(stays1)).toEqual(['group']);
    expect(await tagged(stays2)).toEqual(['group']);
    expect(await tagged(gone)).toEqual([]);
    // ... and the task step makes its single task for the visit, not one per person
    const tasks = (
      await root.query('select count(*)::int as n from task.task where booking_id = $1', [visit])
    ).rows[0].n;
    expect(tasks).toBe(1);
  }, 120_000);
});
