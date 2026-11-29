// GET /v1/reports/portfolio (M7-05; PADR-052; A6 gap j): one person's view across the tenants they belong to. The
// tenants come from the person's own active Memberships, never from the request; a tenant without reports.portfolio is
// left out; a removed Membership drops its tenant on the next request; revenue is hidden by the platform switch and,
// when on, shown in the totals only if the caller may see it in every tenant shown, never summed across currencies.
// Real PostgreSQL over HTTP. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember, type IdentityKeys, removeMembership } from '../src/platform/identity/index.ts';
import { FUNNEL_ACTIVITY } from '../src/platform/reporting/index.ts';
import {
  type ApiHarness,
  grantPermissions,
  makeServiceClient,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let off: ApiHarness;
let on: ApiHarness;
let keys: IdentityKeys;
let A: Tenant; // AED
let B: Tenant; // INR
let C: Tenant; // the person has reports.view there but not reports.portfolio
let D: Tenant; // another group's tenant: the person is not a member
const clock = new TestClock('2026-11-20T08:00:00Z');
const JUNE = '2026-06-01';
const AS_OF_A = new Date('2026-11-19T10:00:00Z');
const AS_OF_B = new Date('2026-11-18T05:00:00Z');

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

async function putRollup(tenant: Tenant, locationId: string, v: Json, asOf: Date) {
  await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    await db
      .insertInto('platform.rollup')
      .values({
        kind: FUNNEL_ACTIVITY.name,
        definition_version: FUNNEL_ACTIVITY.definitionVersion,
        period: JUNE,
        location_id: locationId,
        dimension: '',
        values: JSON.stringify(v),
        data_as_of: asOf,
      })
      .execute();
  });
}

const sessions: Record<string, string> = {};
const memberships: Record<string, string> = {};
async function person(label: string, email: string, placements: { tenant: Tenant; perms: string[] }[]) {
  let first = true;
  for (const { tenant, perms } of placements) {
    const m = await addStaffMember(t.db, keys, { tenantId: tenant.tenantId, email });
    memberships[`${label}:${tenant.tenantId}`] = m.membershipId;
    if (first) {
      sessions[label] = await makeSession(t.db, tenant.tenantId, m.membershipId, on.clock.now(), perms);
      first = false;
    } else {
      await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: m.membershipId }, perms);
    }
  }
}

let aLoc2: string;
beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  off = await startApi(t.db, clock);
  on = await startApi(t.db, clock, { reports: { revenueVisible: true } });
  A = await makeTenant(t.db, 'Portfolio A', 'AE');
  B = await makeTenant(t.db, 'Portfolio B', 'IN');
  C = await makeTenant(t.db, 'Portfolio C', 'AE');
  D = await makeTenant(t.db, 'Portfolio D', 'AE');
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    aLoc2 = (
      await db
        .insertInto('platform.location')
        .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  });
  const aLoc1 = A.locationIds[0] as string;
  await putRollup(A, aLoc1, { inquiries: 10, booked: 6, attended: 4, revenue: { AED: 120000 } }, AS_OF_A);
  await putRollup(A, aLoc2, { inquiries: 2, booked: 1, attended: 1, revenue: { AED: 5000 } }, AS_OF_A);
  await putRollup(
    B,
    B.locationIds[0] as string,
    { inquiries: 7, booked: 3, attended: 2, revenue: { INR: 900000 } },
    AS_OF_B,
  );
  await putRollup(C, C.locationIds[0] as string, { inquiries: 50, booked: 50, attended: 50 }, AS_OF_A);
  await putRollup(
    D,
    D.locationIds[0] as string,
    { inquiries: 99, booked: 99, attended: 99, revenue: { AED: 1 } },
    AS_OF_A,
  );

  const all = ['reports.view', 'reports.portfolio', 'revenue.view'];
  await person('owner', 'owner-group@example.invalid', [
    { tenant: A, perms: all },
    { tenant: B, perms: all },
    { tenant: C, perms: ['reports.view'] }, // no reports.portfolio there
  ]);
  // revenue in A only: the combined revenue must not appear (a partial sum would read as the whole)
  await person('partial', 'partial-group@example.invalid', [
    { tenant: A, perms: all },
    { tenant: B, perms: ['reports.view', 'reports.portfolio'] },
  ]);
  await person('lone', 'lone-group@example.invalid', [{ tenant: A, perms: all }]);
  await person('nothing', 'nothing-group@example.invalid', [{ tenant: A, perms: ['reports.view'] }]);
  await person('portfolioOnly', 'portfolio-only@example.invalid', [
    { tenant: A, perms: ['reports.portfolio'] },
  ]);
});
afterAll(async () => {
  await on?.stop();
  await off?.stop();
  await t?.dispose();
});

const get = (api: ApiHarness, who: string, path: string) =>
  fetch(`${api.base}${path}`, { ...withSession(sessions[who] as string) });
const portfolio = async (api: ApiHarness, who: string): Promise<Json> => {
  const res = await get(api, who, `/v1/reports/portfolio?from=${JUNE}&to=${JUNE}`);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = JSON.parse(text);
  validate('PortfolioReport', body);
  return body;
};
const ids = (body: Json) => body.tenants.map((x: Json) => x.tenant_id).sort();

describe('GET /v1/reports/portfolio', () => {
  it('shows each tenant where the person holds reports.portfolio, with names, totals and the oldest "data as of"', async () => {
    const r = await portfolio(off, 'owner');
    expect(ids(r)).toEqual([A.tenantId, B.tenantId].sort()); // not C (no reports.portfolio), not D (not a member)
    expect(r.tenants.find((x: Json) => x.tenant_id === A.tenantId)?.tenant_name).toBe('Portfolio A');
    expect(r.totals).toEqual({ inquiries: 19, booked: 10, attended: 7 });
    expect(r.data_as_of).toBe(AS_OF_B.toISOString());
    expect(r.tenants.find((x: Json) => x.tenant_id === B.tenantId)?.data_as_of).toBe(AS_OF_B.toISOString());
    expect(JSON.stringify(r)).not.toContain(C.tenantId);
    expect(JSON.stringify(r)).not.toContain(D.tenantId);
  });

  it('is left out, not shown as empty, where the person lacks reports.portfolio', async () => {
    const r = await portfolio(off, 'nothing'); // reports.view only, in the one tenant they belong to
    expect(r).toEqual({ data_as_of: null, tenants: [], totals: { inquiries: 0, booked: 0, attended: 0 } });
  });

  it('a person who belongs to one tenant sees only it, whatever other tenants hold', async () => {
    const r = await portfolio(off, 'lone');
    expect(ids(r)).toEqual([A.tenantId]);
    expect(r.totals).toEqual({ inquiries: 12, booked: 7, attended: 5 });
  });

  it('cannot be pointed at a tenant: no tenant selector exists', async () => {
    // a tenant named in the query string is dropped by the schema and has no effect
    for (const q of [`&tenant_id=${D.tenantId}`, `&tenants=${D.tenantId}`]) {
      const res = await get(off, 'lone', `/v1/reports/portfolio?from=${JUNE}&to=${JUNE}${q}`);
      expect(res.status).toBe(200);
      expect(ids(await res.json())).toEqual([A.tenantId]);
    }
    const sneaky = await fetch(`${off.base}/v1/reports/portfolio?from=${JUNE}&to=${JUNE}`, {
      ...withSession(sessions.lone as string, { 'x-tenant-id': D.tenantId }),
    });
    expect(sneaky.status).toBe(400); // a tenant header that does not match the session is refused (tenant_mismatch)
    expect((await sneaky.json()).code).toBe('tenant_mismatch');
  });

  it('needs a session and a valid range', async () => {
    expect((await fetch(`${off.base}/v1/reports/portfolio?from=${JUNE}&to=${JUNE}`)).status).toBe(401);
    for (const q of ['from=2026-06-15&to=2026-06-15', `from=${JUNE}`, 'from=2020-01-01&to=2026-06-01']) {
      expect((await get(off, 'lone', `/v1/reports/portfolio?${q}`)).status).toBe(400);
    }
  });

  it('inside a shown tenant a person gets only the Locations they may report on', async () => {
    // reports.portfolio tenant-wide in A, reports.view only at A's second Location
    const m = await addStaffMember(t.db, keys, { tenantId: A.tenantId, email: 'loc-scoped@example.invalid' });
    sessions.locScoped = await makeSession(t.db, A.tenantId, m.membershipId, on.clock.now(), [
      'reports.portfolio',
    ]);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: m.membershipId },
      ['reports.view'],
      aLoc2,
    );
    const r = await portfolio(off, 'locScoped');
    expect(ids(r)).toEqual([A.tenantId]);
    expect(r.tenants[0].data.map((x: Json) => x.location_id)).toEqual([aLoc2]);
    expect(r.totals).toEqual({ inquiries: 2, booked: 1, attended: 1 });
  });

  it('where the person holds reports.portfolio but reports.view nowhere, the tenant is shown with no rows', async () => {
    const r = await portfolio(off, 'portfolioOnly');
    expect(ids(r)).toEqual([A.tenantId]);
    expect(r.tenants[0].data).toEqual([]);
    expect(r.totals).toEqual({ inquiries: 0, booked: 0, attended: 0 });
  });

  it("refuses a service client (the view is a person's own) and carries no-store on the refusal", async () => {
    await makeServiceClient(t.db, A.tenantId, 'svc-portfolio');
    const token = await on.token({ tenantId: A.tenantId, clientId: 'svc-portfolio' });
    const res = await fetch(`${on.base}/v1/reports/portfolio?from=${JUNE}&to=${JUNE}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const noSession = await fetch(`${on.base}/v1/reports/portfolio?from=${JUNE}&to=${JUNE}`);
    expect(noSession.status).toBe(401);
  });

  it('stores nothing: no rollup, audit or other row appears from reading it', async () => {
    const count = async () => {
      const pg = await t.raw('postgres');
      try {
        const r = await pg.query(
          `select (select count(*) from platform.rollup) + (select count(*) from platform.rollup_dirty)
                + (select count(*) from platform.audit_log) + (select count(*) from platform.work_item) as n`,
        );
        return Number(r.rows[0].n);
      } finally {
        await pg.end();
      }
    };
    const before = await count();
    await portfolio(off, 'owner');
    await portfolio(on, 'owner');
    expect(await count()).toBe(before);
  });
});

describe('revenue in the portfolio', () => {
  it('is hidden everywhere while the platform switch is off, even for someone who may see it in every tenant', async () => {
    const r = await portfolio(off, 'owner');
    expect('revenue' in r.totals).toBe(false);
    for (const tenant of r.tenants) for (const row of tenant.data) expect('revenue' in row).toBe(false);
    expect(JSON.stringify(r)).not.toMatch(/AED|INR|revenue/);
  });

  it('with the switch on, appears in the totals only when visible in every tenant shown, one currency at a time', async () => {
    const r = await portfolio(on, 'owner');
    expect(r.totals.revenue).toEqual({ AED: 125000, INR: 900000 }); // never added across currencies
    const partial = await portfolio(on, 'partial'); // may not see revenue in B
    expect('revenue' in partial.totals).toBe(false);
    const b = partial.tenants.find((x: Json) => x.tenant_id === B.tenantId);
    expect(b.data.every((row: Json) => !('revenue' in row))).toBe(true);
    const a = partial.tenants.find((x: Json) => x.tenant_id === A.tenantId);
    expect(a.data.some((row: Json) => 'revenue' in row)).toBe(true); // A's own rows keep theirs
  });

  it('with revenue.view at one Location only, that Location shows it and the combined totals do not', async () => {
    const m = await addStaffMember(t.db, keys, { tenantId: A.tenantId, email: 'rev-loc@example.invalid' });
    sessions.revLoc = await makeSession(t.db, A.tenantId, m.membershipId, on.clock.now(), [
      'reports.view',
      'reports.portfolio',
    ]);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: m.membershipId },
      ['revenue.view'],
      aLoc2,
    );
    const r = await portfolio(on, 'revLoc');
    const rows = r.tenants[0].data as Json[];
    expect(rows).toHaveLength(2);
    expect(rows.find((x) => x.location_id === aLoc2)?.revenue).toEqual({ AED: 5000 });
    expect('revenue' in (rows.find((x) => x.location_id === A.locationIds[0]) as Json)).toBe(false);
    expect('revenue' in r.totals).toBe(false); // a partial sum would read as the whole
  });
});

describe('a removed Membership', () => {
  it('drops its tenant at the very next request', async () => {
    expect(ids(await portfolio(off, 'owner'))).toEqual([A.tenantId, B.tenantId].sort());
    await t.db.withTenant(B.tenantId, (tx) =>
      removeMembership(tx, memberships[`owner:${B.tenantId}`] as string, clock.now()),
    );
    const after = await portfolio(off, 'owner');
    expect(ids(after)).toEqual([A.tenantId]);
    expect(after.totals).toEqual({ inquiries: 12, booked: 7, attended: 5 });
    expect(JSON.stringify(after)).not.toContain(B.tenantId);
  });
});

describe('every other way of losing access drops the tenant at the next request', () => {
  let E: Tenant;
  beforeAll(async () => {
    E = await makeTenant(t.db, 'Portfolio E', 'AE');
    await putRollup(E, E.locationIds[0] as string, { inquiries: 3, booked: 2, attended: 1 }, AS_OF_A);
  });
  const all = ['reports.view', 'reports.portfolio'];

  it('an expired Membership', async () => {
    await person('expiring', 'expiring-group@example.invalid', [
      { tenant: A, perms: all },
      { tenant: E, perms: all },
    ]);
    expect(ids(await portfolio(off, 'expiring'))).toEqual([A.tenantId, E.tenantId].sort());
    await t.db.withTenant(E.tenantId, async ({ db }) => {
      await db
        .updateTable('iam.membership')
        .set({ expires_at: new Date('2026-11-01T00:00:00Z') })
        .where('id', '=', memberships[`expiring:${E.tenantId}`] as string)
        .execute();
    });
    expect(ids(await portfolio(off, 'expiring'))).toEqual([A.tenantId]);
  });

  it('a revoked role assignment (the Membership stays)', async () => {
    await person('revoked', 'revoked-group@example.invalid', [
      { tenant: A, perms: all },
      { tenant: E, perms: all },
    ]);
    expect(ids(await portfolio(off, 'revoked'))).toEqual([A.tenantId, E.tenantId].sort());
    await t.db.withTenant(E.tenantId, async ({ db }) => {
      await db
        .deleteFrom('iam.role_assignment')
        .where('membership_id', '=', memberships[`revoked:${E.tenantId}`] as string)
        .execute();
    });
    expect(ids(await portfolio(off, 'revoked'))).toEqual([A.tenantId]);
  });

  it('a tenant that is no longer active', async () => {
    await person('suspending', 'suspending-group@example.invalid', [
      { tenant: A, perms: all },
      { tenant: E, perms: all },
    ]);
    expect(ids(await portfolio(off, 'suspending'))).toEqual([A.tenantId, E.tenantId].sort());
    const pg = await t.raw('postgres');
    try {
      await pg.query(`update platform.tenant set state = 'suspended' where id = $1`, [E.tenantId]);
    } finally {
      await pg.end();
    }
    expect(ids(await portfolio(off, 'suspending'))).toEqual([A.tenantId]);
  });
});
