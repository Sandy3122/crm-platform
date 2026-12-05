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
// The coverage list is read from the route file itself, so a report route added without a case here fails this
// proof rather than passing unseen. Synthetic data only.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { addStaffMember, type IdentityKeys } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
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
const B_DIMENSION = 'b-leak-918273';
const A_VALUE = 11;

const steps = (n: number) => ({ inquiries: n, booked: n, attended: n });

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
];

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  api = await startApi(t.db, clock, { reports: { revenueVisible: true } });
  A = await makeTenant(t.db, 'A1 M7 routes A', 'AE');
  B = await makeTenant(t.db, 'A1 M7 routes B', 'IN');
  const locA = A.locationIds[0] as string;
  const locB = B.locationIds[0] as string;
  // the same period, the same dimension, every kind: only the numbers and the tenant differ
  for (const kind of KINDS) {
    const dimensioned = (kind.dimensions?.length ?? 0) > 0;
    await putRollup(A, kind, locA, dimensioned ? 'meta_ads' : '', valuesFor(kind, A_VALUE));
    await putRollup(B, kind, locB, dimensioned ? B_DIMENSION : '', valuesFor(kind, B_MARK));
  }
  const reader = await addStaffMember(t.db, keys, {
    tenantId: A.tenantId,
    email: 'a1m7-reader@example.invalid',
  });
  readerA = await makeSession(t.db, A.tenantId, reader.membershipId, clock.now(), PERMS);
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
/** Every report route of `src/platform/http/routes/reports.ts`, with the query it needs. */
const ROUTES: { path: string; query?: string; method?: 'POST' }[] = [
  { path: '/v1/reports/funnel', query: RANGE },
  { path: '/v1/reports/referrals', query: `month=${MONTH}` },
  { path: '/v1/reports/referrals/:month/close', method: 'POST' },
  { path: '/v1/reports/portfolio', query: RANGE },
  { path: '/v1/reports/outcomes', query: RANGE },
  { path: '/v1/reports/funnel-by-source', query: RANGE },
  { path: '/v1/reports/workflows', query: RANGE },
  { path: '/v1/reports/queues' },
  { path: '/v1/reports/attribution', query: RANGE },
  { path: '/v1/reports/lost-reasons', query: RANGE },
  { path: '/v1/reports/activity-by-origin', query: RANGE },
  { path: '/v1/reports/revenue-by-source', query: RANGE },
  { path: '/v1/reports/lifetime-value', query: RANGE },
];

const get = (cookie: string, path: string, query?: string) =>
  fetch(`${api.base}${path}${query ? `?${query}` : ''}`, withSession(cookie));

describe('A1, M7 report routes: the coverage list', () => {
  it('names every report route the server registers, so a new one cannot be added uncovered', () => {
    const src = readFileSync('src/platform/http/routes/reports.ts', 'utf8');
    const registered = [...src.matchAll(/'(\/v1\/reports[^']*)'/g)].map((m) => m[1] as string).sort();
    expect([...new Set(registered)]).toEqual([...new Set(ROUTES.map((r) => r.path))].sort());
  });
});

describe("A1, M7 report routes: tenant B's numbers never reach tenant A", () => {
  it.each(ROUTES.filter((r) => r.method !== 'POST' && r.path !== '/v1/reports/portfolio'))(
    'GET $path',
    async ({ path, query }) => {
      const res = await get(readerA, path, query);
      // the body is in the message so a 500 says which shape the reader rejected, not just that it failed
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
      const body = await res.text();
      // B's tenant id, its Location and its numbers: none of them, anywhere in the answer
      expect(body, path).not.toContain(B.tenantId);
      expect(body, path).not.toContain(B.locationIds[0] as string);
      expect(body, `${path}: B's number`).not.toContain(String(B_MARK));
      expect(body, `${path}: B's dimension`).not.toContain(B_DIMENSION);
    },
  );

  it("the control: A's own numbers DO come back, so the checks above are not passing on an empty answer", async () => {
    const res = await get(readerA, '/v1/reports/funnel', RANGE);
    const body = (await res.json()) as { data: { location_id: string; inquiries: number }[] };
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data.map((r) => r.location_id)).toContain(A.locationIds[0] as string);
  });
});

describe('A1, M7 report routes: the cross-tenant ones', () => {
  it('the portfolio report shows only the tenants the reader has a Membership in', async () => {
    const own = (await (await get(readerA, '/v1/reports/portfolio', RANGE)).json()) as {
      tenants: { tenant_id: string }[];
    };
    expect(own.tenants.map((x) => x.tenant_id)).toEqual([A.tenantId]);
    // the control: one identity in BOTH tenants sees both, so the answer above is scoped and not simply broken
    const both = (await (await get(bothTenants.cookieA, '/v1/reports/portfolio', RANGE)).json()) as {
      tenants: { tenant_id: string }[];
    };
    expect(both.tenants.map((x) => x.tenant_id).sort()).toEqual([A.tenantId, B.tenantId].sort());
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
