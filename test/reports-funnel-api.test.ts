// GET /v1/reports/funnel (M7-02; PADR-052): the funnel by Location and month from stored rollups, with "data as of",
// pending-cell marking, the viewer's Location scope and the revenue gate (omitted, never 0; hidden for everyone while the
// platform switch is off). Real PostgreSQL over HTTP. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { FUNNEL_ACTIVITY } from '../src/platform/reporting/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;

let t: TestDb;
let off: ApiHarness; // revenue switch off (the default)
let on: ApiHarness; // revenue switch on
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let keys: IdentityKeys;
let loc1: string;
let loc2: string;
const clock = new TestClock('2026-11-20T08:00:00Z');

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
  people[label] = await makeSession(t.db, tenantId, m.membershipId, on.clock.now(), tenantWide);
}

const JUNE = '2026-06-01';
const JULY = '2026-07-01';
const AS_OF_OLD = new Date('2026-11-19T10:00:00Z');
const AS_OF_NEW = new Date('2026-11-20T07:00:00Z');

async function putRollup(tenantId: string, period: string, locationId: string, v: Json, asOf: Date) {
  await t.db.withTenant(tenantId, async ({ db }) => {
    await db
      .insertInto('platform.rollup')
      .values({
        kind: FUNNEL_ACTIVITY.name,
        definition_version: FUNNEL_ACTIVITY.definitionVersion,
        period,
        location_id: locationId,
        dimension: '',
        values: JSON.stringify(v),
        data_as_of: asOf,
      })
      .execute();
  });
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  off = await startApi(t.db, clock);
  on = await startApi(t.db, clock, { reports: { revenueVisible: true } });
  A = await makeTenant(t.db, 'Funnel A', 'AE');
  B = await makeTenant(t.db, 'Funnel B', 'IN');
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
    A.tenantId,
    JUNE,
    loc1,
    { inquiries: 10, booked: 6, attended: 4, revenue: { AED: 120000 } },
    AS_OF_OLD,
  );
  await putRollup(
    A.tenantId,
    JULY,
    loc1,
    { inquiries: 8, booked: 5, attended: 3, revenue: { AED: 90000 } },
    AS_OF_NEW,
  );
  await putRollup(
    A.tenantId,
    JUNE,
    loc2,
    { inquiries: 3, booked: 2, attended: 1, revenue: { AED: 7000 } },
    AS_OF_NEW,
  );
  // tenant B has its own numbers in its own Location; A's viewers must never see them, and the reverse
  await putRollup(
    B.tenantId,
    JUNE,
    B.locationIds[0] as string,
    { inquiries: 99, booked: 99, attended: 99 },
    AS_OF_NEW,
  );

  await member(A.tenantId, 'reporter', ['reports.view']);
  await member(A.tenantId, 'reporter-revenue', ['reports.view', 'revenue.view']);
  await member(A.tenantId, 'scoped', [], { id: loc2, perms: ['reports.view', 'revenue.view'] });
  await member(A.tenantId, 'revenue-at-loc2-only', ['reports.view'], { id: loc2, perms: ['revenue.view'] });
  await member(A.tenantId, 'nobody', ['contacts.view']);
  await member(B.tenantId, 'reporter-b', ['reports.view', 'revenue.view']);
});
afterAll(async () => {
  await on?.stop();
  await off?.stop();
  await t?.dispose();
});

const get = (api: ApiHarness, who: string, path: string) =>
  fetch(`${api.base}${path}`, { ...withSession(people[who] as string) });
const funnel = async (api: ApiHarness, who: string, from = JUNE, to = JULY): Promise<Json> => {
  const res = await get(api, who, `/v1/reports/funnel?from=${from}&to=${to}`);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  const body = JSON.parse(text);
  validate('FunnelReport', body);
  return body;
};
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};
const cell = (body: Json, period: string, locationId: string) =>
  body.data.find((r: Json) => r.period === period && r.location_id === locationId);

describe('GET /v1/reports/funnel', () => {
  it('shows the rows with the oldest "data as of", every cell settled', async () => {
    const r = await funnel(off, 'reporter');
    expect(r.data).toHaveLength(3);
    expect(cell(r, JUNE, loc1)).toEqual({
      period: JUNE,
      location_id: loc1,
      inquiries: 10,
      booked: 6,
      attended: 4,
      pending: false,
    });
    expect(r.data_as_of).toBe(AS_OF_OLD.toISOString()); // the oldest among the rows shown
    // a range that holds only the newer rows shows their own time
    expect((await funnel(off, 'reporter', JULY, JULY)).data_as_of).toBe(AS_OF_NEW.toISOString());
  });

  it('says null and nothing else when the range has no rows', async () => {
    const r = await funnel(off, 'reporter', '2025-01-01', '2025-03-01');
    expect(r).toEqual({ data_as_of: null, data: [] });
  });

  it('needs reports.view', async () => {
    await problem(await get(off, 'nobody', `/v1/reports/funnel?from=${JUNE}&to=${JULY}`), 'forbidden');
    expect((await fetch(`${off.base}/v1/reports/funnel?from=${JUNE}&to=${JULY}`)).status).toBe(401);
  });

  it('covers only the Locations the viewer may report on', async () => {
    const r = await funnel(off, 'scoped');
    expect(r.data.map((x: Json) => x.location_id)).toEqual([loc2]);
    expect(cell(r, JUNE, loc2)?.inquiries).toBe(3);
  });

  it("never shows another tenant's rows, in either direction", async () => {
    const a = await funnel(off, 'reporter');
    expect(JSON.stringify(a)).not.toContain(B.locationIds[0] as string);
    const b = await funnel(off, 'reporter-b');
    expect(b.data).toHaveLength(1);
    expect(b.data[0]).toMatchObject({ inquiries: 99, location_id: B.locationIds[0] });
    expect(JSON.stringify(b)).not.toContain(loc1);
  });

  it('marks a cell whose recompute is waiting (the real recompute clearing it is in the A6 proof file)', async () => {
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .insertInto('platform.rollup_dirty')
        .values({
          kind: FUNNEL_ACTIVITY.name,
          definition_version: FUNNEL_ACTIVITY.definitionVersion,
          period: JUNE,
          location_id: loc1,
          dimension: '',
          marked_at: clock.now(),
        })
        .execute();
    });
    const waiting = await funnel(off, 'reporter');
    expect(cell(waiting, JUNE, loc1).pending).toBe(true);
    expect(cell(waiting, JULY, loc1).pending).toBe(false); // only its own cell
    expect(cell(waiting, JUNE, loc2).pending).toBe(false);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db.deleteFrom('platform.rollup_dirty').execute();
    });
    expect(cell(await funnel(off, 'reporter'), JUNE, loc1).pending).toBe(false);
  });

  it("another tenant's waiting recompute never marks this tenant's cells", async () => {
    const bLoc = B.locationIds[0] as string;
    await t.db.withTenant(B.tenantId, async ({ db }) => {
      await db
        .insertInto('platform.rollup_dirty')
        .values({
          kind: FUNNEL_ACTIVITY.name,
          definition_version: FUNNEL_ACTIVITY.definitionVersion,
          period: JUNE,
          location_id: bLoc,
          dimension: '',
          marked_at: clock.now(),
        })
        .execute();
    });
    const a = await funnel(off, 'reporter');
    expect(a.data.every((x: Json) => x.pending === false)).toBe(true);
    const b = await funnel(off, 'reporter-b');
    expect(b.data.map((x: Json) => x.pending)).toEqual([true]);
    await t.db.withTenant(B.tenantId, async ({ db }) => {
      await db.deleteFrom('platform.rollup_dirty').execute();
    });
  });

  it('refuses a bad range with 400', async () => {
    for (const q of [
      'from=2026-06-15&to=2026-07-01', // not the first of a month
      'from=2026-13-01&to=2026-14-01',
      `from=${JULY}&to=${JUNE}`, // backwards
      'from=2020-01-01&to=2026-07-01', // more than 36 months
      `from=${JUNE}`, // missing
    ])
      await problem(await get(off, 'reporter', `/v1/reports/funnel?${q}`), 'bad_request');
    // 36 months exactly is allowed
    expect((await get(off, 'reporter', '/v1/reports/funnel?from=2024-01-01&to=2026-12-01')).status).toBe(200);
  });
});

describe('revenue on the funnel route', () => {
  it('is hidden for everyone while the platform switch is off, even for a revenue.view holder', async () => {
    for (const who of ['reporter', 'reporter-revenue', 'scoped']) {
      const r = await funnel(off, who);
      expect(r.data.length).toBeGreaterThan(0);
      for (const row of r.data) expect('revenue' in row, `${who}: ${JSON.stringify(row)}`).toBe(false);
      expect(JSON.stringify(r)).not.toMatch(/AED|revenue/);
    }
  });

  it('with the switch on, appears only where the viewer holds revenue.view (omitted, never 0)', async () => {
    expect((await funnel(on, 'reporter')).data.every((x: Json) => !('revenue' in x))).toBe(true);
    const all = await funnel(on, 'reporter-revenue');
    expect(cell(all, JUNE, loc1).revenue).toEqual({ AED: 120000 });
    expect(cell(all, JUNE, loc2).revenue).toEqual({ AED: 7000 });
    const scoped = await funnel(on, 'scoped');
    expect(cell(scoped, JUNE, loc2).revenue).toEqual({ AED: 7000 });
    // reports.view everywhere, revenue.view at the second Location only
    const mixed = await funnel(on, 'revenue-at-loc2-only');
    expect('revenue' in cell(mixed, JUNE, loc1)).toBe(false);
    expect(cell(mixed, JUNE, loc2).revenue).toEqual({ AED: 7000 });
  });
});
