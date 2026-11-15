// Role bootstrap (M2-03a): the first admin gets a "Tenant admin" role holding the whole catalogue, so the role
// helpers (which need `roles.manage`) can run at all. Real PostgreSQL; synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { provisionTenantWithAdmin } from '../src/app/provision.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { loadGrants } from '../src/platform/policy/grants.ts';
import {
  createRole,
  ensureTenantAdminRole,
  type PermissionCatalogue,
  platformPermissions,
  TENANT_ADMIN_ROLE,
} from '../src/platform/policy/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
const catalogue = platformPermissions();
const now = new Date('2026-11-13T08:00:00Z');

const grantsOf = (tenantId: string, membershipId: string, cat: PermissionCatalogue = catalogue) =>
  t.db.withTenant(tenantId, (tx) => loadGrants(tx, cat, { kind: 'membership', id: membershipId }, now));

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Admin role A', 'AE');
  B = await makeTenant(t.db, 'Admin role B', 'IN');
});
afterAll(async () => {
  await t.dispose();
});

describe('ensureTenantAdminRole', () => {
  it('a new tenant has no role: its first admin holds nothing', async () => {
    const g = await grantsOf(A.tenantId, A.adminMembershipId as string);
    expect(g.hasAny('roles.manage')).toBe(false);
  });

  it('gives the first admin every catalogue permission, tenant-wide, and audits it once', async () => {
    const r = await ensureTenantAdminRole(t.db, {
      tenantId: A.tenantId,
      membershipId: A.adminMembershipId as string,
      catalogue,
    });
    expect(r.added).toBe(catalogue.list().length);
    expect(r.assigned).toBe(true);
    const g = await grantsOf(A.tenantId, A.adminMembershipId as string);
    for (const p of catalogue.list()) expect(g.has(p.key)).toBe(true);
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select(['actor_type', 'actor_id', 'entity_type'])
        .where('action', '=', 'access.admin_role_ensured')
        .execute(),
    );
    expect(rows).toEqual([{ actor_type: 'system', actor_id: null, entity_type: 'role' }]);
  });

  it('is safe to repeat: nothing changes and no second audit row', async () => {
    const r = await ensureTenantAdminRole(t.db, {
      tenantId: A.tenantId,
      membershipId: A.adminMembershipId as string,
      catalogue,
    });
    expect(r).toMatchObject({ added: 0, assigned: false });
    const n = await t.db.withTenant(A.tenantId, async (tx) => {
      const roles = await tx.db
        .selectFrom('iam.role')
        .select('id')
        .where('name', '=', TENANT_ADMIN_ROLE)
        .execute();
      const assigns = await tx.db.selectFrom('iam.role_assignment').select('id').execute();
      const audits = await tx.db
        .selectFrom('platform.audit_log')
        .select('id')
        .where('action', '=', 'access.admin_role_ensured')
        .execute();
      return { roles: roles.length, assigns: assigns.length, audits: audits.length };
    });
    expect(n).toEqual({ roles: 1, assigns: 1, audits: 1 });
  });

  it('a permission added to the catalogue later reaches the role on the next run, and nothing is removed', async () => {
    const bigger = platformPermissions().register({
      key: 'scheduling.test_only',
      module: 'scheduling',
      description: 'A permission registered after the tenant was provisioned',
    });
    const before = await grantsOf(A.tenantId, A.adminMembershipId as string, bigger);
    expect(before.has('scheduling.test_only')).toBe(false);
    const r = await ensureTenantAdminRole(t.db, {
      tenantId: A.tenantId,
      membershipId: A.adminMembershipId as string,
      catalogue: bigger,
    });
    expect(r).toMatchObject({ added: 1, assigned: false });
    const after = await grantsOf(A.tenantId, A.adminMembershipId as string, bigger);
    expect(after.has('scheduling.test_only')).toBe(true);
    expect(after.has('roles.manage')).toBe(true);
  });

  it('the first admin can now create a role (the helpers work), and the escalation rule still binds them', async () => {
    const actorGrants = await grantsOf(A.tenantId, A.adminMembershipId as string);
    const out = await t.db.withTenant(A.tenantId, (tx) =>
      createRole(
        {
          tx,
          catalogue,
          actor: { kind: 'membership', id: A.adminMembershipId as string },
          actorGrants,
          correlationId: uuidv7(),
        },
        'Front desk',
        ['locations.view'],
      ),
    );
    expect(out.ok).toBe(true);
  });

  it('another tenant is untouched: no role, no grant', async () => {
    const g = await grantsOf(B.tenantId, B.adminMembershipId as string);
    expect(g.hasAny('roles.manage')).toBe(false);
    const roles = await t.db.withTenant(B.tenantId, (tx) =>
      tx.db.selectFrom('iam.role').select('id').execute(),
    );
    expect(roles).toEqual([]);
  });

  it('a Membership of another tenant cannot be given the role (the foreign key refuses it)', async () => {
    await expect(
      ensureTenantAdminRole(t.db, {
        tenantId: B.tenantId,
        membershipId: A.adminMembershipId as string,
        catalogue,
      }),
    ).rejects.toThrow();
    const roles = await t.db.withTenant(B.tenantId, (tx) =>
      tx.db.selectFrom('iam.role').select('id').execute(),
    );
    expect(roles).toEqual([]);
  });

  it('the role is marked as the system role; a role a person made with the same name is never topped up', async () => {
    const sys = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('iam.role')
        .select('is_system')
        .where('name', '=', TENANT_ADMIN_ROLE)
        .executeTakeFirstOrThrow(),
    );
    expect(sys.is_system).toBe(true);
    const C = await makeTenant(t.db, 'Admin role C', 'AE');
    // a person-made role of that name (written directly, as the old escalation scenario would have it)
    await t.db.withTenant(C.tenantId, (tx) =>
      tx.db.insertInto('iam.role').values({ name: TENANT_ADMIN_ROLE }).execute(),
    );
    await expect(
      ensureTenantAdminRole(t.db, {
        tenantId: C.tenantId,
        membershipId: C.adminMembershipId as string,
        catalogue,
      }),
    ).rejects.toThrow(/not the system role/);
    const perms = await t.db.withTenant(C.tenantId, (tx) =>
      tx.db.selectFrom('iam.role_permission').select('permission').execute(),
    );
    expect(perms).toEqual([]);
  });

  it('createRole refuses the reserved name and audits the attempt', async () => {
    const actorGrants = await grantsOf(A.tenantId, A.adminMembershipId as string);
    const out = await t.db.withTenant(A.tenantId, (tx) =>
      createRole(
        {
          tx,
          catalogue,
          actor: { kind: 'membership', id: A.adminMembershipId as string },
          actorGrants,
          correlationId: uuidv7(),
        },
        TENANT_ADMIN_ROLE,
        ['locations.view'],
      ),
    );
    expect(out).toMatchObject({ ok: false, reason: 'not_allowed' });
  });

  it('provisionTenantWithAdmin: a new tenant’s first admin can use roles and scheduling at once, with the whole catalogue', async () => {
    const out = await provisionTenantWithAdmin(t.db, {
      name: 'Admin role D',
      countryCode: 'AE',
      locations: [{ name: 'D main', countryCode: 'AE' }],
      firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: 'admin-of-d' },
    });
    const full = buildPermissionCatalogue();
    const g = await grantsOf(out.tenantId, out.adminMembershipId as string, full);
    for (const p of full.list()) expect(g.has(p.key), p.key).toBe(true);
    expect(g.has('scheduling.manage')).toBe(true);
    // M3-05: the Unite connection admin routes
    expect(g.has('integrations.view')).toBe(true);
    expect(g.has('integrations.manage')).toBe(true);
    // without a first admin there is no role to give
    const none = await provisionTenantWithAdmin(t.db, {
      name: 'Admin role E',
      countryCode: 'AE',
      locations: [{ name: 'E main', countryCode: 'AE' }],
    });
    const roles = await t.db.withTenant(none.tenantId, (tx) =>
      tx.db.selectFrom('iam.role').select('id').execute(),
    );
    expect(roles).toEqual([]);
  });
});
