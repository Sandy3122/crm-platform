// GET /v1/reports/attribution and GET /v1/reports/activity-by-origin (M7-15; PADR-052 05d 222-230): the funnel by Meta
// campaign, ad set and ad, and what was done by who started it. Route behaviour over stored rows: the ids split out of the
// key, "data as of", pending cells matched per key, the viewer's Location scope, the validator (304), tenant isolation and
// no personal data. The numbers' correctness on real commands is in the A6 proof file (A6.11). Real PostgreSQL over HTTP.
// Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { ACTIVITY_ORIGIN, INQUIRY_ATTRIBUTION } from '../src/platform/reporting/index.ts';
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

const c = (inquiries: number, booked: number, attended: number) => ({ inquiries, booked, attended });
async function put(
  tenant: Tenant,
  kind: { name: string; definitionVersion: number },
  locationId: string,
  dimension: string,
  values: Json,
  asOf: Date,
) {
  await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    await db
      .insertInto('platform.rollup')
      .values({
        kind: kind.name,
        definition_version: kind.definitionVersion,
        period: JUNE,
        location_id: locationId,
        dimension,
        values: JSON.stringify(values),
        data_as_of: asOf,
      })
      .execute();
  });
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  api = await startApi(t.db, clock);
  A = await makeTenant(t.db, 'Attr A', 'AE');
  B = await makeTenant(t.db, 'Attr B', 'AE');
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
  const both = (a: Json, b: Json) => ({ activity: a, cohort: b });
  await put(A, INQUIRY_ATTRIBUTION, loc1, 'c1/s1/a1', both(c(10, 6, 4), c(10, 8, 5)), AS_OF_OLD);
  await put(A, INQUIRY_ATTRIBUTION, loc1, 'c1//', both(c(2, 1, 0), c(2, 1, 1)), AS_OF_OLD); // campaign only
  await put(A, INQUIRY_ATTRIBUTION, loc1, '', both(c(3, 1, 0), c(3, 2, 1)), AS_OF_OLD); // organic or untagged
  await put(A, INQUIRY_ATTRIBUTION, loc2, 'c2/s2/a2', both(c(4, 3, 2), c(4, 2, 1)), AS_OF);
  await put(
    B,
    INQUIRY_ATTRIBUTION,
    B.locationIds[0] as string,
    'cb/sb/ab',
    both(c(99, 9, 9), c(99, 9, 9)),
    AS_OF,
  );
  await put(
    A,
    ACTIVITY_ORIGIN,
    loc1,
    'user',
    { stageChanges: 12, referrerChanges: 2, tasksCreated: 5 },
    AS_OF_OLD,
  );
  await put(
    A,
    ACTIVITY_ORIGIN,
    loc1,
    'automation',
    { stageChanges: 7, referrerChanges: 0, tasksCreated: 3 },
    AS_OF_OLD,
  );
  await put(
    A,
    ACTIVITY_ORIGIN,
    loc2,
    'user',
    { stageChanges: 4, referrerChanges: 1, tasksCreated: 1 },
    AS_OF,
  );
  await put(
    B,
    ACTIVITY_ORIGIN,
    B.locationIds[0] as string,
    'user',
    { stageChanges: 99, referrerChanges: 9, tasksCreated: 9 },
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

const get = (who: string, path: string, headers: Record<string, string> = {}) =>
  fetch(`${api.base}${path}`, { ...withSession(people[who] as string, headers) });
const ATTR = `/v1/reports/attribution?from=${JUNE}&to=${JUNE}`;
const ORIGIN = `/v1/reports/activity-by-origin?from=${JUNE}&to=${JUNE}`;
const read = async (who: string, path: string, schema: string): Promise<Json> => {
  const res = await get(who, path);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = JSON.parse(text);
  validate(schema, body);
  return body;
};
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};
const ad = (body: Json, locationId: string, ids: [string | null, string | null, string | null]) =>
  body.data.find(
    (r: Json) =>
      r.location_id === locationId && r.campaign_id === ids[0] && r.adset_id === ids[1] && r.ad_id === ids[2],
  );

describe('GET /v1/reports/attribution', () => {
  it('splits the key into campaign, ad set and ad, null where a level is not known, with "data as of"', async () => {
    const r = await read('viewer', ATTR, 'AttributionReport');
    expect(r.data_as_of).toBe(AS_OF_OLD.toISOString());
    expect(ad(r, loc1, ['c1', 's1', 'a1'])).toEqual({
      period: JUNE,
      location_id: loc1,
      campaign_id: 'c1',
      adset_id: 's1',
      ad_id: 'a1',
      ad_name: null,
      activity: c(10, 6, 4),
      cohort: c(10, 8, 5),
      pending: false,
    });
    expect(ad(r, loc1, ['c1', null, null])?.activity).toEqual(c(2, 1, 0)); // a campaign with no ad set or ad
    expect(ad(r, loc1, [null, null, null])?.activity).toEqual(c(3, 1, 0)); // organic or untagged
    expect(ad(r, loc2, ['c2', 's2', 'a2'])).toBeDefined();
    expect(JSON.stringify(r)).not.toMatch(/revenue|amount|clid|lead_id/i);
  });

  it('covers only the Locations the viewer may report on, and their oldest time', async () => {
    const r = await read('loc2-viewer', ATTR, 'AttributionReport');
    expect(r.data.map((x: Json) => x.location_id)).toEqual([loc2]);
    expect(r.data_as_of).toBe(AS_OF.toISOString());
  });

  it('marks only the key whose recompute is waiting', async () => {
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .insertInto('platform.rollup_dirty')
        .values({
          kind: INQUIRY_ATTRIBUTION.name,
          definition_version: INQUIRY_ATTRIBUTION.definitionVersion,
          period: JUNE,
          location_id: loc1,
          dimension: 'c1/s1/a1',
          marked_at: clock.now(),
        })
        .execute();
    });
    const r = await read('viewer', ATTR, 'AttributionReport');
    expect(ad(r, loc1, ['c1', 's1', 'a1']).pending).toBe(true);
    expect(ad(r, loc1, [null, null, null]).pending).toBe(false); // same month and Location, another key
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db.deleteFrom('platform.rollup_dirty').execute();
    });
  });

  it('says null when there are no rows, and refuses without reports.view or with a bad range', async () => {
    expect(
      await read('viewer', '/v1/reports/attribution?from=2025-01-01&to=2025-02-01', 'AttributionReport'),
    ).toEqual({
      data_as_of: null,
      data: [],
    });
    await problem(await get('nobody', ATTR), 'forbidden');
    expect((await fetch(`${api.base}${ATTR}`)).status).toBe(401);
    await problem(
      await get('viewer', `/v1/reports/attribution?from=2026-06-15&to=2026-06-15`),
      'bad_request',
    );
  });

  it("never shows another tenant's rows, in either direction", async () => {
    const b = await read('viewer-b', ATTR, 'AttributionReport');
    expect(b.data).toHaveLength(1);
    expect(b.data[0]).toMatchObject({ campaign_id: 'cb', activity: c(99, 9, 9) });
    expect(
      (await read('viewer', ATTR, 'AttributionReport')).data.some((r: Json) => r.campaign_id === 'cb'),
    ).toBe(false);
  });

  it('answers 304 to a matching If-None-Match, and the validator differs for another scope', async () => {
    const first = await get('viewer', ATTR);
    const tag = first.headers.get('etag') as string;
    expect(tag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    const again = await get('viewer', ATTR, { 'if-none-match': tag });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    expect((await get('loc2-viewer', ATTR)).headers.get('etag')).not.toBe(tag);
    expect((await get('nobody', ATTR, { 'if-none-match': tag })).status).toBe(403);
  });
});

describe('GET /v1/reports/activity-by-origin', () => {
  it('counts what was done by who started it, each origin apart', async () => {
    const r = await read('viewer', ORIGIN, 'ActivityByOriginReport');
    const user = r.data.find((x: Json) => x.location_id === loc1 && x.origin === 'user');
    expect(user).toEqual({
      period: JUNE,
      location_id: loc1,
      origin: 'user',
      stage_changes: 12,
      referrer_changes: 2,
      tasks_created: 5,
      pending: false,
    });
    expect(r.data.find((x: Json) => x.location_id === loc1 && x.origin === 'automation')).toMatchObject({
      stage_changes: 7,
      tasks_created: 3,
    });
    expect(r.data_as_of).toBe(AS_OF_OLD.toISOString());
  });

  it('covers only the Locations the viewer may report on', async () => {
    const r = await read('loc2-viewer', ORIGIN, 'ActivityByOriginReport');
    expect(r.data.map((x: Json) => x.location_id)).toEqual([loc2]);
    expect(r.data_as_of).toBe(AS_OF.toISOString());
  });

  it('marks a waiting cell, needs reports.view, and never shows another tenant', async () => {
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .insertInto('platform.rollup_dirty')
        .values({
          kind: ACTIVITY_ORIGIN.name,
          definition_version: ACTIVITY_ORIGIN.definitionVersion,
          period: JUNE,
          location_id: loc1,
          dimension: 'user',
          marked_at: clock.now(),
        })
        .execute();
    });
    const r = await read('viewer', ORIGIN, 'ActivityByOriginReport');
    expect(r.data.find((x: Json) => x.location_id === loc1 && x.origin === 'user').pending).toBe(true);
    expect(r.data.find((x: Json) => x.location_id === loc1 && x.origin === 'automation').pending).toBe(false);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db.deleteFrom('platform.rollup_dirty').execute();
    });
    await problem(await get('nobody', ORIGIN), 'forbidden');
    const b = await read('viewer-b', ORIGIN, 'ActivityByOriginReport');
    expect(b.data).toHaveLength(1);
    expect(b.data[0].stage_changes).toBe(99);
    expect(JSON.stringify(await read('viewer', ORIGIN, 'ActivityByOriginReport'))).not.toContain(
      '"stage_changes":99',
    );
  });

  it('answers 304 to a matching If-None-Match; another scope gets another validator; another Location moving does not move mine', async () => {
    const tag = (await get('viewer', ORIGIN)).headers.get('etag') as string;
    expect((await get('viewer', ORIGIN, { 'if-none-match': tag })).status).toBe(304);
    const scoped = (await get('loc2-viewer', ORIGIN)).headers.get('etag') as string;
    expect(scoped).not.toBe(tag);
    // a recompute of the FIRST Location does not move the second Location's viewer's validator
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .updateTable('platform.rollup')
        .set({ data_as_of: new Date('2026-11-20T08:00:00Z') })
        .where('kind', '=', ACTIVITY_ORIGIN.name)
        .where('location_id', '=', loc1)
        .execute();
    });
    expect((await get('loc2-viewer', ORIGIN)).headers.get('etag')).toBe(scoped);
    expect((await get('viewer', ORIGIN)).headers.get('etag')).not.toBe(tag);
  });
});
