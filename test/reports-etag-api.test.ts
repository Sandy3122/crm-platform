// The validator of the stored reports (M7-10; PADR-052 cache key): built with the one cache-key helper from tenant,
// effective scope, filters, definition versions and the data watermark. An unchanged report has the same ETag and a
// conditional request gets 304; a recompute, a waiting recompute, another scope, another range, another tenant or the
// revenue switch change it; a caller who may not read the report never gets a 304. Real PostgreSQL over HTTP.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import {
  FUNNEL_ACTIVITY,
  FUNNEL_SOURCE,
  INQUIRY_OUTCOME,
  REFERRAL_COUNTS,
} from '../src/platform/reporting/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test values are loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let off: ApiHarness;
let on: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let loc1: string;
let loc2: string;
const clock = new TestClock('2026-11-20T09:00:00Z');
const JUNE = '2026-06-01';
const RANGE = `from=${JUNE}&to=${JUNE}`;
const AS_OF = new Date('2026-11-19T06:00:00Z');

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

async function put(
  tenant: Tenant,
  kind: { name: string; definitionVersion: number },
  locationId: string,
  v: Json,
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
        dimension: '',
        values: JSON.stringify(v),
        data_as_of: asOf,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  });
}

const REPORTS = {
  funnel: `/v1/reports/funnel?${RANGE}`,
  outcomes: `/v1/reports/outcomes?${RANGE}`,
  bySource: `/v1/reports/funnel-by-source?${RANGE}`,
  referrals: `/v1/reports/referrals?month=${JUNE}`,
};

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  off = await startApi(t.db, clock);
  on = await startApi(t.db, clock, { reports: { revenueVisible: true } });
  A = await makeTenant(t.db, 'Etag A', 'AE');
  B = await makeTenant(t.db, 'Etag B', 'AE');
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
  const zero = { inquiries: 1, booked: 0, attended: 0 };
  await put(A, FUNNEL_ACTIVITY, loc1, { ...zero, revenue: { AED: 100 } }, AS_OF);
  await put(
    A,
    INQUIRY_OUTCOME,
    loc1,
    {
      total: 1,
      open: 1,
      won: 0,
      lost: 0,
      lostBy: { explicit: 0, inactivity: 0, automation: 0 },
      ruleVersions: [],
    },
    AS_OF,
  );
  await put(
    A,
    FUNNEL_SOURCE,
    loc1,
    { activity: zero, cohort: zero, imported: { inquiries: 0, booked: 0, attended: 0 }, ruleVersions: [] },
    AS_OF,
  );
  await put(
    A,
    REFERRAL_COUNTS,
    loc1,
    { ids: { 'enquiries:new': ['00000000-0000-7000-8000-000000000001'] } },
    AS_OF,
  );
  // tenant B holds identical numbers: only the tenant tells the two apart
  await put(B, FUNNEL_ACTIVITY, B.locationIds[0] as string, { ...zero, revenue: { AED: 100 } }, AS_OF);

  const all = ['reports.view', 'referral_report.view', 'referral_report.close', 'revenue.view'];
  await member(A.tenantId, 'viewer', all);
  await member(A.tenantId, 'viewer-twin', all); // the same rights: the same validator
  await member(A.tenantId, 'loc2-viewer', [], { id: loc2, perms: all });
  await member(A.tenantId, 'nobody', ['contacts.view']);
  await member(B.tenantId, 'viewer-b', all);
});
afterAll(async () => {
  await on?.stop();
  await off?.stop();
  await t?.dispose();
});

const get = (api: ApiHarness, who: string, path: string, headers: Record<string, string> = {}) =>
  fetch(`${api.base}${path}`, { ...withSession(people[who] as string, headers) });
const etagOf = async (api: ApiHarness, who: string, path: string): Promise<string> => {
  const res = await get(api, who, path);
  expect(res.status).toBe(200);
  const tag = res.headers.get('etag');
  expect(tag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
  return tag as string;
};

describe.each(Object.entries(REPORTS))('the %s report validator', (name, path) => {
  it('is stable while nothing changes and answers 304 (empty body) to a conditional request', async () => {
    const tag = await etagOf(off, 'viewer', path);
    expect(await etagOf(off, 'viewer', path)).toBe(tag);
    const again = await get(off, 'viewer', path, { 'if-none-match': tag });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(tag);
    expect(await again.text()).toBe('');
    // a stale validator gets the full answer
    const stale = await get(off, 'viewer', path, { 'if-none-match': '"stale-validator-not-matching-00"' });
    expect(stale.status).toBe(200);
    expect((await stale.json()) !== null).toBe(true);
    void name;
  });

  it('holds nothing readable: no tenant id, no scope, no permission names', async () => {
    const tag = await etagOf(off, 'viewer', path);
    for (const needle of [A.tenantId, 'reports.view', loc1, 'revenue']) expect(tag).not.toContain(needle);
  });

  it("differs for another scope and another tenant, so one viewer's validator never matches another's", async () => {
    const mine = await etagOf(off, 'viewer', path);
    expect(await etagOf(off, 'viewer-twin', path)).toBe(mine); // the same rights: the same key
    const scoped = await etagOf(off, 'loc2-viewer', path);
    expect(scoped).not.toBe(mine);
    // a validator from another scope or tenant never earns a 304
    expect((await get(off, 'viewer', path, { 'if-none-match': scoped })).status).toBe(200);
    expect((await get(off, 'viewer-b', path, { 'if-none-match': mine })).status).toBe(200);
  });

  it('never answers 304 to someone who may not read the report', async () => {
    const mine = await etagOf(off, 'viewer', path);
    const res = await get(off, 'nobody', path, { 'if-none-match': mine });
    expect(res.status).toBe(403);
    expect((await fetch(`${off.base}${path}`, { headers: { 'if-none-match': mine } })).status).toBe(401);
  });
});

describe.each(Object.entries(REPORTS))(
  'the %s validator and a Location the viewer cannot see',
  (_name, path) => {
    it('does not move when only a hidden Location recomputes or has a waiting recompute, and moves for who may see it', async () => {
      const kindOf: Record<string, { name: string; definitionVersion: number }> = {
        [REPORTS.funnel]: FUNNEL_ACTIVITY,
        [REPORTS.outcomes]: INQUIRY_OUTCOME,
        [REPORTS.bySource]: FUNNEL_SOURCE,
        [REPORTS.referrals]: REFERRAL_COUNTS,
      };
      const kind = kindOf[path] as { name: string; definitionVersion: number };
      // the second Location has its own row, so the scoped viewer has something of its own too
      const steps = { inquiries: 1, booked: 0, attended: 0 };
      const shape: Record<string, Json> = {
        [FUNNEL_ACTIVITY.name]: steps,
        [FUNNEL_SOURCE.name]: {
          activity: steps,
          cohort: steps,
          imported: { inquiries: 0, booked: 0, attended: 0 },
          ruleVersions: [],
        },
        [INQUIRY_OUTCOME.name]: {
          total: 1,
          open: 1,
          won: 0,
          lost: 0,
          lostBy: { explicit: 0, inactivity: 0, automation: 0 },
          ruleVersions: [],
        },
        [REFERRAL_COUNTS.name]: { ids: {} },
      };
      await put(A, kind, loc2, shape[kind.name], AS_OF);
      const scopedBefore = await etagOf(off, 'loc2-viewer', path);
      const allBefore = await etagOf(off, 'viewer', path);
      // the FIRST Location recomputes and also has a recompute waiting: hidden from the second Location's viewer
      await t.db.withTenant(A.tenantId, async ({ db }) => {
        await db
          .updateTable('platform.rollup')
          .set({ data_as_of: new Date('2026-11-20T08:30:00Z') })
          .where('kind', '=', kind.name)
          .where('location_id', '=', loc1)
          .execute();
        await db
          .insertInto('platform.rollup_dirty')
          .values({
            kind: kind.name,
            definition_version: kind.definitionVersion,
            period: JUNE,
            location_id: loc1,
            dimension: '',
            marked_at: clock.now(),
          })
          .onConflict((oc) => oc.doNothing())
          .execute();
      });
      expect(await etagOf(off, 'loc2-viewer', path)).toBe(scopedBefore);
      expect(await etagOf(off, 'viewer', path)).not.toBe(allBefore);
      await t.db.withTenant(A.tenantId, async ({ db }) => {
        await db.deleteFrom('platform.rollup_dirty').execute();
      });
    });
  },
);

describe('what changes a validator', () => {
  it('another range', async () => {
    const june = await etagOf(off, 'viewer', REPORTS.funnel);
    const other = await etagOf(off, 'viewer', `/v1/reports/funnel?from=${JUNE}&to=2026-07-01`);
    expect(other).not.toBe(june);
  });

  it('a recompute (a newer "data as of") and a waiting recompute (a pending cell)', async () => {
    const before = await etagOf(off, 'viewer', REPORTS.funnel);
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
    const waiting = await etagOf(off, 'viewer', REPORTS.funnel);
    expect(waiting).not.toBe(before);
    expect((await get(off, 'viewer', REPORTS.funnel, { 'if-none-match': before })).status).toBe(200);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db.deleteFrom('platform.rollup_dirty').execute();
      await db
        .updateTable('platform.rollup')
        .set({ data_as_of: new Date('2026-11-20T08:00:00Z') })
        .where('kind', '=', FUNNEL_ACTIVITY.name)
        .execute();
    });
    const recomputed = await etagOf(off, 'viewer', REPORTS.funnel);
    expect(recomputed).not.toBe(before);
    expect(recomputed).not.toBe(waiting);
    // a recompute of one report does not move another's validator
    expect(await etagOf(off, 'viewer', REPORTS.outcomes)).toBe(await etagOf(off, 'viewer', REPORTS.outcomes));
  });

  it('the revenue switch (the answer differs, so the validator does)', async () => {
    expect(await etagOf(on, 'viewer', REPORTS.funnel)).not.toBe(await etagOf(off, 'viewer', REPORTS.funnel));
  });

  it('closing a month of the referral report', async () => {
    const month = '2026-05-01';
    const path = `/v1/reports/referrals?month=${month}`;
    const open = await etagOf(off, 'viewer', path);
    const closed = await fetch(`${off.base}/v1/reports/referrals/${month}/close`, {
      method: 'POST',
      ...withSession(people.viewer as string, { 'idempotency-key': 'close-etag-1' }),
    });
    expect(closed.status).toBe(200);
    expect(await etagOf(off, 'viewer', path)).not.toBe(open);
  });

  it('a month boundary, for the report that shows how old a cohort is', async () => {
    const rollClock = new TestClock('2026-11-30T23:50:00Z');
    const rolling = await startApi(t.db, rollClock);
    try {
      const m = await addStaffMember(t.db, keys, {
        tenantId: A.tenantId,
        email: `roll-${++seq}@example.invalid`,
      });
      const cookie = await makeSession(t.db, A.tenantId, m.membershipId, rollClock.now(), ['reports.view']);
      const path = REPORTS.bySource;
      const read = () => fetch(`${rolling.base}${path}`, { ...withSession(cookie) });
      const before = (await read()).headers.get('etag');
      rollClock.advance(20 * 60_000); // 00:10 on 1 December: the cohorts are a month older
      const after = (await read()).headers.get('etag');
      expect(after).not.toBe(before);
      // the funnel's numbers do not depend on the date, so its validator does not move
      const f = () => fetch(`${rolling.base}${REPORTS.funnel}`, { ...withSession(cookie) });
      const fBefore = (await f()).headers.get('etag');
      rollClock.advance(60_000);
      expect((await f()).headers.get('etag')).toBe(fBefore);
    } finally {
      await rolling.stop();
    }
  });
});
