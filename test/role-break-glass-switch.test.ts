// M10-21 (review 3 M4; PADR-033, 007): the Doctor template holds break_glass.use, and a tenant admin switches it per
// role through POST /v1/roles/{id}/field-visibility (roles.manage; the escalation rule and its mirror apply; audited).
// What a holder can do with it, that every use is audited and that taking it away closes open grants at once is
// tested in test/break-glass-api.test.ts and is unchanged here. Real PostgreSQL, real HTTP; synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { ensureTenantAdminRole } from '../src/platform/policy/index.ts';
import {
  backfillRoleTemplates,
  ensureRoleTemplates,
  ROLE_TEMPLATES,
} from '../src/platform/policy/role-templates.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const catalogue = buildPermissionCatalogue();
const clock = new TestClock('2026-12-21T09:00:00Z');
let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  api = await startApi(t.db, clock, { permissions: catalogue });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const doctorRole = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) => {
    const r = await tx.db
      .selectFrom('iam.role')
      .select('id')
      .where('name', '=', 'Doctor')
      .executeTakeFirstOrThrow();
    return r.id;
  });
const permissionsOf = (tenantId: string, roleId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    (
      await tx.db
        .selectFrom('iam.role_permission')
        .select('permission')
        .where('role_id', '=', roleId)
        .execute()
    )
      .map((r) => r.permission)
      .sort(),
  );
const auditRows = (tenantId: string, action: string) =>
  t.db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.audit_log')
      .select(['entity_id', 'data'])
      .where('action', '=', action)
      .execute(),
  );
const switchOn = (cookie: string, roleId: string, granted: boolean) =>
  fetch(`${api.base}/v1/roles/${roleId}/field-visibility`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: JSON.stringify({ permission: 'break_glass.use', granted }),
  });

/** a tenant with the templates and a session for a person holding the given grants (or the Tenant admin role) */
async function clinic(label: string, grants: string[] | 'tenant_admin') {
  const tenant = await makeTenant(t.db, `M10-21 ${label} ${++seq}`);
  await ensureRoleTemplates(t.db, { tenantId: tenant.tenantId, catalogue });
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `admin-${++seq}@example.invalid`,
  });
  if (grants === 'tenant_admin')
    await ensureTenantAdminRole(t.db, { tenantId: tenant.tenantId, membershipId: m.membershipId, catalogue });
  const cookie = await makeSession(
    t.db,
    tenant.tenantId,
    m.membershipId,
    clock.now(),
    grants === 'tenant_admin' ? [] : grants,
  );
  return { tenantId: tenant.tenantId, cookie, doctor: await doctorRole(tenant.tenantId) };
}

describe('the Doctor template has emergency access (M10-21)', () => {
  it("a new tenant's Doctor role holds break_glass.use; no other template does", async () => {
    expect(
      ROLE_TEMPLATES.filter((r) => r.permissions.includes('break_glass.use')).map((r) => r.name),
    ).toEqual(['Doctor']);
    const c = await clinic('template', 'tenant_admin');
    expect(await permissionsOf(c.tenantId, c.doctor)).toContain('break_glass.use');
  });

  it('a Tenant admin takes emergency access away from the Doctor role and gives it back; each change is audited (ids and codes)', async () => {
    const c = await clinic('switch', 'tenant_admin');
    const off = await switchOn(c.cookie, c.doctor, false);
    expect(off.status).toBe(200);
    expect((await off.json()).permissions.map((p: { key: string }) => p.key)).not.toContain(
      'break_glass.use',
    );
    expect(await permissionsOf(c.tenantId, c.doctor)).not.toContain('break_glass.use');

    const on = await switchOn(c.cookie, c.doctor, true);
    expect(on.status).toBe(200);
    expect(await permissionsOf(c.tenantId, c.doctor)).toContain('break_glass.use');

    const rows = await auditRows(c.tenantId, 'role_permission.changed');
    expect(rows.map((r) => [r.entity_id, r.data])).toEqual([
      [c.doctor, { permission: 'break_glass.use', granted: false }],
      [c.doctor, { permission: 'break_glass.use', granted: true }],
    ]);
  });

  it('an admin with roles.manage who does not hold break_glass.use cannot give it or take it away: 403, nothing changes, the denial is audited', async () => {
    const c = await clinic('refused', ['roles.manage', 'members.manage', 'sensitive_data.view']);
    const before = await permissionsOf(c.tenantId, c.doctor);
    expect((await switchOn(c.cookie, c.doctor, false)).status).toBe(403);
    expect(await permissionsOf(c.tenantId, c.doctor)).toEqual(before);
    expect(await auditRows(c.tenantId, 'access.escalation_denied')).toHaveLength(1);
    expect(await auditRows(c.tenantId, 'role_permission.changed')).toHaveLength(0);
  });

  it("an existing tenant's Doctor role (made before M10-21) gains break_glass.use only through the operator backfill", async () => {
    const c = await clinic('old', 'tenant_admin');
    await t.db.withTenant(c.tenantId, (tx) =>
      tx.db
        .deleteFrom('iam.role_permission')
        .where('role_id', '=', c.doctor)
        .where('permission', '=', 'break_glass.use')
        .execute(),
    );
    await ensureRoleTemplates(t.db, { tenantId: c.tenantId, catalogue }); // provisioning never tops up
    expect(await permissionsOf(c.tenantId, c.doctor)).not.toContain('break_glass.use');
    const [r] = await backfillRoleTemplates(t.db, {
      tenantIds: [c.tenantId],
      operator: 'ops.handle',
      ticket: 'OPS-1021',
      catalogue,
    });
    expect(r?.toppedUp).toEqual([{ name: 'Doctor', added: ['break_glass.use'], holders: 0, clients: 0 }]);
    expect(await permissionsOf(c.tenantId, c.doctor)).toContain('break_glass.use');
    // the role's own history shows the top-up, as the role switch does (ids and codes only)
    expect(
      (await auditRows(c.tenantId, 'role_permission.changed')).map((x) => [x.entity_id, x.data]),
    ).toEqual([[c.doctor, { permission: 'break_glass.use', granted: true }]]);
  });
  it('the backfill never gives back emergency access a Tenant admin switched off, and leaves the role history alone', async () => {
    const c = await clinic('switched-off', 'tenant_admin');
    expect((await switchOn(c.cookie, c.doctor, false)).status).toBe(200);
    const [r] = await backfillRoleTemplates(t.db, {
      tenantIds: [c.tenantId],
      operator: 'ops.handle',
      ticket: 'OPS-1021',
      catalogue,
    });
    expect(r?.toppedUp).toEqual([]);
    expect(r?.differs).toEqual(['Doctor']);
    expect(await permissionsOf(c.tenantId, c.doctor)).not.toContain('break_glass.use');
  });

  it('a hand-made "Doctor" role with more than the earlier template is not topped up', async () => {
    const c = await clinic('hand-made', 'tenant_admin');
    await t.db.withTenant(c.tenantId, async (tx) => {
      await tx.db
        .deleteFrom('iam.role_permission')
        .where('role_id', '=', c.doctor)
        .where('permission', '=', 'break_glass.use')
        .execute();
      await tx.db
        .insertInto('iam.role_permission')
        .values({ role_id: c.doctor, permission: 'deals.view' })
        .execute();
    });
    const [r] = await backfillRoleTemplates(t.db, {
      tenantIds: [c.tenantId],
      operator: 'ops.handle',
      ticket: 'OPS-1021',
      catalogue,
    });
    expect(r?.toppedUp).toEqual([]);
    expect(r?.differs).toEqual(['Doctor']);
    expect(await permissionsOf(c.tenantId, c.doctor)).not.toContain('break_glass.use');
  });
});
