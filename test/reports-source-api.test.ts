// GET /v1/reports/funnel-by-source (M7-07; PADR-052): the funnel by first-touch source, activity and cohort views, the
// captured and imported split, cohort maturity, "data as of", pending cells (matched per source), the viewer's Location
// scope and tenant isolation. The numbers' correctness against the funnel and a rebuild is in the A6 proof file
// (A6.9); this file proves the route over stored rows. Real PostgreSQL over HTTP. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { FUNNEL_SOURCE } from '../src/platform/reporting/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let loc1: string;
let loc2: string;
const clock = new TestClock('2026-11-20T09:00:00Z');
const MAY = '2026-05-01';
const JUNE = '2026-06-01';
const AS_OF_OLD = new Date('2026-11-10T03:00:00Z');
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
  people[label] = await makeSession(t.db, tenantId, m.membershipId, api.clock.now(), tenantWide);
}

const counts = (inquiries: number, booked: number, attended: number) => ({ inquiries, booked, attended });
async function putRollup(
  tenant: Tenant,
  period: string,
  locationId: string,
  source: string,
  v: Json,
  asOf: Date,
) {
  await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    await db
      .insertInto('platform.rollup')
      .values({
        kind: FUNNEL_SOURCE.name,
        definition_version: FUNNEL_SOURCE.definitionVersion,
        period,
        location_id: locationId,
        dimension: source,
        values: JSON.stringify(v),
        data_as_of: asOf,
      })
      .execute();
  });
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  api = await startApi(t.db, clock);
  A = await makeTenant(t.db, 'Source A', 'AE');
  B = await makeTenant(t.db, 'Source B', 'IN');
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
  await putRollup(
    A,
    MAY,
    loc1,
    'meta_ads',
    {
      activity: counts(10, 6, 4),
      cohort: counts(10, 8, 5),
      imported: counts(2, 1, 1),
      ruleVersions: [1, 2],
    },
    AS_OF_OLD,
  );
  await putRollup(
    A,
    MAY,
    loc1,
    '',
    { activity: counts(3, 1, 0), cohort: counts(3, 2, 1), imported: counts(0, 0, 0), ruleVersions: [] },
    AS_OF_OLD,
  );
  await putRollup(
    A,
    JUNE,
    loc2,
    'walk_in',
    { activity: counts(4, 3, 2), cohort: counts(4, 2, 1), imported: counts(0, 0, 0), ruleVersions: [] },
    AS_OF,
  );
  await putRollup(
    B,
    MAY,
    B.locationIds[0] as string,
    'website',
    { activity: counts(99, 9, 9), cohort: counts(99, 9, 9), imported: counts(0, 0, 0), ruleVersions: [] },
    AS_OF,
  );

  await member(A.tenantId, 'viewer', ['reports.view']);
  await member(A.tenantId, 'loc2-viewer', [], { id: loc2, perms: ['reports.view'] });
  await member(A.tenantId, 'nobody', ['contacts.view']);
  await member(B.tenantId, 'viewer-b', ['reports.view']);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const get = (who: string, path: string) =>
  fetch(`${api.base}${path}`, { ...withSession(people[who] as string) });
const bySource = async (who: string, from = MAY, to = JUNE): Promise<Json> => {
  const res = await get(who, `/v1/reports/funnel-by-source?from=${from}&to=${to}`);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = JSON.parse(text);
  validate('FunnelBySourceReport', body);
  return body;
};
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};
const find = (body: Json, period: string, locationId: string, source: string | null) =>
  body.data.find(
    (r: Json) => r.period === period && r.location_id === locationId && r.source_category === source,
  );

describe('GET /v1/reports/funnel-by-source', () => {
  it('shows activity, cohort and the captured/imported split per source, with "data as of"', async () => {
    const r = await bySource('viewer');
    expect(r.data_as_of).toBe(AS_OF_OLD.toISOString()); // the oldest among the rows shown
    expect(find(r, MAY, loc1, 'meta_ads')).toEqual({
      period: MAY,
      location_id: loc1,
      source_category: 'meta_ads',
      activity: counts(10, 6, 4),
      captured: counts(8, 5, 3), // activity minus imported: the two add up to the whole
      imported: counts(2, 1, 1),
      cohort: counts(10, 8, 5),
      maturity_months: 6, // May to November 2026 (the clock)
      rule_versions: [1, 2],
      pending: false,
    });
    // a source that is not known is its own row, with a null category
    expect(find(r, MAY, loc1, null)?.activity).toEqual(counts(3, 1, 0));
    expect(find(r, JUNE, loc2, 'walk_in')?.maturity_months).toBe(5);
    expect(JSON.stringify(r)).not.toMatch(/revenue|amount|\bAED\b/i);
  });

  it('says null and nothing else when the range has no rows', async () => {
    expect(await bySource('viewer', '2025-01-01', '2025-02-01')).toEqual({ data_as_of: null, data: [] });
  });

  it('covers only the Locations the viewer may report on (and the oldest time among those)', async () => {
    const r = await bySource('loc2-viewer');
    expect(r.data.map((x: Json) => x.location_id)).toEqual([loc2]);
    expect(r.data_as_of).toBe(AS_OF.toISOString()); // the first Location's older recompute does not show through
  });

  it('marks only the source whose recompute is waiting', async () => {
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .insertInto('platform.rollup_dirty')
        .values({
          kind: FUNNEL_SOURCE.name,
          definition_version: FUNNEL_SOURCE.definitionVersion,
          period: MAY,
          location_id: loc1,
          dimension: 'meta_ads',
          marked_at: clock.now(),
        })
        .execute();
    });
    const r = await bySource('viewer');
    expect(find(r, MAY, loc1, 'meta_ads').pending).toBe(true);
    expect(find(r, MAY, loc1, null).pending).toBe(false); // same month and Location, another source
    expect(find(r, JUNE, loc2, 'walk_in').pending).toBe(false);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db.deleteFrom('platform.rollup_dirty').execute();
    });
  });

  it('needs reports.view and a valid range', async () => {
    await problem(await get('nobody', `/v1/reports/funnel-by-source?from=${MAY}&to=${JUNE}`), 'forbidden');
    expect((await fetch(`${api.base}/v1/reports/funnel-by-source?from=${MAY}&to=${JUNE}`)).status).toBe(401);
    for (const q of ['from=2026-05-15&to=2026-06-01', `from=${JUNE}&to=${MAY}`, `from=${MAY}`])
      await problem(await get('viewer', `/v1/reports/funnel-by-source?${q}`), 'bad_request');
  });

  it("never shows another tenant's numbers, in either direction", async () => {
    const b = await bySource('viewer-b');
    expect(b.data).toHaveLength(1);
    expect(b.data[0]).toMatchObject({ source_category: 'website', activity: counts(99, 9, 9) });
    expect(JSON.stringify(await bySource('viewer'))).not.toContain(B.locationIds[0] as string);
  });
});
