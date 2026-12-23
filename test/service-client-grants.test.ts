// M10-22 (review 3 M5; PADR-044, 040, 092): a tenant admin gives and takes roles from a service client through
// PUT /v1/service-clients/{id}/grants. What is proved: a client with no role is refused (403) and the role works at its
// next request; the caller needs service_clients.manage, roles.manage or roles.assign, a Membership and a fresh second
// factor; the escalation rule and its mirror apply (audited); a client never gets the Tenant admin role or a role with an
// admin-tier permission, members.manage or security.manage (owner decision 2026-12-21); only the tenant and Location
// scopes; a disabled client may only lose roles; another tenant's client, role and Location answer like unknown ones.
// Real PostgreSQL, real HTTP; synthetic data only.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  CLIENT_FORBIDDEN_PERMISSIONS,
  ensureTenantAdminRole,
  FIELD_VISIBILITY_PERMISSIONS,
  platformPermissions,
  ROLE_SWITCH_PERMISSIONS,
} from '../src/platform/policy/index.ts';
import { ROLE_TEMPLATES, TEMPLATE_TOP_UPS } from '../src/platform/policy/role-templates.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { sfCall } from './support/second-factor.ts';
import {
  BASE,
  bearerCall,
  disableDirectly,
  type Json,
  MANAGE,
  makeCookieSecondFactorFresh,
  registerClient,
  type Tenant,
} from './support/service-client.ts';

const BIG = { partnerPerMinute: 1_000_000, uiPerMinute: 1_000_000, preAuthPerMinute: 1_000_000 };
const clock = new TestClock('2026-12-21T10:00:00Z');
let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let seq = 0;
const keys = testKeys();

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, { rateLimit: BIG });
  A = await makeTenant(t.db, 'Client grants A', 'AE');
  B = await makeTenant(t.db, 'Client grants B', 'IN');
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const ADMIN = [MANAGE, 'roles.manage', 'locations.view'];
/** a signed-in staff member of their own (roles given to one member add up, so every caller is a new one) */
const caller = async (tenant: Tenant, perms: string[]) => {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `admin-${++seq}@example.invalid`,
  });
  return makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), perms);
};
const fresh = async (tenant: Tenant, perms: string[] = ADMIN) => {
  const cookie = await caller(tenant, perms);
  await makeCookieSecondFactorFresh(t, cookie, clock.now());
  return cookie;
};
const role = (tenant: Tenant, permissions: string[], over: { is_system?: boolean } = {}) =>
  t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('iam.role')
      .values({ name: `Client role ${++seq}`, ...over })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('iam.role_permission')
      .values(permissions.map((permission) => ({ role_id: r.id, permission })))
      .execute();
    return r.id;
  });
const put = (cookie: string, id: string, assignments: Json[]) =>
  sfCall(api, cookie, 'PUT', `${BASE}/${id}/grants`, { role_assignments: assignments });
const tenantWide = (roleId: string) => ({ role_id: roleId, scope_type: 'tenant' });
const grantsOf = (tenant: Tenant, clientId: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('iam.role_assignment')
      .select(['role_id', 'scope_type', 'location_id'])
      .where('service_client_id', '=', clientId)
      .orderBy('role_id')
      .execute(),
  );
const auditOf = (tenant: Tenant, action: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db.selectFrom('platform.audit_log').select(['entity_id', 'data']).where('action', '=', action).execute(),
  );
const locationsAs = async (tenant: Tenant, clientId: string) => {
  const token = await api.token({ tenantId: tenant.tenantId, clientId });
  return bearerCall(api, token, 'GET', '/v1/locations');
};

describe('a tenant admin gives a service client roles (M10-22)', () => {
  it('a client with no role is refused; a role works at its next request; an empty set takes it away; each change is audited by ids', async () => {
    const cookie = await fresh(A);
    const client = await registerClient(t.db, A);
    const viewer = await role(A, ['locations.view']);
    expect((await locationsAs(A, client.clientId)).status).toBe(403);

    const given = await put(cookie, client.id, [tenantWide(viewer)]);
    expect(given.status, await given.clone().text()).toBe(200);
    expect((await given.json()).data.map((g: Json) => [g.role_id, g.scope_type])).toEqual([
      [viewer, 'tenant'],
    ]);
    expect((await locationsAs(A, client.clientId)).status).toBe(200);

    const taken = await put(cookie, client.id, []);
    expect(taken.status).toBe(200);
    expect(await grantsOf(A, client.id)).toEqual([]);
    expect((await locationsAs(A, client.clientId)).status).toBe(403);

    const rows = (await auditOf(A, 'service_client.roles_changed')).filter((r) => r.entity_id === client.id);
    expect(rows.map((r) => (r.data as Json).after_role_ids)).toEqual([[viewer], []]);
    expect(JSON.stringify(rows)).not.toContain('Client role');
  });

  it('a Location scope gives the role in that Location only', async () => {
    const cookie = await fresh(A);
    const client = await registerClient(t.db, A);
    const viewer = await role(A, ['locations.view']);
    const loc = A.locationIds[0] as string;
    const res = await put(cookie, client.id, [{ role_id: viewer, scope_type: 'location', location_id: loc }]);
    expect(res.status).toBe(200);
    expect(await grantsOf(A, client.id)).toEqual([
      { role_id: viewer, scope_type: 'location', location_id: loc },
    ]);
    // a second Location exists, but the client sees only the one its role was given in
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .insertInto('platform.location')
        .values({
          name: `Grants second ${++seq}`,
          country_code: 'AE',
          time_zone: 'Asia/Dubai',
          phone_country: 'AE',
        })
        .execute(),
    );
    const seen = await locationsAs(A, client.clientId);
    expect(seen.status).toBe(200);
    expect((await seen.json()).data.map((l: Json) => l.id)).toEqual([loc]);
  });

  it('refuses a caller without a fresh second factor, without roles.manage or roles.assign, without service_clients.manage, and a service client; nothing changes', async () => {
    const client = await registerClient(t.db, A);
    const viewer = await role(A, ['locations.view']);
    const stale = await caller(A, ADMIN);
    const noStepUp = await put(stale, client.id, [tenantWide(viewer)]);
    expect(noStepUp.status).toBe(403);
    expect((await noStepUp.json()).code).toBe('second_factor_required');
    expect(
      (await put(await fresh(A, [MANAGE, 'locations.view']), client.id, [tenantWide(viewer)])).status,
    ).toBe(403);
    expect(
      (await put(await fresh(A, ['roles.manage', 'locations.view']), client.id, [tenantWide(viewer)])).status,
    ).toBe(403);
    const robot = await registerClient(t.db, A, { permissions: [MANAGE, 'roles.manage', 'locations.view'] });
    const token = await api.token({ tenantId: A.tenantId, clientId: robot.clientId });
    expect(
      (await bearerCall(api, token, 'PUT', `${BASE}/${client.id}/grants`, { role_assignments: [] })).status,
    ).toBe(403);
    expect(await grantsOf(A, client.id)).toEqual([]);
  });

  it('the escalation rule and its mirror: a role the caller could not give is refused, and so is taking one away; both audited', async () => {
    const client = await registerClient(t.db, A);
    const reporter = await role(A, ['locations.view', 'reports.view']);
    const narrow = await fresh(A, [MANAGE, 'roles.assign', 'locations.view']);
    const before = (await auditOf(A, 'access.escalation_denied')).length;
    expect((await put(narrow, client.id, [tenantWide(reporter)])).status).toBe(403);
    expect(await grantsOf(A, client.id)).toEqual([]);

    expect(
      (await put(await fresh(A, [...ADMIN, 'reports.view']), client.id, [tenantWide(reporter)])).status,
    ).toBe(200);
    expect((await put(narrow, client.id, [])).status).toBe(403);
    expect((await grantsOf(A, client.id)).map((g) => g.role_id)).toEqual([reporter]);
    expect((await auditOf(A, 'access.escalation_denied')).length).toBe(before + 2);
    // roles.assign alone is enough for a role the caller holds everything of (PADR-096)
    const assigner = await fresh(A, [MANAGE, 'roles.assign', 'locations.view', 'reports.view']);
    expect((await put(assigner, client.id, [])).status).toBe(200);
    expect(await grantsOf(A, client.id)).toEqual([]);
  });

  it('never gives a client the Tenant admin role or a role with an admin permission, members.manage or security.manage', async () => {
    const cookie = await fresh(A, [...ADMIN, 'members.manage', 'security.manage', 'roles.assign']);
    const client = await registerClient(t.db, A);
    await ensureTenantAdminRole(t.db, {
      tenantId: A.tenantId,
      membershipId: A.adminMembershipId as string,
      catalogue: platformPermissions(),
    });
    const systemRole = await t.db.withTenant(A.tenantId, async ({ db }) => {
      const r = await db
        .selectFrom('iam.role')
        .select('id')
        .where('is_system', '=', true)
        .executeTakeFirstOrThrow();
      return r.id;
    });
    for (const roleId of [
      systemRole,
      await role(A, ['locations.view', 'members.manage']),
      await role(A, ['locations.view', 'roles.assign']),
      await role(A, ['locations.view', 'security.manage']),
    ]) {
      const res = await put(cookie, client.id, [tenantWide(roleId)]);
      expect(res.status, roleId).toBe(400);
      expect((await res.json()).errors).toEqual([{ field: 'role_assignments', code: 'admin_role' }]);
    }
    expect(await grantsOf(A, client.id)).toEqual([]);
  });

  // M12-25, the coordinator's choice: a client never sees sensitive, health or clinical fields
  const TIER = 'health_data.view';
  const HOLDER = [...ADMIN, ...FIELD_VISIBILITY_PERMISSIONS];
  const flip = (cookie: string, roleId: string, permission: string, granted = true) =>
    sfCall(api, cookie, 'POST', `/v1/roles/${roleId}/field-visibility`, { permission, granted });
  const holds = (roleId: string) =>
    t.db.withTenant(A.tenantId, async ({ db }) =>
      (
        await db
          .selectFrom('iam.role_permission')
          .select('permission')
          .where('role_id', '=', roleId)
          .orderBy('permission')
          .execute()
      ).map((r) => r.permission),
    );

  it('refuses a role with a field-visibility tier for a client, audited; one it already holds can be taken away', async () => {
    const cookie = await fresh(A, HOLDER);
    const client = await registerClient(t.db, A);
    for (const tier of FIELD_VISIBILITY_PERMISSIONS) {
      const res = await put(cookie, client.id, [tenantWide(await role(A, ['locations.view', tier]))]);
      expect(res.status, tier).toBe(403);
      expect((await res.json()).code, tier).toBe('forbidden');
    }
    expect(await grantsOf(A, client.id)).toEqual([]);
    const denied = (await auditOf(A, 'access.escalation_denied')).filter((r) => r.entity_id === client.id);
    expect(denied.map((r) => (r.data as Json).reason)).toEqual(Array(3).fill('not_allowed'));

    const old = await registerClient(t.db, A, { permissions: ['locations.view', TIER] }); // from before the rule
    expect(await grantsOf(A, old.id)).toHaveLength(1);
    expect((await put(cookie, old.id, [])).status).toBe(200);
    expect(await grantsOf(A, old.id)).toEqual([]);
  });

  it('refuses to switch a tier on for a role a client holds, audited; off, and after the client lost the role, it works', async () => {
    const cookie = await fresh(A, HOLDER);
    const client = await registerClient(t.db, A);
    const viewer = await role(A, ['locations.view']);
    expect((await put(cookie, client.id, [tenantWide(viewer)])).status).toBe(200);
    for (const tier of FIELD_VISIBILITY_PERMISSIONS) {
      const res = await flip(cookie, viewer, tier);
      expect(res.status, tier).toBe(403);
      expect((await res.json()).code, tier).toBe('forbidden');
      expect((await flip(cookie, viewer, tier, false)).status, tier).toBe(200);
    }
    expect(await holds(viewer)).toEqual(['locations.view']);
    const denied = (await auditOf(A, 'access.escalation_denied')).filter((r) => r.entity_id === viewer);
    expect(denied.map((r) => (r.data as Json).attempted)).toEqual(
      Array(3).fill('add_permission_to_client_role'),
    );
    expect((await put(cookie, client.id, [])).status).toBe(200);
    expect((await flip(cookie, viewer, TIER)).status).toBe(200);
    expect(await holds(viewer)).toEqual([TIER, 'locations.view']);
  });

  it('the grant and the switch at the same moment: one passes, never both', async () => {
    // The row lock both take is held here first, so the two wait side by side and are then let go together.
    // `seen` is a second connection: inside a transaction PostgreSQL shows the activity as it was at the first look.
    const [lock, seen] = [await t.raw('postgres'), await t.raw('postgres')];
    const [granter, switcher] = [await fresh(A, HOLDER), await fresh(A, HOLDER)];
    for (let round = 0; round < 6; round++) {
      const client = await registerClient(t.db, A);
      const viewer = await role(A, ['locations.view']);
      await lock.query('begin');
      await lock.query('select 1 from iam.role where id = $1 for update', [viewer]);
      const give = () => put(granter, client.id, [tenantWide(viewer)]);
      const widen = () => flip(switcher, viewer, TIER);
      const both = Promise.all(round % 2 ? [give(), widen()] : [widen(), give()]);
      try {
        await vi.waitFor(
          async () => {
            const w = await seen.query(
              `select count(*)::int as n from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock' and query like '%iam%role%'`,
            );
            expect(w.rows[0].n).toBe(2);
          },
          { timeout: 5_000, interval: 20 },
        );
      } finally {
        await lock.query('commit');
      }
      expect((await both).map((r) => r.status).sort(), `round ${round}`).toEqual([200, 403]);
      const given = (await grantsOf(A, client.id)).length === 1;
      expect((await holds(viewer)).includes(TIER), `round ${round}`).toBe(!given);
    }
  });

  it('only the tenant and Location scopes: the treating-doctor scope is a 400', async () => {
    const client = await registerClient(t.db, A);
    const viewer = await role(A, ['locations.view']);
    const res = await put(await fresh(A), client.id, [{ role_id: viewer, scope_type: 'treating_doctor' }]);
    expect(res.status).toBe(400);
    expect(await grantsOf(A, client.id)).toEqual([]);
  });

  it('a disabled client may only lose roles', async () => {
    const cookie = await fresh(A);
    const client = await registerClient(t.db, A, { permissions: ['locations.view'] });
    const viewer = await role(A, ['locations.view']);
    await disableDirectly(t.db, A, client.id, clock.now());
    const give = await put(cookie, client.id, [tenantWide(viewer)]);
    expect(give.status).toBe(400);
    expect((await give.json()).errors).toEqual([{ field: 'role_assignments', code: 'client_disabled' }]);
    expect((await put(cookie, client.id, [])).status).toBe(200);
    expect(await grantsOf(A, client.id)).toEqual([]);
  });

  it("another tenant's client, role and Location answer like unknown ones, and tenant B is untouched", async () => {
    const cookie = await fresh(A);
    const mine = await registerClient(t.db, A);
    const viewer = await role(A, ['locations.view']);
    const theirs = await registerClient(t.db, B, { permissions: ['locations.view'] });
    const theirRole = await role(B, ['locations.view']);
    const notFound = async (res: Response) => {
      expect(res.status).toBe(404);
      return await res.text();
    };
    const unknown = await notFound(await put(cookie, uuidv7(), []));
    expect(await notFound(await put(cookie, theirs.id, []))).toBe(unknown);
    expect(await notFound(await put(cookie, 'not-a-uuid', []))).toBe(unknown);
    expect(await notFound(await put(cookie, mine.id, [tenantWide(theirRole)]))).toBe(unknown);
    expect(
      await notFound(
        await put(cookie, mine.id, [
          { role_id: viewer, scope_type: 'location', location_id: B.locationIds[0] as string },
        ]),
      ),
    ).toBe(unknown);
    expect((await grantsOf(B, theirs.id)).length).toBe(1);
    expect(await grantsOf(A, mine.id)).toEqual([]);
  });

  // review LOW-1: the rule is checked when a role is given, so no other path may add a forbidden permission to a role
  // a client may already hold: the role switch and the template top-ups are pinned here
  it('no permission the role switch or a template top-up can add is one a client may never hold', () => {
    const forbidden = new Set<string>(CLIENT_FORBIDDEN_PERMISSIONS);
    expect(ROLE_SWITCH_PERMISSIONS.filter((p) => forbidden.has(p))).toEqual([]);
    for (const top of TEMPLATE_TOP_UPS) {
      if (!top.permissions.some((p) => forbidden.has(p))) continue;
      // a top-up may add one only to a role a client can never hold: its earlier shape already holds another
      const tpl = ROLE_TEMPLATES.find((r) => r.name === top.name);
      const earlier = (tpl?.permissions ?? []).filter((p) => !top.permissions.includes(p));
      expect(
        earlier.some((p) => forbidden.has(p)),
        top.name,
      ).toBe(true);
    }
  });
});
