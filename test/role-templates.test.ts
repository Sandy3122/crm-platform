// M10-10: role templates (PADR-007/040), written from the approved plan (.orchestration/m10-10-role-templates/03-plan.md)
// BEFORE the code exists. The named roles (six for people; M12-25 added "Partner program") are copied into a tenant at provisioning (and once, by backfill, into
// existing tenants). CREATE ONLY: a name already taken is skipped and the existing role is never touched.
//
// The matrix below is written out here on purpose, from the owner-approved table in the plan, not read from
// ROLE_TEMPLATES: the test is an independent statement of what each role may do.
//
// Shapes this file relies on (from the plan; the builder must keep them):
//   ensureRoleTemplates(db, { tenantId, catalogue }) -> { created: string[]; skippedNameTaken: string[] }
//   backfillRoleTemplates(db, { tenantIds, operator, ticket }) -> one result per tenant id, each carrying `tenantId`,
//     `created`, `skippedNameTaken`, and `error` (a string) only when that tenant failed.
// Not covered here: the CLI (test/ops-backfill-role-templates.test.ts) and any UI.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { provisionTenantWithAdmin } from '../src/app/provision.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/grants.ts';
import {
  addPermissionToRole,
  CLIENT_FORBIDDEN_PERMISSIONS,
  ensureTenantAdminRole,
  PermissionCatalogue,
  ROLE_SWITCH_PERMISSIONS,
  removePermissionFromRole,
  TENANT_ADMIN_ROLE,
} from '../src/platform/policy/index.ts';
import {
  backfillRoleTemplates,
  earlierTemplateWave,
  ensureRoleTemplates,
  PARTNER_PROGRAM_ROLE,
  ROLE_TEMPLATES,
  TEMPLATE_TOP_UPS,
} from '../src/platform/policy/role-templates.ts';
import { runnableTenantIds } from '../src/platform/tenancy/index.ts';
import { createTestDb, makeSandbox, makeTenant, type TestDb } from './support/db.ts';
import { disableDirectly, registerClient } from './support/service-client.ts';

const catalogue = buildPermissionCatalogue();
let t: TestDb;
let seq = 0;

const MANAGER = [
  'contacts.manage',
  'contacts.view',
  'companies.manage',
  'companies.view',
  'inquiries.manage',
  'inquiries.view',
  'inquiries.bulk',
  'bookings.manage',
  'bookings.view',
  'scheduling.view',
  'conversations.manage',
  'conversations.view',
  'tasks.manage',
  'tasks.view',
  'deals.manage',
  'deals.view',
  'reports.view',
  'reports.portfolio',
  'revenue.view',
  'retention.manage',
  'retention_hold.view',
  'referral_report.view',
  'referral_report.close',
  'export.run',
];
// The owner-approved matrix (plan, "Permission matrix").
const MATRIX: Record<string, string[]> = {
  'Front desk': [
    'contacts.manage',
    'contacts.view',
    'inquiries.manage',
    'inquiries.view',
    'bookings.manage',
    'bookings.view',
    'scheduling.view',
    'conversations.manage',
    'conversations.view',
    'tasks.manage',
    'tasks.view',
    'companies.view',
    'forms.submit',
  ],
  'Call centre': [
    'contacts.manage',
    'contacts.view',
    'inquiries.manage',
    'inquiries.view',
    'inquiries.bulk',
    'bookings.view',
    'conversations.manage',
    'conversations.view',
    'tasks.manage',
    'tasks.view',
    'deals.view',
    'companies.view',
    'forms.submit',
  ],
  Doctor: [
    'contacts.view',
    'bookings.view',
    'scheduling.view',
    'tasks.manage',
    'tasks.view',
    'clinical_record.view',
    'health_data.view',
    'sensitive_data.view',
    'break_glass.use', // M10-21 (review 3 M4, PADR-033): emergency access, audited on every use
  ],
  Manager: MANAGER,
  'Clinic admin': [
    ...MANAGER,
    'members.manage',
    'roles.assign', // M10-20 (owner 2026-12-21, PADR-096): so it can give the people it invites a role
    'forms.submit', // M10-20: so Front desk and Call centre are within what it may give
    'integrations.view',
    'custom_fields.manage',
    'sensitive_data.view',
    'tracking.manage', // M16-07 (P0): websites, URL values, their meanings, source rules
    'ad_results.view', // M16-12b: the ad platforms, what is sent to them, the log
    'ad_results.manage',
    'inbox.manage', // M15-IX (owner 2027-01-01, PADR-108): teams, automatic sharing, the preview switch, chat tags
    'ai.assistant.manage', // M15-IX group C (PADR-110): the business's AI keys, models and automatic replies
  ],
  Marketing: [
    'contacts.view',
    'companies.view',
    'inquiries.view',
    'deals.view',
    'conversations.view',
    'reports.view',
    'referral_report.view',
    'forms.submit',
    'integrations.manage',
    'integrations.view',
    'workflows.view',
    'workflows.manage',
    'workflows.publish',
    'tracking.manage', // M16-07 (P0)
    'ad_results.view', // M16-12b
    'ad_results.manage',
  ],
  // M12-25: for a partner's service client; it reads, keeps its own webhook endpoints and changes no record
  'Partner program': [
    'changes.view',
    'webhooks.manage',
    'contacts.view',
    'companies.view',
    'inquiries.view',
    'conversations.view',
  ],
};
const NAMES = Object.keys(MATRIX);
// held by no template: the checklist's overbook rule and everything only the locked Tenant admin role holds
const FORBIDDEN = [
  'scheduling.overbook',
  'roles.manage',
  'security.manage',
  'service_clients.manage',
  'sign_in_policy.manage',
  'operator_access.manage',
  'locations.manage',
];
const ROLES_ASSIGN_ONLY = ['Clinic admin'];
// M16-07 (orchestrator's decision 1, on the owner list): Marketing and Clinic admin, nobody else
const TRACKING_ONLY = ['Clinic admin', 'Marketing'];
/** M16-12b (outline m16-12b1, section 7): the two roles that get the ad-result rights, and the third wave that tops them up */
const AD_ONLY = ['Clinic admin', 'Marketing'];
const AD = ['ad_results.view', 'ad_results.manage'];
/** M15-IX (PADR-108): the fourth wave of Clinic admin, and the only template that holds it */
const INBOX = ['inbox.manage'];
const INBOX_ONLY = ['Clinic admin'];
/** M15-IX group C (PADR-110): the fifth wave of Clinic admin, and the only template that holds it */
const AI = ['ai.assistant.manage'];
const AI_ONLY = ['Clinic admin'];
const sorted = (a: readonly string[]) => [...a].sort();

beforeAll(async () => {
  t = await createTestDb();
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

/** role name -> { id, isSystem, permissions } for one tenant (read as that tenant) */
async function rolesOf(tenantId: string) {
  return t.db.withTenant(tenantId, async (tx) => {
    const roles = await tx.db
      .selectFrom('iam.role')
      .select(['id', 'name', 'is_system', 'tenant_id'])
      .execute();
    const perms = await tx.db.selectFrom('iam.role_permission').select(['role_id', 'permission']).execute();
    const out = new Map<string, { id: string; isSystem: boolean; tenantId: string; permissions: string[] }>();
    for (const r of roles)
      out.set(r.name, {
        id: r.id,
        isSystem: r.is_system,
        tenantId: r.tenant_id,
        permissions: sorted(perms.filter((p) => p.role_id === r.id).map((p) => p.permission)),
      });
    return out;
  });
}
const roleCount = async (tenantId: string) => (await rolesOf(tenantId)).size;

/** the id of the tenant's role of that name, as a subquery */
const roleIdOf = (tx: Parameters<Parameters<typeof t.db.withTenant>[1]>[0], name: string) =>
  tx.db.selectFrom('iam.role').select('id').where('name', '=', name);

const templateAudits = (tenantId: string) =>
  t.db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.audit_log')
      .select(['actor_type', 'actor_id', 'entity_type', 'data'])
      .where('action', '=', 'access.role_templates_ensured')
      .execute(),
  );

const ctxOf = (
  tx: Parameters<Parameters<typeof t.db.withTenant>[1]>[0],
  actorId: string,
  held: string[],
) => ({
  tx,
  catalogue,
  actor: { kind: 'membership' as const, id: actorId },
  actorGrants: new Grants(
    held.map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
    actorId,
  ),
  correlationId: uuidv7(),
});

describe('ROLE_TEMPLATES (the matrix itself)', () => {
  it('every permission key in every template exists in the live catalogue (a renamed or removed permission fails here, not silently)', () => {
    const live = new Set(catalogue.list().map((p) => p.key));
    for (const tpl of ROLE_TEMPLATES)
      for (const key of tpl.permissions) expect(live.has(key), `${tpl.name}: ${key}`).toBe(true);
    // and the control: the check does fail for a key that is not there
    expect(live.has('contacts.manage_typo')).toBe(false);
  });

  it('is exactly the six owner-approved roles and the partner role, with exactly their permissions', () => {
    expect(sorted(ROLE_TEMPLATES.map((r) => r.name))).toEqual(sorted(NAMES));
    for (const tpl of ROLE_TEMPLATES)
      expect(sorted(tpl.permissions), tpl.name).toEqual(sorted(MATRIX[tpl.name] ?? []));
  });

  it('no template holds scheduling.overbook or any permission only the Tenant admin role holds', () => {
    const violations = (templates: readonly { name: string; permissions: string[] }[]) =>
      templates.flatMap((r) =>
        r.permissions.filter((p) => FORBIDDEN.includes(p)).map((p) => `${r.name}:${p}`),
      );
    expect(violations(ROLE_TEMPLATES)).toEqual([]);
    // M10-20: roles.assign only on Clinic admin (roles.manage on none, in FORBIDDEN)
    expect(ROLE_TEMPLATES.filter((r) => r.permissions.includes('roles.assign')).map((r) => r.name)).toEqual(
      ROLES_ASSIGN_ONLY,
    );
    // the rule can fail: a template with overbook added is caught
    expect(violations([{ name: 'Mutant', permissions: ['contacts.view', 'scheduling.overbook'] }])).toEqual([
      'Mutant:scheduling.overbook',
    ]);
    // and the same holds for the rows a fresh tenant actually gets (checked in the next describe)
  });

  // Owner decision 2026-12-21 (M10-13a): `X.manage` does not include `X.view` in this system, so a role that may change
  // a record must also be able to list and open it. Found by the onboarding walkthrough (Front desk could book but not
  // list bookings).
  // M12-25: the program of another company holds this role, so its limits are said apart from the matrix
  it('"Partner program" holds nothing a client may never have, no protected field, money, export, Deal or task, and changes nothing but its webhooks', () => {
    const never = new Set<string>([
      ...CLIENT_FORBIDDEN_PERMISSIONS,
      ...ROLE_SWITCH_PERMISSIONS,
      'revenue.view',
      'export.run',
      'reports.view',
      'deals.view',
      'tasks.view',
    ]);
    const tooMuch = (permissions: readonly string[]) =>
      permissions.filter((p) => never.has(p) || (/\.(manage|bulk)$/.test(p) && p !== 'webhooks.manage'));
    const role = ROLE_TEMPLATES.find((r) => r.name === PARTNER_PROGRAM_ROLE)?.permissions ?? [];
    expect(sorted(role)).toEqual([
      'changes.view',
      'companies.view',
      'contacts.view',
      'conversations.view',
      'inquiries.view',
      'webhooks.manage',
    ]);
    expect(tooMuch(role)).toEqual([]);
    // the check itself: each of these added to the role is caught
    for (const more of [...never, 'contacts.manage', 'inquiries.bulk'])
      expect(tooMuch([...role, more]), more).toEqual([more]);
  });

  it('every template that holds X.manage also holds X.view, wherever X.view exists in the catalogue', () => {
    const live = new Set(catalogue.list().map((p) => p.key));
    const missing = (templates: readonly { name: string; permissions: string[] }[]) =>
      templates.flatMap((r) =>
        r.permissions
          .filter((p) => p.endsWith('.manage'))
          .map((p) => p.replace(/\.manage$/, '.view'))
          .filter((v) => live.has(v) && !r.permissions.includes(v))
          .map((v) => `${r.name}:${v}`),
      );
    expect(missing(ROLE_TEMPLATES)).toEqual([]);
    // the rule can fail: a role that may manage bookings but not view them is caught
    expect(missing([{ name: 'Mutant', permissions: ['bookings.manage'] }])).toEqual(['Mutant:bookings.view']);
  });
});

describe('ensureRoleTemplates', () => {
  it('a fresh tenant gets each of the roles with exactly its listed permissions (no more, no less), none of them a system role', async () => {
    const A = await makeTenant(t.db, `Tpl fresh ${++seq}`);
    expect(await roleCount(A.tenantId)).toBe(0); // precondition: makeTenant creates no role
    const r = await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    expect(sorted(r.created)).toEqual(sorted(NAMES));
    expect(r.skippedNameTaken).toEqual([]);
    const roles = await rolesOf(A.tenantId);
    expect(sorted([...roles.keys()])).toEqual(sorted(NAMES));
    for (const name of NAMES) {
      const got = roles.get(name);
      expect(got?.permissions, name).toEqual(sorted(MATRIX[name] ?? []));
      expect(got?.isSystem, name).toBe(false);
      for (const p of got?.permissions ?? []) expect(FORBIDDEN, `${name}: ${p}`).not.toContain(p);
    }
  });

  it('is idempotent: the second call creates nothing, reports every name as taken, and changes no role, permission or audit row', async () => {
    const A = await makeTenant(t.db, `Tpl idem ${++seq}`);
    await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    const before = await rolesOf(A.tenantId);
    const auditsBefore = await templateAudits(A.tenantId);
    const again = await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    expect(again.created).toEqual([]);
    expect(sorted(again.skippedNameTaken)).toEqual(sorted(NAMES));
    expect(await rolesOf(A.tenantId)).toEqual(before); // same ids, same permissions
    expect(await templateAudits(A.tenantId)).toHaveLength(auditsBefore.length);
  });

  it('two calls at the same moment for the same tenant leave exactly one role per template, each name created once, and an audit row per call that created something (repeated)', async () => {
    for (let round = 0; round < 5; round++) {
      const A = await makeTenant(t.db, `Tpl race ${++seq}`);
      const [x, y] = await Promise.all([
        ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue }),
        ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue }),
      ]);
      // between them every name was created exactly once
      expect(sorted([...x.created, ...y.created]), `round ${round}`).toEqual(sorted(NAMES));
      const roles = await rolesOf(A.tenantId);
      expect(roles.size).toBe(NAMES.length);
      for (const name of NAMES)
        expect(roles.get(name)?.permissions, name).toEqual(sorted(MATRIX[name] ?? []));
      expect(await templateAudits(A.tenantId), `round ${round}`).toHaveLength(
        x.created.length > 0 && y.created.length > 0 ? 2 : 1,
      );
    }
  });

  it('a permission an admin removed from a template role is NOT put back by a later run (create-only, never re-grant)', async () => {
    const A = await makeTenant(t.db, `Tpl regrant ${++seq}`);
    await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    const doctorId = (await rolesOf(A.tenantId)).get('Doctor')?.id as string;
    expect((await rolesOf(A.tenantId)).get('Doctor')?.permissions).toContain('clinical_record.view'); // precondition
    // the M10-07 field-visibility route's own helper, by an actor who holds roles.manage and the permission
    const out = await t.db.withTenant(A.tenantId, (tx) =>
      removePermissionFromRole(
        ctxOf(tx, A.adminMembershipId as string, ['roles.manage', 'clinical_record.view']),
        doctorId,
        'clinical_record.view',
      ),
    );
    expect(out).toEqual({ ok: true });
    const after = (await rolesOf(A.tenantId)).get('Doctor');
    expect(after?.permissions).not.toContain('clinical_record.view'); // the narrowing took effect

    const again = await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    expect(again.created).toEqual([]);
    const final = (await rolesOf(A.tenantId)).get('Doctor');
    expect(final?.id).toBe(doctorId);
    expect(final?.permissions).toEqual(after?.permissions);
    expect(final?.permissions).not.toContain('clinical_record.view');
  });

  it('a role that already has a template name (any is_system, any permissions) comes out unchanged: nothing added, nothing removed, no duplicate, reported as skipped', async () => {
    const A = await makeTenant(t.db, `Tpl taken ${++seq}`);
    // a person-made "Doctor" holding something unrelated to the template, and a system-flagged "Manager" holding nothing
    await t.db.withTenant(A.tenantId, async (tx) => {
      const doctor = await tx.db
        .insertInto('iam.role')
        .values({ name: 'Doctor' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('iam.role_permission')
        .values({ role_id: doctor.id, permission: 'contacts.view' })
        .execute();
      await tx.db.insertInto('iam.role').values({ name: 'Manager', is_system: true }).execute();
    });
    const before = await rolesOf(A.tenantId);
    expect(before.get('Doctor')?.permissions).toEqual(['contacts.view']);

    const r = await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    expect(sorted(r.skippedNameTaken)).toEqual(['Doctor', 'Manager']);
    expect(sorted(r.created)).toEqual(sorted(NAMES.filter((n) => n !== 'Doctor' && n !== 'Manager')));

    const after = await rolesOf(A.tenantId);
    expect(after.size).toBe(NAMES.length); // no duplicate of either name
    expect(after.get('Doctor')).toEqual(before.get('Doctor')); // same id, same single permission, is_system unchanged
    expect(after.get('Manager')).toEqual(before.get('Manager'));
    expect(after.get('Manager')?.isSystem).toBe(true);
    expect(after.get('Manager')?.permissions).toEqual([]);
    // the others are the real templates (the run was not a no-op)
    expect(after.get('Front desk')?.permissions).toEqual(sorted(MATRIX['Front desk'] ?? []));
  });

  it('the Tenant admin system role of a tenant is untouched by a run', async () => {
    const A = await makeTenant(t.db, `Tpl admin ${++seq}`);
    await ensureTenantAdminRole(t.db, {
      tenantId: A.tenantId,
      membershipId: A.adminMembershipId as string,
      catalogue,
    });
    const before = (await rolesOf(A.tenantId)).get(TENANT_ADMIN_ROLE);
    await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    const roles = await rolesOf(A.tenantId);
    expect(roles.get(TENANT_ADMIN_ROLE)).toEqual(before);
    expect(roles.size).toBe(NAMES.length + 1);
  });

  it('the escalation rule still binds the template roles: a caller without a permission cannot add it to, or take it from, a template role; one who holds it can', async () => {
    const A = await makeTenant(t.db, `Tpl escalate ${++seq}`);
    await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    const actor = A.adminMembershipId as string;
    const front = (await rolesOf(A.tenantId)).get('Front desk');
    const frontId = front?.id as string;
    expect(front?.permissions).not.toContain('reports.portfolio'); // precondition

    const run = <T>(fn: (c: ReturnType<typeof ctxOf>) => Promise<T>, held: string[]) =>
      t.db.withTenant(A.tenantId, (tx) => fn(ctxOf(tx, actor, held)));
    // holds roles.manage but not the permission
    expect(
      await run((c) => addPermissionToRole(c, frontId, 'reports.portfolio'), ['roles.manage']),
    ).toMatchObject({
      ok: false,
      reason: 'escalation',
    });
    expect(
      await run((c) => removePermissionFromRole(c, frontId, 'contacts.manage'), ['roles.manage']),
    ).toMatchObject({ ok: false, reason: 'escalation' });
    // no roles.manage at all
    expect(
      await run((c) => addPermissionToRole(c, frontId, 'reports.portfolio'), ['reports.portfolio']),
    ).toMatchObject({
      ok: false,
      reason: 'not_allowed',
    });
    expect((await rolesOf(A.tenantId)).get('Front desk')).toEqual(front); // nothing changed by the refusals
    // control: holding both, the same call is allowed (so the refusals above were about the rule)
    expect(
      await run(
        (c) => addPermissionToRole(c, frontId, 'reports.portfolio'),
        ['roles.manage', 'reports.portfolio'],
      ),
    ).toEqual({ ok: true });
    expect((await rolesOf(A.tenantId)).get('Front desk')?.permissions).toContain('reports.portfolio');
  });

  it('isolation: running for tenant A creates and touches nothing in tenant B (B has its own "Doctor"), concurrently and repeated; B still sees its own data', async () => {
    for (let round = 0; round < 5; round++) {
      const A = await makeTenant(t.db, `Tpl iso A ${++seq}`);
      const B = await makeTenant(t.db, `Tpl iso B ${++seq}`, 'IN');
      // B's own "Doctor" means something else
      await t.db.withTenant(B.tenantId, async (tx) => {
        const d = await tx.db
          .insertInto('iam.role')
          .values({ name: 'Doctor' })
          .returning('id')
          .executeTakeFirstOrThrow();
        await tx.db
          .insertInto('iam.role_permission')
          .values({ role_id: d.id, permission: 'locations.view' })
          .execute();
      });
      const bBefore = (await rolesOf(B.tenantId)).get('Doctor');

      // A alone first, then both at once on fresh tenants below; here: both at the same moment
      const [ra, rb] = await Promise.all([
        ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue }),
        ensureRoleTemplates(t.db, { tenantId: B.tenantId, catalogue }),
      ]);
      expect(sorted(ra.created), `round ${round}`).toEqual(sorted(NAMES));
      expect(ra.skippedNameTaken).toEqual([]);
      expect(rb.skippedNameTaken).toEqual(['Doctor']);
      expect(sorted(rb.created)).toEqual(sorted(NAMES.filter((n) => n !== 'Doctor')));

      const a = await rolesOf(A.tenantId);
      const b = await rolesOf(B.tenantId);
      // A: the roles of its own, with the template permissions (Doctor is the template, not B's)
      expect(a.size).toBe(NAMES.length);
      expect(a.get('Doctor')?.permissions).toEqual(sorted(MATRIX.Doctor ?? []));
      for (const r of a.values()) expect(r.tenantId).toBe(A.tenantId);
      // B: its own Doctor exactly as before, plus the templates it did not have (so "sees its own data" is real)
      expect(b.size).toBe(NAMES.length);
      expect(b.get('Doctor')).toEqual(bBefore);
      expect(b.get('Doctor')?.permissions).toEqual(['locations.view']);
      for (const r of b.values()) expect(r.tenantId).toBe(B.tenantId);
      expect(b.get('Marketing')?.permissions).toEqual(sorted(MATRIX.Marketing ?? []));
      // a role id of one tenant is invisible to the other
      const ids = new Set([...a.values()].map((r) => r.id));
      for (const r of b.values()) expect(ids.has(r.id)).toBe(false);
    }
  });
});

describe('provisioning', () => {
  it('provisionTenantWithAdmin gives a brand new tenant the templates (exact permissions) next to its Tenant admin role', async () => {
    const out = await provisionTenantWithAdmin(t.db, {
      name: `Tpl prov ${++seq}`,
      countryCode: 'AE',
      locations: [{ name: 'Prov main', countryCode: 'AE' }],
      firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `tpl-prov-${seq}` },
    });
    const roles = await rolesOf(out.tenantId);
    expect(sorted([...roles.keys()])).toEqual(sorted([...NAMES, TENANT_ADMIN_ROLE]));
    for (const name of NAMES) {
      expect(roles.get(name)?.permissions, name).toEqual(sorted(MATRIX[name] ?? []));
      expect(roles.get(name)?.isSystem, name).toBe(false);
    }
    expect(roles.get(TENANT_ADMIN_ROLE)?.isSystem).toBe(true);
    expect(roles.get(TENANT_ADMIN_ROLE)?.permissions).toHaveLength(catalogue.list().length);
  });
});

describe('audit row', () => {
  it('provisioning writes one access.role_templates_ensured row (system actor, no operator or ticket), holding no permission text', async () => {
    const out = await provisionTenantWithAdmin(t.db, {
      name: `Tpl audit prov ${++seq}`,
      countryCode: 'AE',
      locations: [{ name: 'Audit main', countryCode: 'AE' }],
      firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `tpl-audit-${seq}` },
    });
    const rows = await templateAudits(out.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_type: 'system', actor_id: null, entity_type: 'role' });
    const text = JSON.stringify(rows[0]?.data);
    expect(text).not.toMatch(/operator|ticket/);
    for (const p of catalogue.list()) expect(text, p.key).not.toContain(p.key);
    expect(text).toContain(`"created_count":${NAMES.length}`);
  });

  it('a run that creates nothing writes no row; a run that creates something writes exactly one', async () => {
    const A = await makeTenant(t.db, `Tpl audit ${++seq}`);
    expect(await templateAudits(A.tenantId)).toHaveLength(0);
    await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    expect(await templateAudits(A.tenantId)).toHaveLength(1);
    await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    expect(await templateAudits(A.tenantId)).toHaveLength(1);
  });
});

describe('backfillRoleTemplates', () => {
  // M12-25: a clinic or sandbox from before the partner role, and one that already uses the name for a role of its own
  it('gives "Partner program" to older tenants once; a role a clinic made with that name keeps its rights and is reported as different', async () => {
    const role = 'Partner program';
    const older = await makeTenant(t.db, `Tpl partner older ${++seq}`);
    const sandbox = await makeSandbox(t.db, `Tpl partner sandbox ${++seq}`);
    const own = await makeTenant(t.db, `Tpl partner own ${++seq}`);
    for (const tn of [older, sandbox, own]) {
      await ensureRoleTemplates(t.db, { tenantId: tn.tenantId, catalogue });
      await t.db.withTenant(tn.tenantId, (tx) =>
        tx.db.deleteFrom('iam.role_permission').where('role_id', '=', roleIdOf(tx, role)).execute(),
      );
      if (tn === own) {
        await t.db.withTenant(tn.tenantId, (tx) =>
          tx.db
            .insertInto('iam.role_permission')
            .values({ role_id: roleIdOf(tx, role), permission: 'contacts.manage' })
            .execute(),
        );
      } else
        await t.db.withTenant(tn.tenantId, (tx) =>
          tx.db.deleteFrom('iam.role').where('name', '=', role).execute(),
        );
    }
    // a person holds the clinic's own role (straight in the database), and a client, which is no person
    const client = await registerClient(t.db, own);
    await t.db.withTenant(own.tenantId, (tx) =>
      tx.db
        .insertInto('iam.role_assignment')
        .values(
          [{ membership_id: own.adminMembershipId }, { service_client_id: client.id }].map((who) => ({
            role_id: roleIdOf(tx, role),
            scope_type: 'tenant' as const,
            ...who,
          })),
        )
        .execute(),
    );
    const before = await rolesOf(own.tenantId);
    const run = (dryRun: boolean) =>
      backfillRoleTemplates(t.db, {
        tenantIds: [older.tenantId, sandbox.tenantId, own.tenantId],
        operator: 'ops.handle',
        ticket: 'OPS-1225',
        catalogue,
        dryRun,
      });
    const told = [
      { created: [role], differs: [] },
      { created: [role], differs: [] },
      { created: [], differs: [role], differsHeldBy: { [role]: 1 } },
    ];
    expect(await run(true)).toMatchObject(told);
    expect((await rolesOf(older.tenantId)).has(role)).toBe(false); // the dry run wrote nothing
    expect(await run(false)).toMatchObject(told);
    for (const tn of [older, sandbox])
      expect((await rolesOf(tn.tenantId)).get(role)?.permissions).toEqual(sorted(MATRIX[role] ?? []));
    expect(await rolesOf(own.tenantId)).toEqual(before);
    const nothing = { created: [], toppedUp: [] };
    expect(await run(false)).toMatchObject([
      { ...nothing, differs: [] },
      { ...nothing, differs: [] },
      { ...nothing, differs: [role] },
    ]);
  });

  it('runs over active and suspended tenants from runnableTenantIds: tenants with a taken name keep it, one that fails is reported and does not stop the rest, and a second run is a no-op', async () => {
    const free1 = await makeTenant(t.db, `Tpl bf free1 ${++seq}`);
    const free2 = await makeTenant(t.db, `Tpl bf free2 ${++seq}`, 'IN');
    const suspended = await makeTenant(t.db, `Tpl bf suspended ${++seq}`);
    const offboarding = await makeTenant(t.db, `Tpl bf offboarding ${++seq}`);
    const taken = await makeTenant(t.db, `Tpl bf taken ${++seq}`);
    await t.db.withTenant(taken.tenantId, async (tx) => {
      const d = await tx.db
        .insertInto('iam.role')
        .values({ name: 'Doctor' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('iam.role_permission')
        .values({ role_id: d.id, permission: 'locations.view' })
        .execute();
    });
    const root = await t.raw('postgres');
    await root.query(`update platform.tenant set state = 'suspended' where id = $1`, [suspended.tenantId]);
    await root.query(`update platform.tenant set state = 'offboarding' where id = $1`, [
      offboarding.tenantId,
    ]);

    const runnable = await runnableTenantIds(t.db);
    expect(runnable).toEqual(
      expect.arrayContaining([free1.tenantId, free2.tenantId, suspended.tenantId, taken.tenantId]),
    );
    expect(runnable).not.toContain(offboarding.tenantId); // precondition: the helper leaves a tenant being torn down out

    // a tenant id that does not exist makes its own transaction fail (the role row needs a real tenant); it sits in
    // the middle of the list, so "does not stop the rest" is tested
    const ghost = uuidv7();
    const ids = [free1.tenantId, ghost, ...runnable.filter((id) => id !== free1.tenantId)];
    const operator = 'ops.handle';
    const ticket = 'OPS-1010';
    const results = (await backfillRoleTemplates(t.db, {
      tenantIds: ids,
      operator,
      ticket,
    })) as unknown as Record<string, unknown>[];
    expect(results).toHaveLength(ids.length);
    const of = (id: string) => results.find((r) => r.tenantId === id);

    const bad = of(ghost);
    expect(bad, 'a result for the failing tenant').toBeDefined();
    expect(typeof bad?.error, 'the failure is reported').toBe('string');
    expect((bad?.created as string[] | undefined) ?? []).toEqual([]);
    for (const id of ids.filter((i) => i !== ghost))
      expect(of(id)?.error, `tenant ${id} did not fail`).toBeUndefined();

    // the rest completed, with a correct per-tenant result
    for (const tn of [free1, free2, suspended]) {
      expect(sorted(of(tn.tenantId)?.created as string[]), tn.tenantId).toEqual(sorted(NAMES));
      expect(of(tn.tenantId)?.skippedNameTaken).toEqual([]);
      expect((await rolesOf(tn.tenantId)).size).toBe(NAMES.length);
    }
    expect(of(taken.tenantId)?.skippedNameTaken).toEqual(['Doctor']);
    expect((await rolesOf(taken.tenantId)).get('Doctor')?.permissions).toEqual(['locations.view']); // untouched
    expect((await rolesOf(taken.tenantId)).size).toBe(NAMES.length);
    // the offboarding tenant was not in the list, so nothing was written there
    expect(await roleCount(offboarding.tenantId)).toBe(0);

    // audit: one row per tenant that got something, actor operator, with the operator and ticket codes
    for (const tn of [free1, free2, suspended, taken]) {
      const rows = await templateAudits(tn.tenantId);
      expect(rows, tn.tenantId).toHaveLength(1);
      expect(rows[0]?.actor_type).toBe('operator');
      const text = JSON.stringify(rows[0]?.data);
      expect(text).toContain(operator);
      expect(text).toContain(ticket);
      for (const p of catalogue.list()) expect(text, p.key).not.toContain(p.key);
    }

    // a second run changes nothing and writes no new audit row
    const snapshot = await Promise.all([free1, free2, suspended, taken].map((tn) => rolesOf(tn.tenantId)));
    const second = (await backfillRoleTemplates(t.db, {
      tenantIds: ids.filter((i) => i !== ghost),
      operator,
      ticket,
    })) as unknown as Record<string, unknown>[];
    for (const r of second) {
      expect(r.error).toBeUndefined();
      expect((r.created as string[]) ?? []).toEqual([]);
    }
    expect(await Promise.all([free1, free2, suspended, taken].map((tn) => rolesOf(tn.tenantId)))).toEqual(
      snapshot,
    );
    for (const tn of [free1, free2, suspended, taken])
      expect(await templateAudits(tn.tenantId)).toHaveLength(1);
  });
});

// M16-07 (P0): tracking.manage joins Marketing and Clinic admin. Older businesses get it through the same operator backfill,
// whose additions now come in waves: a role that got an earlier wave (a Clinic admin topped up in M10-20) still gets the
// new one, a role a person changed is only reported, and a right someone switched off by hand stays off.
describe('top-ups in waves (M16-07 P0)', () => {
  const op = { operator: 'ops.handle', ticket: 'OPS-1607' };
  const template = (name: string) => ROLE_TEMPLATES.find((r) => r.name === name)?.permissions ?? [];
  const without = (name: string, ...gone: string[]) =>
    new Set(template(name).filter((p) => !gone.includes(p)));
  const WAVE_1 = ['roles.assign', 'forms.submit'];

  it('only Marketing and Clinic admin hold tracking.manage, and the top-ups add it to those two and to no other role', () => {
    expect(
      ROLE_TEMPLATES.filter((r) => r.permissions.includes('tracking.manage')).map((r) => r.name),
    ).toEqual(TRACKING_ONLY);
    expect(
      TEMPLATE_TOP_UPS.filter((u) => u.permissions.includes('tracking.manage'))
        .map((u) => u.name)
        .sort(),
    ).toEqual(TRACKING_ONLY);
    // the ad-result rights: the same two roles, both rights, as the last wave of each, and in no other role
    expect(
      ROLE_TEMPLATES.filter((r) => r.permissions.includes('ad_results.manage')).map((r) => r.name),
    ).toEqual(AD_ONLY);
    expect(
      ROLE_TEMPLATES.filter((r) => r.permissions.includes('ad_results.view')).map((r) => r.name),
    ).toEqual(AD_ONLY);
    // Marketing's ad wave is its last; Clinic admin's is its third, followed by the inbox wave
    expect(TEMPLATE_TOP_UPS.find((u) => u.name === 'Marketing')?.waves.at(-1)).toEqual(AD);
    expect(TEMPLATE_TOP_UPS.find((u) => u.name === 'Clinic admin')?.waves[2]).toEqual(AD);
    expect(
      TEMPLATE_TOP_UPS.filter((u) => u.permissions.includes('ad_results.manage'))
        .map((u) => u.name)
        .sort(),
    ).toEqual(AD_ONLY);
    // an earlier wave is never changed: Clinic admin's first three stay as they were
    expect(TEMPLATE_TOP_UPS.find((u) => u.name === 'Clinic admin')?.waves.slice(0, 3)).toEqual([
      WAVE_1,
      ['tracking.manage'],
      AD,
    ]);
    // inbox.manage: Clinic admin only (the Tenant admin role gets it from the sync), as its fourth wave, and in no other template
    expect(ROLE_TEMPLATES.filter((r) => r.permissions.includes('inbox.manage')).map((r) => r.name)).toEqual(
      INBOX_ONLY,
    );
    expect(TEMPLATE_TOP_UPS.find((u) => u.name === 'Clinic admin')?.waves[3]).toEqual(INBOX);
    expect(TEMPLATE_TOP_UPS.filter((u) => u.permissions.includes('inbox.manage')).map((u) => u.name)).toEqual(
      INBOX_ONLY,
    );
    // ai.assistant.manage: Clinic admin only (the Tenant admin role gets it from the sync), as the new last wave; the four before it
    // stay as they were
    expect(
      ROLE_TEMPLATES.filter((r) => r.permissions.includes('ai.assistant.manage')).map((r) => r.name),
    ).toEqual(AI_ONLY);
    expect(TEMPLATE_TOP_UPS.find((u) => u.name === 'Clinic admin')?.waves.at(-1)).toEqual(AI);
    expect(TEMPLATE_TOP_UPS.find((u) => u.name === 'Clinic admin')?.waves.slice(0, 4)).toEqual([
      WAVE_1,
      ['tracking.manage'],
      AD,
      INBOX,
    ]);
    expect(
      TEMPLATE_TOP_UPS.filter((u) => u.permissions.includes('ai.assistant.manage')).map((u) => u.name),
    ).toEqual(AI_ONLY);
    expect(TEMPLATE_TOP_UPS.find((u) => u.name === 'Marketing')?.waves[0]).toEqual(['tracking.manage']);
    // every addition is in its template, in exactly one wave, and the flat list is the waves in order
    for (const u of TEMPLATE_TOP_UPS) {
      expect(u.permissions, u.name).toEqual(u.waves.flat());
      expect(new Set(u.permissions).size, u.name).toBe(u.permissions.length);
      for (const p of u.permissions) expect(template(u.name), `${u.name}: ${p}`).toContain(p);
    }
  });

  it('earlierTemplateWave: never topped up matches from the first wave, topped up once, twice or three times from the next, a changed role from none', () => {
    // never topped up: no wave
    expect(
      earlierTemplateWave(
        'Clinic admin',
        without('Clinic admin', ...WAVE_1, 'tracking.manage', ...AD, ...INBOX, ...AI),
      ),
    ).toBe(0);
    expect(earlierTemplateWave('Marketing', without('Marketing', 'tracking.manage', ...AD))).toBe(0);
    // topped up once (M10-20): the later waves are missing
    expect(
      earlierTemplateWave('Clinic admin', without('Clinic admin', 'tracking.manage', ...AD, ...INBOX, ...AI)),
    ).toBe(1);
    // topped up twice (M16-07): the ad-result wave and the inbox wave are missing; for Marketing the ad wave is its second wave
    expect(earlierTemplateWave('Clinic admin', without('Clinic admin', ...AD, ...INBOX, ...AI))).toBe(2);
    expect(earlierTemplateWave('Marketing', without('Marketing', ...AD))).toBe(1);
    // topped up three times (M16-12b): the inbox wave (M15-IX) and the AI wave are missing
    expect(earlierTemplateWave('Clinic admin', without('Clinic admin', ...INBOX, ...AI))).toBe(3);
    // topped up four times (M15-IX): only the AI wave is missing (M15-IX group C)
    expect(earlierTemplateWave('Clinic admin', without('Clinic admin', ...AI))).toBe(4);
    // a field tier the business switched off does not count (it may switch those per role)
    expect(
      earlierTemplateWave(
        'Clinic admin',
        without('Clinic admin', 'tracking.manage', ...AD, ...INBOX, ...AI, 'sensitive_data.view'),
      ),
    ).toBe(1);
    // the latest template (nothing missing) is not "earlier": no wave
    expect(earlierTemplateWave('Clinic admin', new Set(template('Clinic admin')))).toBe(undefined);
    // changed by a person: one right less, one right more, or a later wave without the earlier one
    expect(
      earlierTemplateWave(
        'Clinic admin',
        without('Clinic admin', 'tracking.manage', ...AD, ...INBOX, ...AI, 'export.run'),
      ),
    ).toBe(undefined);
    expect(earlierTemplateWave('Clinic admin', without('Clinic admin', ...INBOX, ...AI, 'export.run'))).toBe(
      undefined,
    );
    expect(
      earlierTemplateWave(
        'Marketing',
        new Set([...without('Marketing', 'tracking.manage', ...AD), 'contacts.manage']),
      ),
    ).toBe(undefined);
    expect(earlierTemplateWave('Clinic admin', without('Clinic admin', ...WAVE_1))).toBe(undefined);
    // the inbox wave held without the ad wave before it is a shape no top-up ever produced
    expect(earlierTemplateWave('Clinic admin', without('Clinic admin', ...AD))).toBe(undefined);
    // nor the AI wave without the inbox wave
    expect(earlierTemplateWave('Clinic admin', without('Clinic admin', ...INBOX))).toBe(undefined);
    // half of the ad-result wave (one of the two taken away on purpose) matches no shape
    expect(earlierTemplateWave('Marketing', without('Marketing', 'ad_results.manage'))).toBe(undefined);
    expect(
      earlierTemplateWave('Clinic admin', without('Clinic admin', 'ad_results.view', ...INBOX, ...AI)),
    ).toBe(undefined);
    // a role with only part of the first wave (one addition taken away on purpose) matches no shape
    expect(
      earlierTemplateWave(
        'Clinic admin',
        without('Clinic admin', 'roles.assign', 'tracking.manage', ...AD, ...INBOX, ...AI),
      ),
    ).toBe(undefined);
    // a template without top-ups, and an unknown name, never match
    expect(earlierTemplateWave('Front desk', new Set(template('Front desk')))).toBe(undefined);
    expect(earlierTemplateWave('Nobody', new Set())).toBe(undefined);
  });

  it('backfill: never topped up and topped up once both gain what they miss; a changed role and a right switched off by hand are only reported; a second run changes nothing', async () => {
    // the catalogue of the M10-20 build, before tracking.manage, the ad-result rights, inbox.manage and ai.assistant.manage existed
    const before = new PermissionCatalogue();
    for (const p of catalogue.list())
      if (p.key !== 'tracking.manage' && !AD.includes(p.key) && !INBOX.includes(p.key) && !AI.includes(p.key))
        before.register(p);
    const prepare = async (label: string, gone: Record<string, string[]>) => {
      const tn = await makeTenant(t.db, `Tpl waves ${label} ${++seq}`);
      await ensureRoleTemplates(t.db, { tenantId: tn.tenantId, catalogue });
      for (const [name, perms] of Object.entries(gone))
        await t.db.withTenant(tn.tenantId, (tx) =>
          tx.db
            .deleteFrom('iam.role_permission')
            .where('role_id', '=', roleIdOf(tx, name))
            .where('permission', 'in', perms)
            .execute(),
        );
      return tn;
    };
    const old = {
      'Clinic admin': [...WAVE_1, 'tracking.manage', ...AD, ...INBOX, ...AI],
      Marketing: ['tracking.manage', ...AD],
    };

    // (a) never topped up: a business from before M10-20
    const never = await prepare('never', old);
    // (b) topped up once: the same, then the M10-20 backfill ran (it wrote its own role_permission.changed rows)
    const once = await prepare('once', old);
    const m1020 = await backfillRoleTemplates(t.db, {
      ...op,
      tenantIds: [once.tenantId],
      catalogue: before,
    });
    expect(m1020[0]?.toppedUp).toEqual([{ name: 'Clinic admin', added: WAVE_1, holders: 0, clients: 0 }]);
    // (c) changed by a person: Marketing narrowed, Clinic admin given one right more
    const changed = await prepare('changed', {
      'Clinic admin': ['tracking.manage', ...AD, ...INBOX, ...AI],
      Marketing: ['tracking.manage', ...AD, 'workflows.publish'],
    });
    await t.db.withTenant(changed.tenantId, (tx) =>
      tx.db
        .insertInto('iam.role_permission')
        .values({ role_id: roleIdOf(tx, 'Clinic admin'), permission: 'workflows.view' })
        .execute(),
    );
    // (d) switched off by hand: a Tenant admin took tracking.manage away from both roles (audited)
    const switched = await prepare('switched', {});
    for (const name of TRACKING_ONLY) {
      const roleId = (await rolesOf(switched.tenantId)).get(name)?.id as string;
      const out = await t.db.withTenant(switched.tenantId, (tx) =>
        removePermissionFromRole(
          ctxOf(tx, switched.adminMembershipId as string, ['roles.manage', 'tracking.manage']),
          roleId,
          'tracking.manage',
        ),
      );
      expect(out).toEqual({ ok: true });
    }

    // (e) topped up twice: the ad-result wave (M16-12b) and the inbox wave (M15-IX) are missing; Marketing lacks its ad wave
    const twice = await prepare('twice', { 'Clinic admin': [...AD, ...INBOX, ...AI], Marketing: AD });
    // (f) topped up three times: the inbox wave (M15-IX, PADR-108) and the AI wave are missing
    const thrice = await prepare('thrice', { 'Clinic admin': [...INBOX, ...AI] });
    // (g) inbox.manage switched off by hand (audited) from an otherwise current Clinic admin: it stays off, and is only reported
    const offByHand = await prepare('off by hand', {});
    const offRoleId = (await rolesOf(offByHand.tenantId)).get('Clinic admin')?.id as string;
    expect(
      await t.db.withTenant(offByHand.tenantId, (tx) =>
        removePermissionFromRole(
          ctxOf(tx, offByHand.adminMembershipId as string, ['roles.manage', 'inbox.manage']),
          offRoleId,
          'inbox.manage',
        ),
      ),
    ).toEqual({ ok: true });
    // (h) topped up four times: only the AI wave is missing (M15-IX group C, PADR-110)
    const four = await prepare('four', { 'Clinic admin': AI });
    const tenants = [never, once, changed, switched, twice, thrice, offByHand, four];
    const ids = tenants.map((tn) => tn.tenantId);
    const shapes = () => Promise.all(tenants.map((tn) => rolesOf(tn.tenantId)));
    const start = await shapes();
    const expected = {
      toppedUp: [
        [
          {
            name: 'Clinic admin',
            added: [...WAVE_1, 'tracking.manage', ...AD, ...INBOX, ...AI],
            holders: 0,
            clients: 0,
          },
          { name: 'Marketing', added: ['tracking.manage', ...AD], holders: 0, clients: 0 },
        ],
        [
          {
            name: 'Clinic admin',
            added: ['tracking.manage', ...AD, ...INBOX, ...AI],
            holders: 0,
            clients: 0,
          },
          { name: 'Marketing', added: ['tracking.manage', ...AD], holders: 0, clients: 0 },
        ],
        [],
        [],
        [
          { name: 'Clinic admin', added: [...AD, ...INBOX, ...AI], holders: 0, clients: 0 },
          { name: 'Marketing', added: AD, holders: 0, clients: 0 },
        ],
        [{ name: 'Clinic admin', added: [...INBOX, ...AI], holders: 0, clients: 0 }],
        [],
        [{ name: 'Clinic admin', added: AI, holders: 0, clients: 0 }],
      ],
      differs: [[], [], TRACKING_ONLY, TRACKING_ONLY, [], [], INBOX_ONLY, []],
    };

    const dry = await backfillRoleTemplates(t.db, { ...op, tenantIds: ids, catalogue, dryRun: true });
    expect(dry.map((r) => r.toppedUp)).toEqual(expected.toppedUp);
    expect(dry.map((r) => r.differs)).toEqual(expected.differs);
    expect(await shapes()).toEqual(start); // the dry run writes nothing

    const run = await backfillRoleTemplates(t.db, { ...op, tenantIds: ids, catalogue });
    for (const r of run) expect(r.error, r.tenantId).toBeUndefined();
    expect(run.map((r) => r.toppedUp)).toEqual(expected.toppedUp);
    expect(run.map((r) => r.differs)).toEqual(expected.differs);
    const after = await shapes();
    // (a) and (b) now hold exactly the templates of today
    for (const i of [0, 1, 4, 5, 7])
      for (const name of TRACKING_ONLY)
        expect(after[i]?.get(name)?.permissions, `${i} ${name}`).toEqual(sorted(template(name)));
    // (c) and (d) are untouched; tracking.manage stays off where it was switched off
    expect(after[2]).toEqual(start[2]);
    expect(after[3]).toEqual(start[3]);
    // (g) stays as it was: inbox.manage is not given back to a role whose right an administrator switched off
    expect(after[6]).toEqual(start[6]);
    expect(after[6]?.get('Clinic admin')?.permissions).not.toContain('inbox.manage');
    for (const name of TRACKING_ONLY)
      expect(after[3]?.get(name)?.permissions).not.toContain('tracking.manage');
    // the operator's audit row names role codes and counts, never a permission
    const rows = (await templateAudits(once.tenantId)).filter((r) => r.actor_type === 'operator');
    expect(rows).toHaveLength(2); // M10-20 run and this one
    const text = JSON.stringify(rows.map((r) => r.data));
    expect(text).not.toContain('tracking.manage');
    expect(text).not.toContain('ad_results');
    expect(text).not.toContain('inbox.manage');
    expect(text).not.toContain('ai.assistant');
    expect(text).toContain('OPS-1607');

    const again = await backfillRoleTemplates(t.db, { ...op, tenantIds: ids, catalogue });
    expect(again.map((r) => r.toppedUp)).toEqual([[], [], [], [], [], [], [], []]);
    expect(again.map((r) => r.differs)).toEqual(expected.differs);
    expect(await shapes()).toEqual(after);
  });

  // audit of P0 (MEDIUM): an API key that holds the role gains the right as well, so the operator must see it counted
  it('counts the active API keys that hold a topped-up role apart from the people, and still tops the role up', async () => {
    const tn = await makeTenant(t.db, `Tpl waves keys ${++seq}`);
    await ensureRoleTemplates(t.db, { tenantId: tn.tenantId, catalogue });
    const live = await registerClient(t.db, tn);
    const gone = await registerClient(t.db, tn);
    await disableDirectly(t.db, tn, gone.id, new Date('2026-12-24T00:00:00Z'));
    await t.db.withTenant(tn.tenantId, async (tx) => {
      const marketing = (await roleIdOf(tx, 'Marketing').executeTakeFirstOrThrow()).id;
      await tx.db
        .deleteFrom('iam.role_permission')
        .where('role_id', '=', marketing)
        .where('permission', 'in', ['tracking.manage', ...AD])
        .execute();
      await tx.db
        .insertInto('iam.role_assignment')
        .values([
          {
            role_id: marketing,
            membership_id: tn.adminMembershipId as string,
            scope_type: 'tenant',
            location_id: null,
          },
          { role_id: marketing, service_client_id: live.id, scope_type: 'tenant', location_id: null },
          { role_id: marketing, service_client_id: gone.id, scope_type: 'tenant', location_id: null },
        ])
        .execute();
    });
    const want = [{ name: 'Marketing', added: ['tracking.manage', ...AD], holders: 1, clients: 1 }];
    const dry = await backfillRoleTemplates(t.db, {
      ...op,
      tenantIds: [tn.tenantId],
      catalogue,
      dryRun: true,
    });
    expect(dry[0]?.toppedUp).toEqual(want);
    const run = await backfillRoleTemplates(t.db, { ...op, tenantIds: [tn.tenantId], catalogue });
    expect(run[0]?.toppedUp).toEqual(want);
    for (const p of ['tracking.manage', ...AD])
      expect((await rolesOf(tn.tenantId)).get('Marketing')?.permissions).toContain(p);
  });
});
