// GET /v1/reports/revenue-by-source and GET /v1/reports/lifetime-value (M7-16; PADR-052, 018, 087). Both are money
// reports and both go through the ONE revenue gate of M7-02: the platform switch AND `revenue.view` for the
// Location. Neither ever answers with the amounts stripped out - a row with no amounts would read as "no revenue
// from this source" - so a caller who may see money nowhere gets 403, and a Location they may not see money for is
// not in the rows. While the switch is off, which is how the platform ships today (PADR-087: revenue stays hidden
// until the finance link is verified), every caller gets 403.
//
// The numbers' correctness is A6.14 in the proof file; this file proves the gate, the scope and the isolation.
// Real PostgreSQL over HTTP. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { CONTACT_LTV, REVENUE_SOURCE } from '../src/platform/reporting/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
/** the API with the platform revenue switch ON: what the owner will run once the finance link is verified */
let open: ApiHarness;
/** the API as it ships today: the switch off */
let shut: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let loc1: string;
let loc2: string;
const clock = new TestClock('2026-11-20T09:00:00Z');
const MAY = '2026-05-01';
const JUNE = '2026-06-01';
const AS_OF = new Date('2026-11-19T06:00:00Z');

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

const people: Record<string, string> = {};
let seq = 0;
async function member(
  tenantId: string,
  label: string,
  tenantWide: string[],
  atLocation?: { id: string; perms: string[] },
) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  if (atLocation)
    await grantPermissions(
      t.db,
      tenantId,
      { kind: 'membership', id: m.membershipId },
      atLocation.perms,
      atLocation.id,
    );
  // the same session works against both APIs: they share this database and its signing keys
  people[label] = await makeSession(t.db, tenantId, m.membershipId, clock.now(), tenantWide);
}

async function putRollup(
  tenant: Tenant,
  kind: { name: string; definitionVersion: number },
  period: string,
  locationId: string,
  dimension: string,
  v: Json,
) {
  await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    await db
      .insertInto('platform.rollup')
      .values({
        kind: kind.name,
        definition_version: kind.definitionVersion,
        period,
        location_id: locationId,
        dimension,
        values: JSON.stringify(v),
        data_as_of: AS_OF,
      })
      .execute();
  });
}

const revenueCell = (amount: number) => ({
  revenue: { AED: amount },
  invoices: 1,
  linkMethods: { exact: 1 },
  rebooked: 0,
  groupBooking: 0,
});
const ltvCell = (amount: number) => ({
  contacts: 2,
  revenue: { AED: amount },
  invoices: 3,
  payingContacts: 1,
});

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  open = await startApi(t.db, clock, { reports: { revenueVisible: true } });
  shut = await startApi(t.db, clock); // the default: revenue hidden platform-wide
  A = await makeTenant(t.db, 'Money A', 'AE');
  B = await makeTenant(t.db, 'Money B', 'IN');
  loc1 = A.locationIds[0] as string;
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    loc2 = (
      await db
        .insertInto('platform.location')
        .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  });
  await putRollup(A, REVENUE_SOURCE, JUNE, loc1, 'meta_ads', revenueCell(25_000));
  await putRollup(A, REVENUE_SOURCE, JUNE, loc1, '~unattributed', {
    ...revenueCell(9_000),
    linkMethods: {},
    groupBooking: 1,
  });
  await putRollup(A, REVENUE_SOURCE, JUNE, loc2, 'walk_in', revenueCell(4_000));
  await putRollup(A, CONTACT_LTV, MAY, loc1, 'meta_ads', ltvCell(60_000));
  await putRollup(A, CONTACT_LTV, MAY, loc2, 'walk_in', ltvCell(1_000));
  await putRollup(B, REVENUE_SOURCE, JUNE, B.locationIds[0] as string, 'website', revenueCell(777_000));
  await putRollup(B, CONTACT_LTV, MAY, B.locationIds[0] as string, 'website', ltvCell(888_000));

  await member(A.tenantId, 'finance', ['reports.view', 'revenue.view']);
  await member(A.tenantId, 'reports-only', ['reports.view']);
  await member(A.tenantId, 'loc2-finance', [], { id: loc2, perms: ['reports.view', 'revenue.view'] });
  await member(A.tenantId, 'nobody', ['contacts.view']);
  await member(B.tenantId, 'finance-b', ['reports.view', 'revenue.view']);
});
afterAll(async () => {
  await open?.stop();
  await shut?.stop();
  await t?.dispose();
});

const PATHS = {
  revenue: `/v1/reports/revenue-by-source?from=${MAY}&to=${JUNE}`,
  ltv: `/v1/reports/lifetime-value?from=${MAY}&to=${JUNE}`,
} as const;
const SCHEMAS = { revenue: 'RevenueBySourceReport', ltv: 'LifetimeValueReport' } as const;

const get = (api: ApiHarness, who: string, which: keyof typeof PATHS) =>
  fetch(`${api.base}${PATHS[which]}`, { ...withSession(people[who] as string) });

async function ok(api: ApiHarness, who: string, which: keyof typeof PATHS): Promise<Json> {
  const res = await get(api, who, which);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = JSON.parse(text);
  validate(SCHEMAS[which], body);
  return body;
}
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};

describe('the two money reports', () => {
  it('show the money to a holder of both permissions, unattributed revenue as its own row', async () => {
    const r = await ok(open, 'finance', 'revenue');
    expect(r.data_as_of).toBe(AS_OF.toISOString());
    const attributed = r.data.find((x: Json) => x.source_category === 'meta_ads');
    expect(attributed).toEqual({
      period: JUNE,
      location_id: loc1,
      source_category: 'meta_ads',
      unattributed: false,
      revenue: { AED: 25_000 },
      invoices: 1,
      link_methods: { exact: 1 },
      rebooked: 0,
      group_booking: 0,
      pending: false,
    });
    const un = r.data.find((x: Json) => x.unattributed);
    expect({
      revenue: un.revenue,
      source_category: un.source_category,
      group_booking: un.group_booking,
    }).toEqual({ revenue: { AED: 9_000 }, source_category: null, group_booking: 1 });

    const l = await ok(open, 'finance', 'ltv');
    const cohort = l.data.find((x: Json) => x.location_id === loc1);
    expect(cohort).toEqual({
      period: MAY,
      location_id: loc1,
      source_category: 'meta_ads',
      contacts: 2,
      paying_contacts: 1,
      invoices: 3,
      revenue: { AED: 60_000 },
      age_months: 6, // the clock is 2026-11-20; the cohort was acquired in May
      pending: false,
    });
  });

  it('refuse a caller without reports.view, and a caller with reports.view but no revenue.view', async () => {
    for (const which of ['revenue', 'ltv'] as const) {
      await problem(await get(open, 'nobody', which), 'forbidden');
      await problem(await get(open, 'reports-only', which), 'forbidden');
    }
  });

  it('refuse everyone while the platform revenue switch is off, however much they may see', async () => {
    for (const which of ['revenue', 'ltv'] as const) {
      await problem(await get(shut, 'finance', which), 'forbidden');
      await problem(await get(shut, 'loc2-finance', which), 'forbidden');
    }
  });

  it("show only the Locations the caller may see money for, and never another tenant's", async () => {
    const r = await ok(open, 'loc2-finance', 'revenue');
    expect(r.data.map((x: Json) => x.location_id)).toEqual([loc2]);
    const l = await ok(open, 'loc2-finance', 'ltv');
    expect(l.data.map((x: Json) => x.location_id)).toEqual([loc2]);
    // tenant B's own holder sees only tenant B's money, and never tenant A's rows
    const b = await ok(open, 'finance-b', 'revenue');
    expect(b.data.map((x: Json) => x.revenue.AED ?? x.revenue)).toEqual([{ AED: 777_000 }].map((x) => x.AED));
    expect(b.data.some((x: Json) => x.location_id === loc1 || x.location_id === loc2)).toBe(false);
  });

  it('answer 304 to an unchanged conditional read, and 400 for a bad range', async () => {
    const first = await get(open, 'finance', 'revenue');
    const tag = first.headers.get('etag') as string;
    expect(tag).toBeTruthy();
    const again = await fetch(`${open.base}${PATHS.revenue}`, {
      ...withSession(people.finance as string),
      headers: { ...withSession(people.finance as string).headers, 'if-none-match': tag },
    });
    expect(again.status).toBe(304);
    await problem(
      await fetch(`${open.base}/v1/reports/lifetime-value?from=2026-05-02&to=${JUNE}`, {
        ...withSession(people.finance as string),
      }),
      'bad_request',
    );
  });
});
