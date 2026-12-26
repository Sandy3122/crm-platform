// Proof A1, M7 report ROUTES (claude/14 §2(a); PADR-003, 019, 052). The named gap this closes: every M7 report
// route had two-tenant tests in its own file, and none of them was in an A1 coverage list, so a new report route
// could be added and nobody would notice it was never checked across tenants.
//
// A report is the easiest place for a tenant leak to hide, because its answer is numbers rather than records: a
// wrong number reads as a business fact, not as another clinic's data. So both tenants here hold a rollup row for
// EVERY declared rollup kind, in the same period and under the same dimension, and tenant B's numbers are unique
// values that appear nowhere else. A reader of tenant A then calls every report route, and B's numbers, Location
// ids and tenant id must appear in none of the answers.
//
// The coverage list is read from `api/openapi.yaml`, the contract, NOT from one route file: the first version of this
// proof read `routes/reports.ts` with a regular expression and so never knew about the three report routes that
// modules register (isolation audit 2026-12-06, M-3). Every declared report path must now appear either in ROUTES
// (checked here) or in ELSEWHERE (checked by a named test file, which this proof opens and reads), so a report route
// added to the contract without a cross-tenant case fails this proof rather than passing unseen.
//
// Every case must be able to FAIL (isolation audit 2026-12-06, M-2). Three of the routes answered tenant A with an
// empty list, so "B's number is not in the answer" was true of an empty answer and proved nothing: `/lost-reasons`
// because its rollup dimension must read `reason:<key>` and the proof wrote `meta_ads`, `/workflows` because it reads
// workflow runs and not rollups, and `/queues` because its counts come from dead work items and need
// `integrations.view`. All three are now seeded, every route asserts tenant A's OWN marker, and each answer is
// compared byte for byte against the one tenant A got BEFORE tenant B had any data at all.
//
// The custom-field breakdown (`/v1/reports/breakdown/inquiries`, M7-12) reads leads and their field values live, not
// rollups, so both tenants also hold a filterable choice field with the same key and leads under it: A's option label
// is A's marker, B's is B's. A counts its own leads only, and neither tenant's reader can count the other's field (the
// answer is `omitted`, the same as a field that does not exist).
// Synthetic data only.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions, registerContactRoutes } from '../../src/modules/contact/index.ts';
import { registerInquiryPermissions, registerInquiryRoutes } from '../../src/modules/inquiry/index.ts';
import { addUrlValue, addUrlValueMap } from '../../src/modules/inquiry/tracking.ts';
import { registerIntegrationPermissions } from '../../src/modules/integration/index.ts';
import { reservationExpireKind } from '../../src/platform/booking/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { feedSequencerKind } from '../../src/platform/feed/index.ts';
import { createFieldDefinition } from '../../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { platformPermissions } from '../../src/platform/policy/index.ts';
import type { RollupKind } from '../../src/platform/reporting/index.ts';
import {
  ACTIVITY_ORIGIN,
  CONTACT_LTV,
  FUNNEL_ACTIVITY,
  FUNNEL_SOURCE,
  INQUIRY_ATTRIBUTION,
  INQUIRY_LOST,
  INQUIRY_OUTCOME,
  REFERRAL_COUNTS,
  REVENUE_SOURCE,
} from '../../src/platform/reporting/index.ts';
import { WorkRegistry } from '../../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testKeys } from '../support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: proof responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
/** the revenue switch ON, so the two money routes answer rather than 403: a 403 would prove nothing about leaks */
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let readerA: string; // every report permission, tenant-wide, in A only
let bothTenants: { cookieA: string; cookieB: string }; // one identity with a Membership in A and in B
const clock = new TestClock('2026-11-20T09:00:00Z');
const MONTH = '2026-06-01';
const AS_OF = new Date('2026-11-19T06:00:00Z');

/** Every rollup kind the platform declares. A new kind belongs here, or its route is read without a leak case. */
const KINDS: RollupKind[] = [
  FUNNEL_ACTIVITY,
  REFERRAL_COUNTS,
  FUNNEL_SOURCE,
  INQUIRY_OUTCOME,
  INQUIRY_LOST,
  INQUIRY_ATTRIBUTION,
  ACTIVITY_ORIGIN,
  REVENUE_SOURCE,
  CONTACT_LTV,
];

/**
 * Tenant B's numbers, one per kind. Each is unique and far from anything A's rows could produce by a sum, an
 * average or rounding, so finding one in an answer to A is a leak and not a coincidence. B's dimension carries a
 * marker too, because a dimension is a label the answer prints (a source, an origin, a referrer, a lost reason).
 */
const B_MARK = 918_273;
const B_DIMENSION = 'b_leak_918273';
/**
 * Tenant A's own marker, equally unique. Every route must show it: a route that answers A with nothing cannot leak
 * B's numbers either, so without this the case passes on an empty answer and proves nothing (audit M-2).
 */
const A_MARK = 314_159;
const A_DIMENSION = 'a_own_314159';
/** Dead work items per tenant. A leak would give A five or eight, never exactly three. */
const A_DEAD = 3;
const B_DEAD = 5;

/** Each route's answer to tenant A taken while tenant B held no data at all, with the clock's own fields masked. */
const alone: Record<string, string> = {};

/** `data_as_of` and `retained_from` move with the clock, not with the data: they are not evidence of a leak. */
const mask = (body: string) =>
  body
    .replace(/"data_as_of":"[^"]*"/g, '"data_as_of":"<masked>"')
    .replace(/"retained_from":"[^"]*"/g, '"retained_from":"<masked>"');

const steps = (n: number) => ({ inquiries: n, booked: n, attended: n });

/**
 * The dimension each kind's reader can actually parse. `inquiry_lost` keys its cell `reason:<key>` and drops a cell
 * it cannot parse without a word (`parseLostKey`), which is how `/lost-reasons` came to answer an empty list in the
 * first version of this proof and pass every leak check on it.
 */
function dimensionFor(kind: RollupKind, marker: string): string {
  if ((kind.dimensions?.length ?? 0) === 0) return '';
  return kind.name === 'inquiry_lost' ? `reason:${marker}` : marker;
}

/** Each kind's own value shape, as its reader expects it: a wrong shape would 500 and prove nothing. */
function valuesFor(kind: RollupKind, n: number): Json {
  switch (kind.name) {
    case 'funnel_activity':
      return { ...steps(n), revenue: { AED: n } };
    case 'referral_counts':
      // the referral rollup stores ids under `<step>:<patient kind>`; the report counts them per referrer
      return { ids: { 'enquiries:new': [uuidv7()], 'booked:new': [uuidv7()] } };
    case 'funnel_source':
      return { activity: steps(n), cohort: steps(n), imported: steps(0), ruleVersions: [1] };
    case 'inquiry_outcome':
      return {
        total: n,
        open: n,
        won: 0,
        lost: 0,
        lostBy: { explicit: 0, inactivity: 0, automation: 0 },
        ruleVersions: [1],
      };
    case 'inquiry_lost':
      return { lost: n };
    case 'inquiry_attribution':
      return { activity: steps(n), cohort: steps(n) };
    case 'activity_origin':
      return { stageChanges: n, referrerChanges: n, tasksCreated: n };
    case 'revenue_source':
      return { revenue: { AED: n }, invoices: n, linkMethods: { exact: n }, rebooked: 0, groupBooking: 0 };
    case 'contact_ltv':
      return { contacts: n, revenue: { AED: n }, invoices: n, payingContacts: n };
    default:
      throw new Error(`a1-m7-routes: no value shape for the rollup kind ${kind.name}`);
  }
}

async function putRollup(
  tenant: Tenant,
  kind: RollupKind,
  locationId: string,
  dimension: string,
  values: Json,
) {
  await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    await db
      .insertInto('platform.rollup')
      .values({
        kind: kind.name,
        definition_version: kind.definitionVersion,
        period: MONTH,
        location_id: locationId,
        dimension,
        values: JSON.stringify(values),
        data_as_of: AS_OF,
      })
      .execute();
  });
}

/** Every permission a report route asks for, so a 403 never stands in for "no leak" in this proof. */
const PERMS = [
  'locations.view',
  'reports.view',
  'reports.portfolio',
  'revenue.view',
  'referral_report.view',
  'referral_report.close',
  'workflows.view',
  'inquiries.view',
  'contacts.view',
  // without these two the dead-item queues return [] and `/v1/reports/queues` has no count to leak (audit M-2)
  'integrations.view',
  'integrations.manage',
];

/** Workflow runs and dead work items: what `/v1/reports/workflows` and `/v1/reports/queues` actually read. */
const WORKFLOW_IDS = { a: uuidv7(), b: uuidv7() };
const RUN_AT = new Date('2026-06-14T10:00:00Z'); // inside MONTH, and inside the retained window of `clock`

async function putWorkflowRun(tenant: Tenant, workflowId: string, reason: string) {
  await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    // the run points at a workflow of its own tenant, and its NAME is the marker the report prints
    await sql`
      insert into platform.workflow (id, name, trigger_event, definition, created_at)
      values (${workflowId}, ${`wf ${reason}`}, 'inquiry.created', '{}'::jsonb, ${RUN_AT})`.execute(db);
    await sql`
      insert into platform.workflow_run (workflow_id, workflow_version, entity_type, entity_id, trigger_event_id,
                                         trigger_entity_version, origin, chain_depth, state, reason,
                                         correlation_id, created_at, updated_at)
      values (${workflowId}, 1, 'inquiry', ${uuidv7()}, ${uuidv7()}, 1, 'automation', 0, 'completed',
              ${reason}, ${uuidv7()}, ${RUN_AT}, ${RUN_AT})`.execute(db);
  });
}

async function putDeadItems(tenant: Tenant, howMany: number) {
  await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    for (let i = 0; i < howMany; i++)
      await sql`
        insert into platform.work_item (kind, pool, priority, not_before, state, correlation_id, created_at)
        values (${reservationExpireKind(clock).name}, 'b', 1, ${RUN_AT}, 'dead', ${uuidv7()}, ${RUN_AT})`.execute(
        db,
      );
  });
}

/** The breakdown's field in each tenant: the same key, and an option whose label is that tenant's marker. */
const FIELD: { a?: string; b?: string } = {};
/** M16-09: the one stage each tenant marks as qualified (GET /v1/reports/campaigns/qualified-stages) */
const STAGE: { a?: string; b?: string } = {};
/** Leads under each tenant's field. A leak would give A five; a broken read would give it none. */
const A_LEADS = 2;
const B_LEADS = 3;
/** The leads are created now, by the clock, so the breakdown asks for the clock's month (not MONTH, a rollup period). */
const BREAKDOWN_MONTH = '2026-11-01';

const catalogue = registerInquiryPermissions(
  registerContactPermissions(registerIntegrationPermissions(platformPermissions())),
);

/** A filterable choice field of the tenant's own, and `howMany` leads holding its one option. */
async function putFieldLeads(tenant: Tenant, marker: string, howMany: number): Promise<string> {
  const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
  const field = await t.db.withTenant(tenant.tenantId, (tx) =>
    createFieldDefinition(tx, clock, catalogue, actor, {
      entityType: 'inquiry',
      permission: null,
      key: 'a1_breakdown',
      label: 'A1 breakdown',
      type: 'choice',
      filterable: true,
      options: [{ label: marker }],
    }),
  );
  const option = field.options[0]?.id as string;
  // M16-09: the campaign report groups by a field that has a mapping of a URL value (the groups list shows only such fields)
  await t.db.withTenant(tenant.tenantId, async (tx) => {
    const c = { tx, clock, actor };
    await addUrlValue(c, { name: 'a1_theme' });
    await addUrlValueMap(c, {
      urlName: 'a1_theme',
      fieldId: field.id,
      optionId: option,
      match: 'exact',
      pattern: 'a1-theme',
    });
  });
  const writer = await makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, clock.now(), [
    'locations.view',
    'contacts.view',
    'contacts.manage',
    'inquiries.view',
    'inquiries.manage',
    'inquiry_settings.manage',
  ]);
  // the stage this tenant marks as qualified: its id is what the route answers, and the other tenant's answer must not hold it
  const marked = await post(writer, '/v1/inquiry-stages', {
    key: 'a1_marked',
    label: 'A1 marked',
    category: 'open',
    counts_as_qualified: true,
  });
  expect(marked.status, await marked.clone().text()).toBe(201);
  STAGE[marker === A_DIMENSION ? 'a' : 'b'] = ((await marked.json()) as Json).id as string;
  const locationId = tenant.locationIds[0] as string;
  for (let i = 0; i < howMany; i++) {
    const c = await post(writer, '/v1/contacts', {
      name: `A1 Breakdown Person ${i}`,
      location_id: locationId,
    });
    expect(c.status, await c.clone().text()).toBe(201);
    const contactId = ((await c.json()) as Json).id as string;
    const l = await post(writer, '/v1/inquiries', {
      contact_id: contactId,
      location_id: locationId,
      custom_fields: { a1_breakdown: option },
    });
    expect(l.status, await l.clone().text()).toBe(201);
  }
  return field.id;
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  const registry = new WorkRegistry();
  // the two the server itself needs, then the one this proof counts: `reservationExpireKind`'s dead-letter owner is
  // the clinic, so a dead item of that kind is a number `/v1/reports/queues` must keep to its own tenant
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(reservationExpireKind(clock));
  // `integrations.view` belongs to the integration module, and a permission outside the catalogue grants NOTHING
  // (loadGrants drops it without a word), which is why the dead-item queues answered with no count at all
  // the contact and inquiry routes too: the custom-field breakdown is an inquiry route, and its leads are made through the API
  api = await startApi(t.db, clock, {
    reports: { revenueVisible: true },
    registry,
    permissions: catalogue,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions: catalogue });
      registerInquiryRoutes(server.app, server.pipeline, { clock, registry, permissions: catalogue });
    },
  });
  A = await makeTenant(t.db, 'A1 M7 routes A', 'AE');
  B = await makeTenant(t.db, 'A1 M7 routes B', 'IN');
  const locA = A.locationIds[0] as string;
  const locB = B.locationIds[0] as string;
  // TENANT A ONLY, to begin with: every route is read now, while tenant B holds nothing at all, and those answers
  // are the ones every later answer is compared against (audit M-2). A check that B's number is absent cannot tell
  // an isolated answer from a broken one; a check that the answer did not CHANGE when B's data arrived can.
  for (const kind of KINDS) {
    await putRollup(A, kind, locA, dimensionFor(kind, A_DIMENSION), valuesFor(kind, A_MARK));
  }
  await putWorkflowRun(A, WORKFLOW_IDS.a, A_DIMENSION);
  await putDeadItems(A, A_DEAD);
  FIELD.a = await putFieldLeads(A, A_DIMENSION, A_LEADS);
  const reader = await addStaffMember(t.db, keys, {
    tenantId: A.tenantId,
    email: 'a1m7-reader@example.invalid',
  });
  readerA = await makeSession(t.db, A.tenantId, reader.membershipId, clock.now(), PERMS);
  for (const r of ROUTES) {
    if (r.method === 'POST') continue;
    const res = await get(readerA, r.path, queryOf(r));
    expect(res.status, `${r.path} before B exists: ${await res.clone().text()}`).toBe(200);
    alone[r.path] = mask(await res.text());
  }
  // NOW tenant B exists, with the same kinds, the same period and its own markers
  for (const kind of KINDS) {
    await putRollup(B, kind, locB, dimensionFor(kind, B_DIMENSION), valuesFor(kind, B_MARK));
  }
  await putWorkflowRun(B, WORKFLOW_IDS.b, B_DIMENSION);
  await putDeadItems(B, B_DEAD);
  FIELD.b = await putFieldLeads(B, B_DIMENSION, B_LEADS);
  // the control for the portfolio report: ONE identity with a usable Membership in both tenants
  const inA = await addStaffMember(t.db, keys, {
    tenantId: A.tenantId,
    email: 'a1m7-group@example.invalid',
  });
  // the same e-mail, so the same identity: ensureIdentity keys an identity by its e-mail hash
  const inB = await addStaffMember(t.db, keys, {
    tenantId: B.tenantId,
    email: 'a1m7-group@example.invalid',
  });
  expect(inB.identityId).toBe(inA.identityId);
  await grantPermissions(t.db, B.tenantId, { kind: 'membership', id: inB.membershipId }, PERMS);
  bothTenants = {
    cookieA: await makeSession(t.db, A.tenantId, inA.membershipId, clock.now(), PERMS),
    cookieB: await makeSession(t.db, B.tenantId, inB.membershipId, clock.now(), PERMS),
  };
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const RANGE = `from=${MONTH}&to=${MONTH}`;

/**
 * Every report route this proof reads itself, with the query it needs and - the part the audit added - what tenant
 * A's OWN data must look like in the answer. `mine` is not a nicety: it is what makes the leak check next to it
 * able to fail. Three of these routes used to answer an empty list, and an empty list contains no leak.
 */
const ROUTES: {
  path: string;
  /** a function when the query needs something made in `beforeAll` (the breakdown's field id) */
  query?: string | (() => string);
  method?: 'POST';
  mine?: (body: Json, raw: string) => void;
}[] = [
  { path: '/v1/reports/funnel', query: RANGE },
  {
    path: '/v1/reports/referrals',
    query: `month=${MONTH}`,
    // the referral rollup stores ids, not numbers, so A's marker here is the referrer the cell is keyed by
    mine: (b) => expect(b.data.map((r: Json) => r.referrer_id)).toContain(A_DIMENSION),
  },
  { path: '/v1/reports/referrals/:month/close', method: 'POST' },
  { path: '/v1/reports/portfolio', query: RANGE },
  { path: '/v1/reports/outcomes', query: RANGE },
  { path: '/v1/reports/funnel-by-source', query: RANGE },
  {
    path: '/v1/reports/workflows',
    query: RANGE,
    // runs are counted, so A's marker is its own workflow id, its name and the reason it stored
    mine: (b) => {
      expect(b.data.map((r: Json) => r.workflow_id)).toEqual([WORKFLOW_IDS.a]);
      expect(b.data.map((r: Json) => r.reason)).toEqual([A_DIMENSION]);
      expect(b.data.map((r: Json) => r.workflow_name)).toEqual([`wf ${A_DIMENSION}`]);
    },
  },
  {
    path: '/v1/reports/queues',
    // counts, and a leak would make this A_DEAD + B_DEAD; the exact number is the check
    mine: (b) => {
      const dead = b.data.find((q: Json) => q.key === 'dead_clinic_needs_attention');
      expect(dead, `the dead-item queue is in the answer: ${JSON.stringify(b.data)}`).toBeTruthy();
      expect(b.data.map((q: Json) => q.key)).toContain('dead_tenant_admin');
      expect(dead.count).toBe(A_DEAD);
    },
  },
  { path: '/v1/reports/attribution', query: RANGE },
  {
    path: '/v1/reports/lost-reasons',
    query: RANGE,
    mine: (b) => {
      expect(b.data.map((r: Json) => r.reason_key)).toEqual([A_DIMENSION]);
      expect(b.data.map((r: Json) => r.lost)).toEqual([A_MARK]);
    },
  },
  { path: '/v1/reports/activity-by-origin', query: RANGE },
  { path: '/v1/reports/revenue-by-source', query: RANGE },
  { path: '/v1/reports/lifetime-value', query: RANGE },
  {
    // M16-09: the leads of the breakdown's field, counted by option; A's leads exactly (A + B would be five)
    path: '/v1/reports/campaigns',
    query: () => `field_id=${FIELD.a}&from=${BREAKDOWN_MONTH}&to=${BREAKDOWN_MONTH}`,
    mine: (b) => {
      expect(b.omitted).toBe(false);
      expect(b.data.filter((r: Json) => r.kind === 'option').map((r: Json) => [r.label, r.leads])).toEqual([
        [A_DIMENSION, A_LEADS],
      ]);
      expect(b.total.leads).toBe(A_LEADS);
    },
  },
  {
    // M16-09: the marked stages of the tenant, by id: A's own and none of B's
    path: '/v1/reports/campaigns/qualified-stages',
    mine: (b) => expect(b.data.map((s: Json) => s.stage_id)).toEqual([STAGE.a]),
  },
  {
    path: '/v1/reports/campaigns/groups',
    mine: (b) => {
      expect(b.data.map((g: Json) => g.field_id)).toEqual([FIELD.a]);
      expect(b.data[0].url_names).toEqual(['a1_theme']);
    },
  },
  {
    path: '/v1/reports/breakdown/inquiries',
    query: () => `field_id=${FIELD.a}&from=${BREAKDOWN_MONTH}&to=${BREAKDOWN_MONTH}`,
    // leads, counted live: A's marker is its option's label, and the count is A's leads exactly (A + B would be five)
    mine: (b) => {
      expect(b.omitted).toBe(false);
      expect(b.data.map((r: Json) => r.label)).toEqual([A_DIMENSION]);
      expect(b.data.map((r: Json) => r.count)).toEqual([A_LEADS]);
      expect(b.total).toBe(A_LEADS);
    },
  },
];

const queryOf = (r: { query?: string | (() => string) }) =>
  typeof r.query === 'function' ? r.query() : r.query;

/**
 * The report routes whose cross-tenant case lives in another file. Each is named with the file that holds it, and
 * the coverage test below OPENS that file and checks it really reads the path with two tenants - a comment would
 * not have caught the three routes this proof never knew about (audit M-3).
 */
const ELSEWHERE: { path: string; file: string }[] = [
  // scheduling, not reporting: M2 added it and proof A1's M2 coverage list holds its byte-for-byte cases
  { path: '/v1/reports/overbooking', file: 'test/proofs/a1-m2-coverage.test.ts' },
  { path: '/v1/reports/funnel/cells', file: 'test/reports-drilldown-api.test.ts' },
  // M16-16: typed ad cost: read, write and removal of another business's field or row are omitted or 404
  { path: '/v1/reports/campaigns/costs', file: 'test/campaign-costs.test.ts' },
  { path: '/v1/reports/campaigns/costs/:id', file: 'test/campaign-costs.test.ts' },
];

const get = (cookie: string, path: string, query?: string) =>
  fetch(`${api.base}${path}${query ? `?${query}` : ''}`, withSession(cookie));
const post = (cookie: string, path: string, body: unknown) =>
  fetch(`${api.base}${path}`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: JSON.stringify(body),
  });

/** The report paths the CONTRACT declares, which is the only list that cannot quietly fall behind the server. */
function declaredReportPaths(): string[] {
  const spec = readFileSync('api/openapi.yaml', 'utf8');
  return [...spec.matchAll(/^ {2}(\/v1\/reports[^:]*):/gm)]
    .map((m) => (m[1] as string).replace(/\{(\w+)\}/g, ':$1'))
    .sort();
}

describe('A1, M7 report routes: the coverage list', () => {
  it('names every report route the contract declares, so a new one cannot be added uncovered', () => {
    const declared = declaredReportPaths();
    expect(declared.length).toBeGreaterThanOrEqual(16); // it only ever grows; a drop means the regex broke
    const covered = [...ROUTES.map((r) => r.path), ...ELSEWHERE.map((r) => r.path)].sort();
    expect(covered).toEqual(declared);
  });

  // This is a staleness check on the pointer, not a second proof of the case: it catches a named file that no
  // longer reads the path (renamed, deleted, or the route moved), which is how a coverage list rots. What the case
  // actually proves is proved in that file, by its own assertions.
  it.each(ELSEWHERE)('$path is still read, across tenants, in $file', ({ path, file }) => {
    const src = readFileSync(file, 'utf8');
    expect(src, `${file} does not read ${path}`).toContain(path.replace(/:(\w+)/g, ''));
    expect(src, `${file} makes a second tenant`).toMatch(/makeTenant/);
    // it is a two-tenant file, not a single-tenant one that happens to touch the path
    expect(src, `${file} says nothing about another tenant`).toMatch(
      /tenant B|another tenant|other tenant|two tenants|cross-tenant/i,
    );
  });
});

describe("A1, M7 report routes: tenant B's numbers never reach tenant A", () => {
  it.each(ROUTES.filter((r) => r.method !== 'POST' && r.path !== '/v1/reports/portfolio'))(
    'GET $path',
    async (route) => {
      const { path, mine } = route;
      const res = await get(readerA, path, queryOf(route));
      // the body is in the message so a 500 says which shape the reader rejected, not just that it failed
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
      const raw = await res.text();
      // B's tenant id, its Location, its workflow and its numbers: none of them, anywhere in the answer
      expect(raw, path).not.toContain(B.tenantId);
      expect(raw, path).not.toContain(B.locationIds[0] as string);
      expect(raw, path).not.toContain(WORKFLOW_IDS.b);
      expect(raw, `${path}: B's number`).not.toContain(String(B_MARK));
      expect(raw, `${path}: B's dimension`).not.toContain(B_DIMENSION);
      // A's own data IS in the answer, so none of the five checks above passed on nothing
      const body = JSON.parse(raw) as Json;
      if (mine) mine(body, raw);
      else expect(raw, `${path}: A's own number`).toContain(String(A_MARK));
      // and the answer is the one A got before B existed at all: B's arrival changed nothing A can see
      expect(mask(raw), `${path}: the answer changed when tenant B got data`).toBe(alone[path]);
    },
  );

  it("the comparison can fail: one more row of A's own changes the answer it is compared against", async () => {
    const path = '/v1/reports/funnel';
    const before = mask(await (await get(readerA, path, RANGE)).text());
    expect(before).toBe(alone[path]); // the state every other case is checked in
    // one extra cell of A's OWN, under a second dimension: nothing about tenant B
    await putRollup(
      A,
      FUNNEL_ACTIVITY,
      A.locationIds[0] as string,
      'a-falsify',
      valuesFor(FUNNEL_ACTIVITY, 7),
    );
    const changed = mask(await (await get(readerA, path, RANGE)).text());
    expect(changed, 'the comparison notices a changed answer').not.toBe(alone[path]);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`delete from platform.rollup where dimension = 'a-falsify'`.execute(db);
    });
    expect(mask(await (await get(readerA, path, RANGE)).text())).toBe(alone[path]); // and back, for the rest
  });
});

describe('A1, M7 report routes: the cross-tenant ones', () => {
  it('the portfolio report shows only the tenants the reader has a Membership in', async () => {
    const res = await get(readerA, '/v1/reports/portfolio', RANGE);
    const raw = await res.text();
    const own = JSON.parse(raw) as { tenants: { tenant_id: string; data: Json[] }[] };
    expect(own.tenants.map((x) => x.tenant_id)).toEqual([A.tenantId]);
    // the only route that returns one tenant's numbers next to another's, so B's markers are checked in the body
    // AND inside every per-tenant entry, not only in the list of tenant ids (audit L-4)
    expect(raw).not.toContain(B.tenantId);
    expect(raw).not.toContain(B.locationIds[0] as string);
    expect(raw, "B's number in the portfolio").not.toContain(String(B_MARK));
    expect(raw, "B's dimension in the portfolio").not.toContain(B_DIMENSION);
    expect(JSON.stringify(own.tenants[0]?.data), "A's own numbers are there to compare").toContain(
      String(A_MARK),
    );
    expect(mask(raw), 'the portfolio changed when tenant B got data').toBe(alone['/v1/reports/portfolio']);

    // the control: one identity in BOTH tenants sees both, so the answer above is scoped and not simply broken
    const bothRaw = await (await get(bothTenants.cookieA, '/v1/reports/portfolio', RANGE)).text();
    const both = JSON.parse(bothRaw) as { tenants: { tenant_id: string; data: Json[] }[] };
    expect(both.tenants.map((x) => x.tenant_id).sort()).toEqual([A.tenantId, B.tenantId].sort());
    // and when it IS allowed to see both, each tenant's numbers sit under that tenant and nowhere else
    const entryB = both.tenants.find((x) => x.tenant_id === B.tenantId);
    const entryA = both.tenants.find((x) => x.tenant_id === A.tenantId);
    expect(JSON.stringify(entryB?.data)).toContain(String(B_MARK));
    expect(JSON.stringify(entryB?.data), "A's number under tenant B").not.toContain(String(A_MARK));
    expect(JSON.stringify(entryA?.data)).toContain(String(A_MARK));
    expect(JSON.stringify(entryA?.data), "B's number under tenant A").not.toContain(String(B_MARK));
  });

  it("the custom-field breakdown: neither tenant can count the other's field, each counts its own", async () => {
    const range = `from=${BREAKDOWN_MONTH}&to=${BREAKDOWN_MONTH}`;
    const ask = async (cookie: string, fieldId: string | undefined) => {
      const res = await get(cookie, '/v1/reports/breakdown/inquiries', `field_id=${fieldId}&${range}`);
      expect(res.status).toBe(200);
      return res.text();
    };
    const omitted = { omitted: true, field: null, total: 0, with_value: 0, not_set: 0, data: [] };
    // tenant B's reader asks for A's field: the same answer as a field that does not exist, and none of A's data
    const bAsksA = await ask(bothTenants.cookieB, FIELD.a);
    expect(JSON.parse(bAsksA)).toMatchObject(omitted);
    expect(mask(bAsksA), "A's field answers B byte for byte like an unknown field").toBe(
      mask(await ask(bothTenants.cookieB, uuidv7())),
    );
    expect(bAsksA).not.toContain(A_DIMENSION);
    expect(bAsksA).not.toContain(A.tenantId);
    // and the other way round
    const aAsksB = await ask(readerA, FIELD.b);
    expect(JSON.parse(aAsksB)).toMatchObject(omitted);
    expect(mask(aAsksB), "B's field answers A byte for byte like an unknown field").toBe(
      mask(await ask(readerA, uuidv7())),
    );
    expect(aAsksB).not.toContain(B_DIMENSION);
    expect(aAsksB).not.toContain(B.tenantId);
    // the control: B counts its own field, so the two answers above are scoped and not simply broken
    const own = JSON.parse(await ask(bothTenants.cookieB, FIELD.b)) as Json;
    expect(own.omitted).toBe(false);
    expect(own.data.map((r: Json) => [r.label, r.count])).toEqual([[B_DIMENSION, B_LEADS]]);
    expect(JSON.stringify(own)).not.toContain(A_DIMENSION);
  });

  it("the campaign report: neither tenant can count the other's field or see its groups, each counts its own", async () => {
    const range = `from=${BREAKDOWN_MONTH}&to=${BREAKDOWN_MONTH}`;
    const ask = async (cookie: string, fieldId: string | undefined) => {
      const res = await get(cookie, '/v1/reports/campaigns', `field_id=${fieldId}&${range}`);
      expect(res.status).toBe(200);
      return res.text();
    };
    const bAsksA = await ask(bothTenants.cookieB, FIELD.a);
    expect(JSON.parse(bAsksA)).toMatchObject({ omitted: true, field: null });
    expect(mask(bAsksA)).toBe(mask(await ask(bothTenants.cookieB, uuidv7())));
    expect(bAsksA).not.toContain(A_DIMENSION);
    const aAsksB = await ask(readerA, FIELD.b);
    expect(JSON.parse(aAsksB)).toMatchObject({ omitted: true, field: null });
    expect(mask(aAsksB)).toBe(mask(await ask(readerA, uuidv7())));
    expect(aAsksB).not.toContain(B_DIMENSION);
    // the control: B counts its own field and lists its own group
    const own = JSON.parse(await ask(bothTenants.cookieB, FIELD.b)) as Json;
    expect(own.omitted).toBe(false);
    expect(own.data.filter((r: Json) => r.kind === 'option').map((r: Json) => [r.label, r.leads])).toEqual([
      [B_DIMENSION, B_LEADS],
    ]);
    expect(own.total.leads).toBe(B_LEADS);
    const groupsB = (await (await get(bothTenants.cookieB, '/v1/reports/campaigns/groups')).json()) as Json;
    expect(groupsB.data.map((g: Json) => g.field_id)).toEqual([FIELD.b]);
    expect(JSON.stringify(groupsB)).not.toContain(FIELD.a as string);
    // another tenant's Location answers 404, like an unknown one
    const loc = await get(
      readerA,
      '/v1/reports/campaigns',
      `field_id=${FIELD.a}&${range}&location_id=${B.locationIds[0]}`,
    );
    const unknown = await get(
      readerA,
      '/v1/reports/campaigns',
      `field_id=${FIELD.a}&${range}&location_id=${uuidv7()}`,
    );
    expect([loc.status, unknown.status]).toEqual([404, 404]);
  });

  it('the marked stages: each tenant lists only its own, and a stage marked in B never appears for A', async () => {
    const ids = async (cookie: string) =>
      (
        ((await (await get(cookie, '/v1/reports/campaigns/qualified-stages')).json()) as Json).data as Json[]
      ).map((x) => x.stage_id);
    expect(await ids(readerA)).toEqual([STAGE.a]);
    expect(await ids(bothTenants.cookieB)).toEqual([STAGE.b]); // the control: B's reader has its own
    expect(STAGE.a).not.toBe(STAGE.b);
  });

  it("closing a month of A's referral report leaves B's month open", async () => {
    const closed = await fetch(`${api.base}/v1/reports/referrals/${MONTH}/close`, {
      method: 'POST',
      ...withSession(readerA, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: '{}',
    });
    expect([200, 202]).toContain(closed.status);
    const a = (await (await get(readerA, '/v1/reports/referrals', `month=${MONTH}`)).json()) as Json;
    expect(a.closed).toBe(true);
    const b = (await (
      await get(bothTenants.cookieB, '/v1/reports/referrals', `month=${MONTH}`)
    ).json()) as Json;
    expect(b.closed).toBe(false); // the close is one tenant's decision and nobody else's
  });
});
