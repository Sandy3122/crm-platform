// M10-20 (review 3 M3 and L1; owner decisions 2026-12-21, PADR-096): the Clinic admin template carries roles.assign
// and forms.submit, so a clinic admin can give the people it invites Manager, Front desk, Call centre or Clinic admin,
// and never Doctor, Marketing or Tenant admin (the escalation rule: nobody gives more than they hold). roles.assign is
// not roles.manage: it cannot change a role's field visibility. Existing tenants gain the two
// permissions only through the operator backfill (dry run first, audited), never by themselves. Invites are limited
// per hour per admin and per tenant. Real PostgreSQL, real HTTP; synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { MAX_PINNED_BUCKETS, RateLimiter } from '../src/platform/http/rate-limit.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { createInviteService } from '../src/platform/identity/invite.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { ensureTenantAdminRole, loadGrants } from '../src/platform/policy/index.ts';
import {
  backfillRoleTemplates,
  ensureRoleTemplates,
  ROLE_TEMPLATES,
} from '../src/platform/policy/role-templates.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const catalogue = buildPermissionCatalogue();
/** M16-12b: the third wave of Clinic admin's and Marketing's top-ups */
const AD = ['ad_results.view', 'ad_results.manage'];
/** M15-IX (PADR-108) and M15-IX group C (PADR-110): the fourth and fifth waves of Clinic admin (no other template holds them) */
const LATER = ['inbox.manage', 'ai.assistant.manage'];
const clock = new TestClock('2026-12-21T08:00:00Z');
let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  const mail = new OutboxMailer();
  api = await startApi(t.db, clock, {
    permissions: catalogue,
    // small limits so the test reaches them; production defaults are 30 per admin and 100 per tenant per hour
    rateLimit: { invitesPerInviterPerHour: 2, invitesPerTenantPerHour: 3 },
    invites: createInviteService({
      db: t.db,
      clock,
      mailer: mail,
      keys,
      appOrigin: 'https://app.example.invalid',
    }),
  });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(url(path), {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const invite = (cookie: string) =>
  send('POST', cookie, '/v1/memberships/invites', { email: `invitee-${++seq}@example.invalid` });

/** role name -> id for the tenant's roles */
const roleIds = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) => {
    const rows = await tx.db.selectFrom('iam.role').select(['id', 'name']).execute();
    return new Map(rows.map((r) => [r.name, r.id]));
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
const assignmentsOf = (tenantId: string, membershipId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    (
      await sql<{
        role_id: string;
      }>`select role_id from iam.role_assignment where membership_id = ${membershipId}`.execute(tx.db)
    ).rows.map((r) => r.role_id),
  );

const escalationDenials = (tenantId: string) =>
  t.db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.audit_log')
      .select('id')
      .where('action', '=', 'access.escalation_denied')
      .execute(),
  );

/** a tenant with the six templates and a person holding only the "Clinic admin" template role, tenant-wide */
async function clinicWithAdmin(label: string) {
  const tenant = await makeTenant(t.db, `M10-20 ${label} ${++seq}`);
  await ensureRoleTemplates(t.db, { tenantId: tenant.tenantId, catalogue });
  const roles = await roleIds(tenant.tenantId);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `clinic-admin-${++seq}@example.invalid`,
  });
  await t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .insertInto('iam.role_assignment')
      .values({
        role_id: roles.get('Clinic admin') as string,
        membership_id: m.membershipId,
        scope_type: 'tenant',
        location_id: null,
      })
      .execute(),
  );
  // no extra grants: the session holds exactly what the Clinic admin template gives
  const cookie = await makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), []);
  return { tenantId: tenant.tenantId, roles, adminId: m.membershipId, cookie };
}

async function etagOf(cookie: string, memberId: string): Promise<string> {
  const res = await fetch(url('/v1/members?limit=100'), withSession(cookie));
  expect(res.status).toBe(200);
  const found = (await res.json()).data.find((m: { id: string }) => m.id === memberId);
  expect(found, 'the invitee is listed').toBeDefined();
  return found.etag.startsWith('"') ? found.etag : `"${found.etag}"`;
}
const giveRoles = async (cookie: string, memberId: string, roleIdsToGive: string[]) =>
  send(
    'PATCH',
    cookie,
    `/v1/members/${memberId}`,
    { role_assignments: roleIdsToGive.map((role_id) => ({ role_id, scope_type: 'tenant' })) },
    { 'if-match': await etagOf(cookie, memberId) },
  );

describe('Clinic admin template gives roles to the people it invites (M10-20)', () => {
  it('a Clinic admin invites a person and gives them Front desk, Call centre, Manager or Clinic admin; the roles are stored', async () => {
    const c = await clinicWithAdmin('gives');
    const res = await invite(c.cookie);
    expect(res.status).toBe(202);
    const invitee = (await res.json()).membership_id as string;
    expect(await assignmentsOf(c.tenantId, invitee)).toEqual([]); // an invite grants no role

    for (const name of ['Front desk', 'Call centre', 'Manager', 'Clinic admin']) {
      const r = await giveRoles(c.cookie, invitee, [c.roles.get(name) as string]);
      expect(r.status, name).toBe(200);
      expect(await assignmentsOf(c.tenantId, invitee), name).toEqual([c.roles.get(name)]);
    }
  });

  it('the escalation rule still binds it: Doctor, Marketing and Partner program are refused 403, nothing changes, and it cannot change its own roles', async () => {
    const c = await clinicWithAdmin('refused');
    const invitee = (await (await invite(c.cookie)).json()).membership_id as string;
    const frontDesk = c.roles.get('Front desk') as string;
    expect((await giveRoles(c.cookie, invitee, [frontDesk])).status).toBe(200);

    for (const name of ['Doctor', 'Marketing', 'Partner program']) {
      const r = await giveRoles(c.cookie, invitee, [c.roles.get(name) as string]);
      expect(r.status, name).toBe(403);
      expect((await r.json()).code).toBe('forbidden');
      expect(await assignmentsOf(c.tenantId, invitee), name).toEqual([frontDesk]); // unchanged
    }
    // nor the locked Tenant admin role: refused by the escalation rule, audited, nothing changes
    const owner = await addStaffMember(t.db, keys, {
      tenantId: c.tenantId,
      email: `owner-${++seq}@example.invalid`,
    });
    const { roleId: tenantAdmin } = await ensureTenantAdminRole(t.db, {
      tenantId: c.tenantId,
      membershipId: owner.membershipId,
      catalogue,
    });
    const denialsBefore = (await escalationDenials(c.tenantId)).length;
    const ta = await giveRoles(c.cookie, invitee, [tenantAdmin]);
    expect(ta.status).toBe(403);
    expect(await assignmentsOf(c.tenantId, invitee)).toEqual([frontDesk]);
    expect((await escalationDenials(c.tenantId)).length).toBe(denialsBefore + 1);
    // and it cannot change its own roles (the route's self-change rule)
    const self = await send(
      'PATCH',
      c.cookie,
      `/v1/members/${c.adminId}`,
      { role_assignments: [{ role_id: c.roles.get('Manager'), scope_type: 'tenant' }] },
      { 'if-match': await etagOf(c.cookie, c.adminId) },
    );
    expect(self.status).toBe(403);
    expect(await assignmentsOf(c.tenantId, c.adminId)).toEqual([c.roles.get('Clinic admin')]);
  });
});

describe('roles.assign is not roles.manage (PADR-096)', () => {
  it('a Tenant admin (the whole catalogue, roles.assign included) can give the Clinic admin role and take it away again', async () => {
    const c = await clinicWithAdmin('owner-gives');
    const owner = await addStaffMember(t.db, keys, {
      tenantId: c.tenantId,
      email: `owner-${++seq}@example.invalid`,
    });
    await ensureTenantAdminRole(t.db, { tenantId: c.tenantId, membershipId: owner.membershipId, catalogue });
    const ownerCookie = await makeSession(t.db, c.tenantId, owner.membershipId, clock.now(), []);
    const invitee = (await (await invite(ownerCookie)).json()).membership_id as string;
    const clinicAdmin = c.roles.get('Clinic admin') as string;
    expect((await giveRoles(ownerCookie, invitee, [clinicAdmin])).status).toBe(200);
    expect(await assignmentsOf(c.tenantId, invitee)).toEqual([clinicAdmin]);
    expect((await giveRoles(ownerCookie, invitee, [])).status).toBe(200);
    expect(await assignmentsOf(c.tenantId, invitee)).toEqual([]);
  });

  // M12-25: a role made for programs. The Tenant admin holds all its rights, so only the mark on the template refuses it.
  it('a Tenant admin cannot give a person the role "Partner program": 403, audited, nothing changes; one held from before can be taken away', async () => {
    const c = await clinicWithAdmin('programs');
    const owner = await addStaffMember(t.db, keys, {
      tenantId: c.tenantId,
      email: `owner-${++seq}@example.invalid`,
    });
    await ensureTenantAdminRole(t.db, { tenantId: c.tenantId, membershipId: owner.membershipId, catalogue });
    const ownerCookie = await makeSession(t.db, c.tenantId, owner.membershipId, clock.now(), []);
    const invitee = (await (await invite(ownerCookie)).json()).membership_id as string;
    const [frontDesk, partner] = [
      c.roles.get('Front desk') as string,
      c.roles.get('Partner program') as string,
    ];
    expect((await giveRoles(ownerCookie, invitee, [frontDesk])).status).toBe(200);

    const before = (await escalationDenials(c.tenantId)).length;
    const res = await giveRoles(ownerCookie, invitee, [frontDesk, partner]);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('forbidden');
    expect(await assignmentsOf(c.tenantId, invitee)).toEqual([frontDesk]);
    expect((await escalationDenials(c.tenantId)).length).toBe(before + 1);

    await t.db.withTenant(c.tenantId, (tx) =>
      tx.db
        .insertInto('iam.role_assignment')
        .values({ role_id: partner, membership_id: invitee, scope_type: 'tenant', location_id: null })
        .execute(),
    );
    expect((await giveRoles(ownerCookie, invitee, [frontDesk])).status).toBe(200);
    expect(await assignmentsOf(c.tenantId, invitee)).toEqual([frontDesk]);
  });

  it("a Clinic admin reads the role list, but changing a role's field visibility is refused 403 and changes nothing", async () => {
    const c = await clinicWithAdmin('split');
    const list = await fetch(url('/v1/roles'), withSession(c.cookie));
    expect(list.status).toBe(200);
    const frontDesk = c.roles.get('Front desk') as string;
    const before = await permissionsOf(c.tenantId, frontDesk);
    // sensitive_data.view is a tier the Clinic admin holds itself, so only the missing roles.manage can refuse this
    const res = await send('POST', c.cookie, `/v1/roles/${frontDesk}/field-visibility`, {
      permission: 'sensitive_data.view',
      granted: true,
    });
    expect(res.status).toBe(403);
    expect(await permissionsOf(c.tenantId, frontDesk)).toEqual(before);
  });
});

describe('existing tenants: the operator backfill tops up "Clinic admin" (M10-20)', () => {
  /** a tenant shaped like one provisioned before M10-20: its Clinic admin lacks roles.assign, forms.submit, (M16-07) tracking.manage and (M16-12b) the ad-result rights */
  async function oldShapeTenant(label: string) {
    const tenant = await makeTenant(t.db, `M10-20 old ${label} ${++seq}`);
    await ensureRoleTemplates(t.db, { tenantId: tenant.tenantId, catalogue });
    const roles = await roleIds(tenant.tenantId);
    const clinicAdmin = roles.get('Clinic admin') as string;
    await t.db.withTenant(tenant.tenantId, (tx) =>
      tx.db
        .deleteFrom('iam.role_permission')
        .where('role_id', '=', clinicAdmin)
        // the two M10-20 additions, the M16-07 one, the M16-12b two, the M15-IX ones, plus a field-visibility tier the clinic itself
        // switched off (M10-07 route)
        .where('permission', 'in', [
          'roles.assign',
          'forms.submit',
          'tracking.manage',
          ...AD,
          ...LATER,
          'sensitive_data.view',
        ])
        .execute(),
    );
    return { tenantId: tenant.tenantId, roles, clinicAdmin };
  }
  const audits = (tenantId: string) =>
    t.db.withTenant(tenantId, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select(['actor_type', 'data'])
        .where('action', '=', 'access.role_templates_ensured')
        .where('actor_type', '=', 'operator')
        .execute(),
    );

  it('dry run changes nothing; the real run adds exactly roles.assign, forms.submit, tracking.manage and the two ad-result rights (never what the clinic took away), audited; a second run is a no-op; other roles and other tenants are untouched', async () => {
    const A = await oldShapeTenant('a');
    const B = await oldShapeTenant('b'); // not listed: must stay as it is
    const before = await permissionsOf(A.tenantId, A.clinicAdmin);
    const others = async (x: typeof A) =>
      Promise.all(
        [...x.roles.entries()]
          .filter(([name]) => name !== 'Clinic admin')
          .map(async ([name, id]) => [name, await permissionsOf(x.tenantId, id)]),
      );
    const othersBefore = await others(A);
    const bBefore = await permissionsOf(B.tenantId, B.clinicAdmin);

    const dry = await backfillRoleTemplates(t.db, {
      tenantIds: [A.tenantId],
      operator: 'ops.handle',
      ticket: 'OPS-1020',
      catalogue,
      dryRun: true,
    });
    expect(dry[0]?.toppedUp).toEqual([
      {
        name: 'Clinic admin',
        added: ['roles.assign', 'forms.submit', 'tracking.manage', ...AD, ...LATER],
        holders: 0,
        clients: 0,
      },
    ]);
    expect(await permissionsOf(A.tenantId, A.clinicAdmin)).toEqual(before);
    expect(await audits(A.tenantId)).toHaveLength(0);

    const run = await backfillRoleTemplates(t.db, {
      tenantIds: [A.tenantId],
      operator: 'ops.handle',
      ticket: 'OPS-1020',
      catalogue,
    });
    expect(run[0]?.error).toBeUndefined();
    expect(run[0]?.created).toEqual([]);
    expect(run[0]?.toppedUp).toEqual([
      {
        name: 'Clinic admin',
        added: ['roles.assign', 'forms.submit', 'tracking.manage', ...AD, ...LATER],
        holders: 0,
        clients: 0,
      },
    ]);
    const after = await permissionsOf(A.tenantId, A.clinicAdmin);
    expect(after).toEqual(
      [...before, 'forms.submit', 'roles.assign', 'tracking.manage', ...AD, ...LATER].sort(),
    );
    expect(after).not.toContain('sensitive_data.view'); // what the clinic took away stays away
    expect(await others(A)).toEqual(othersBefore);
    expect(await permissionsOf(B.tenantId, B.clinicAdmin)).toEqual(bBefore);

    const rows = await audits(A.tenantId);
    expect(rows).toHaveLength(1);
    const text = JSON.stringify(rows[0]?.data);
    expect(text).toContain('clinic_admin');
    expect(text).toContain('OPS-1020');
    for (const p of catalogue.list()) expect(text, p.key).not.toContain(p.key); // codes and counts only

    const again = await backfillRoleTemplates(t.db, {
      tenantIds: [A.tenantId],
      operator: 'ops.handle',
      ticket: 'OPS-1020',
      catalogue,
    });
    expect(again[0]?.toppedUp).toEqual([]);
    expect(await audits(A.tenantId)).toHaveLength(1);
  });

  it('only a role with the template\'s earlier shape is topped up: a hand-made "Clinic admin", a narrowed one, one that lost an addition on purpose and a system role of that name are left as they are', async () => {
    const op = { operator: 'ops.handle', ticket: 'OPS-1021', catalogue };
    // (a) a role a person made with that name before the templates existed: narrow, not the template's shape
    const handMade = await makeTenant(t.db, `M10-20 hand ${++seq}`);
    await t.db.withTenant(handMade.tenantId, async (tx) => {
      const r = await tx.db
        .insertInto('iam.role')
        .values({ name: 'Clinic admin' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('iam.role_permission')
        .values(['contacts.view', 'members.manage'].map((permission) => ({ role_id: r.id, permission })))
        .execute();
    });
    // (b) the template role narrowed by the clinic (export.run taken away) and (c) one that lost roles.assign on purpose
    const narrowed = await oldShapeTenant('narrowed');
    await t.db.withTenant(narrowed.tenantId, (tx) =>
      tx.db
        .deleteFrom('iam.role_permission')
        .where('role_id', '=', narrowed.clinicAdmin)
        .where('permission', '=', 'export.run')
        .execute(),
    );
    const lostOne = await oldShapeTenant('lost-one');
    await t.db.withTenant(lostOne.tenantId, (tx) =>
      tx.db
        .insertInto('iam.role_permission')
        .values({ role_id: lostOne.clinicAdmin, permission: 'forms.submit' })
        .execute(),
    );
    // (d) the locked system role renamed "Clinic admin" (admin-role.ts allows a rename), missing forms.submit
    const sys = await makeTenant(t.db, `M10-20 sys ${++seq}`);
    const sysOwner = await addStaffMember(t.db, keys, {
      tenantId: sys.tenantId,
      email: `sys-${++seq}@example.invalid`,
    });
    const { roleId: sysRole } = await ensureTenantAdminRole(t.db, {
      tenantId: sys.tenantId,
      membershipId: sysOwner.membershipId,
      catalogue,
    });
    await t.db.withTenant(sys.tenantId, async (tx) => {
      await tx.db.updateTable('iam.role').set({ name: 'Clinic admin' }).where('id', '=', sysRole).execute();
      await tx.db
        .deleteFrom('iam.role_permission')
        .where('role_id', '=', sysRole)
        .where('permission', '=', 'forms.submit')
        .execute();
    });

    const roleByName = async (tenantId: string) => (await roleIds(tenantId)).get('Clinic admin') as string;
    const tenants = [handMade.tenantId, narrowed.tenantId, lostOne.tenantId, sys.tenantId];
    const before = await Promise.all(tenants.map(async (id) => permissionsOf(id, await roleByName(id))));

    const dry = await backfillRoleTemplates(t.db, { ...op, tenantIds: tenants, dryRun: true });
    const run = await backfillRoleTemplates(t.db, { ...op, tenantIds: tenants });
    for (const results of [dry, run])
      for (const r of results) {
        expect(r.error, r.tenantId).toBeUndefined();
        expect(r.toppedUp, r.tenantId).toEqual([]);
      }
    // reported as differing, so the operator sees them; the system role is not a template role and not reported
    expect(run.map((r) => r.differs)).toEqual([['Clinic admin'], ['Clinic admin'], ['Clinic admin'], []]);
    const after = await Promise.all(tenants.map(async (id) => permissionsOf(id, await roleByName(id))));
    expect(after).toEqual(before);
  });

  it('provisioning never tops up: ensureRoleTemplates leaves an existing old-shape Clinic admin as it is', async () => {
    const A = await oldShapeTenant('prov');
    const before = await permissionsOf(A.tenantId, A.clinicAdmin);
    await ensureRoleTemplates(t.db, { tenantId: A.tenantId, catalogue });
    expect(await permissionsOf(A.tenantId, A.clinicAdmin)).toEqual(before);
    expect(before).not.toContain('roles.assign');
    // and a fresh tenant gets the new shape straight away
    const fresh = await makeTenant(t.db, `M10-20 fresh ${++seq}`);
    await ensureRoleTemplates(t.db, { tenantId: fresh.tenantId, catalogue });
    const freshAdmin = (await roleIds(fresh.tenantId)).get('Clinic admin') as string;
    const tpl = ROLE_TEMPLATES.find((r) => r.name === 'Clinic admin');
    expect(await permissionsOf(fresh.tenantId, freshAdmin)).toEqual([...(tpl?.permissions ?? [])].sort());
  });
});

// M16-07 (P0): the right to manage tracking (websites, URL values, their meanings, source rules) belongs to Marketing and
// Clinic admin. Proven where it counts, in the grants a person's session is built from, for a new business and for an
// older one after the operator backfill.
describe('tracking.manage reaches Marketing and Clinic admin, and nobody else (M16-07)', () => {
  /** a person per template role, each holding only that role tenant-wide; role name -> whether their grants allow tracking */
  async function whoMayTrack(tenantId: string, roles: Map<string, string>, permission = 'tracking.manage') {
    const out: Record<string, boolean> = {};
    for (const tpl of ROLE_TEMPLATES) {
      const m = await addStaffMember(t.db, keys, {
        tenantId,
        email: `tracker-${++seq}@example.invalid`,
      });
      out[tpl.name] = await t.db.withTenant(tenantId, async (tx) => {
        await tx.db
          .insertInto('iam.role_assignment')
          .values({
            role_id: roles.get(tpl.name) as string,
            membership_id: m.membershipId,
            scope_type: 'tenant',
            location_id: null,
          })
          .execute();
        const grants = await loadGrants(
          tx,
          catalogue,
          { kind: 'membership', id: m.membershipId },
          clock.now(),
        );
        return grants.has(permission);
      });
    }
    return out;
  }
  const only = (yes: string[]) =>
    Object.fromEntries(ROLE_TEMPLATES.map((r) => [r.name, yes.includes(r.name)]));

  it('a new business: a Marketing or Clinic admin person may manage tracking; every other role may not', async () => {
    const tenant = await makeTenant(t.db, `M16-07 fresh ${++seq}`);
    await ensureRoleTemplates(t.db, { tenantId: tenant.tenantId, catalogue });
    expect(await whoMayTrack(tenant.tenantId, await roleIds(tenant.tenantId))).toEqual(
      only(['Clinic admin', 'Marketing']),
    );
  });

  it('an older business gains it only through the operator backfill, and then for the same two roles only', async () => {
    const tenant = await makeTenant(t.db, `M16-07 older ${++seq}`);
    await ensureRoleTemplates(t.db, { tenantId: tenant.tenantId, catalogue });
    const roles = await roleIds(tenant.tenantId);
    await t.db.withTenant(tenant.tenantId, (tx) =>
      tx.db
        .deleteFrom('iam.role_permission')
        .where('role_id', 'in', [roles.get('Clinic admin') as string, roles.get('Marketing') as string])
        .where('permission', 'in', ['tracking.manage', ...AD, ...LATER])
        .execute(),
    );
    // from before M15-IX too: its Clinic admin has no inbox.manage (the later wave)
    await t.db.withTenant(tenant.tenantId, (tx) =>
      tx.db
        .deleteFrom('iam.role_permission')
        .where('role_id', '=', roles.get('Clinic admin') as string)
        .where('permission', '=', 'inbox.manage')
        .execute(),
    );
    expect(await whoMayTrack(tenant.tenantId, roles)).toEqual(only([]));
    const run = await backfillRoleTemplates(t.db, {
      tenantIds: [tenant.tenantId],
      operator: 'ops.handle',
      ticket: 'OPS-1607',
      catalogue,
    });
    expect(run[0]?.toppedUp.map((u) => [u.name, u.added])).toEqual([
      ['Clinic admin', ['tracking.manage', ...AD, ...LATER]],
      ['Marketing', ['tracking.manage', ...AD]],
    ]);
    expect(await whoMayTrack(tenant.tenantId, roles)).toEqual(only(['Clinic admin', 'Marketing']));
  });
});

// M16-12b (outline m16-12b1, section 7): ad_results.view and ad_results.manage belong to Marketing and Clinic admin (and the Tenant admin
// by itself), and count for the whole business only. Proven in the grants a person's session is built from.
describe('ad_results.view and ad_results.manage reach Marketing, Clinic admin and the Tenant admin, and nobody else (M16-12b)', () => {
  /** a person per template role, each holding only that role tenant-wide; role name -> whether their grants hold the permission */
  async function whoHolds(tenantId: string, roles: Map<string, string>, permission: string) {
    const out: Record<string, boolean> = {};
    for (const tpl of ROLE_TEMPLATES) {
      const m = await addStaffMember(t.db, keys, { tenantId, email: `holder-${++seq}@example.invalid` });
      out[tpl.name] = await t.db.withTenant(tenantId, async (tx) => {
        await tx.db
          .insertInto('iam.role_assignment')
          .values({
            role_id: roles.get(tpl.name) as string,
            membership_id: m.membershipId,
            scope_type: 'tenant',
            location_id: null,
          })
          .execute();
        return (await loadGrants(tx, catalogue, { kind: 'membership', id: m.membershipId }, clock.now())).has(
          permission,
        );
      });
    }
    return out;
  }
  const only = (yes: string[]) =>
    Object.fromEntries(ROLE_TEMPLATES.map((r) => [r.name, yes.includes(r.name)]));
  const holds = async (tenantId: string, membershipId: string, permission: string, locationId?: string) =>
    t.db.withTenant(tenantId, async (tx) =>
      (await loadGrants(tx, catalogue, { kind: 'membership', id: membershipId }, clock.now())).has(
        permission,
        locationId,
      ),
    );

  it('a new business: only a Marketing or Clinic admin person holds each of the two, and so does its Tenant admin; every other template role holds neither', async () => {
    const tenant = await makeTenant(t.db, `M16-12b fresh ${++seq}`);
    await ensureRoleTemplates(t.db, { tenantId: tenant.tenantId, catalogue });
    const roles = await roleIds(tenant.tenantId);
    for (const permission of AD)
      expect(await whoHolds(tenant.tenantId, roles, permission), permission).toEqual(
        only(['Clinic admin', 'Marketing']),
      );
    // the Tenant admin holds the whole catalogue by itself, the two rights included
    await ensureTenantAdminRole(t.db, {
      tenantId: tenant.tenantId,
      membershipId: tenant.adminMembershipId as string,
      catalogue,
    });
    for (const permission of AD)
      expect(
        await holds(tenant.tenantId, tenant.adminMembershipId as string, permission),
        `Tenant admin ${permission}`,
      ).toBe(true);
    // the outline's list written out: Front desk, Call centre, Doctor, Manager and Partner program get neither
    for (const name of ['Front desk', 'Call centre', 'Doctor', 'Manager', 'Partner program'])
      for (const permission of AD)
        expect(
          ROLE_TEMPLATES.find((r) => r.name === name)?.permissions,
          `${name} ${permission}`,
        ).not.toContain(permission);
  });

  it('held for one Location only, a Marketing role does not give either right for the whole business', async () => {
    const tenant = await makeTenant(t.db, `M16-12b location ${++seq}`);
    await ensureRoleTemplates(t.db, { tenantId: tenant.tenantId, catalogue });
    const roles = await roleIds(tenant.tenantId);
    const m = await addStaffMember(t.db, keys, {
      tenantId: tenant.tenantId,
      email: `scoped-${++seq}@example.invalid`,
    });
    await t.db.withTenant(tenant.tenantId, (tx) =>
      tx.db
        .insertInto('iam.role_assignment')
        .values({
          role_id: roles.get('Marketing') as string,
          membership_id: m.membershipId,
          scope_type: 'location',
          location_id: tenant.locationIds[0] as string,
        })
        .execute(),
    );
    for (const permission of AD) {
      expect(await holds(tenant.tenantId, m.membershipId, permission), `${permission} anywhere`).toBe(false);
    }
    // the same role for the whole business gives both, so the case can fail
    const whole = await addStaffMember(t.db, keys, {
      tenantId: tenant.tenantId,
      email: `whole-${++seq}@example.invalid`,
    });
    await t.db.withTenant(tenant.tenantId, (tx) =>
      tx.db
        .insertInto('iam.role_assignment')
        .values({
          role_id: roles.get('Marketing') as string,
          membership_id: whole.membershipId,
          scope_type: 'tenant',
          location_id: null,
        })
        .execute(),
    );
    for (const permission of AD)
      expect(await holds(tenant.tenantId, whole.membershipId, permission), permission).toBe(true);
  });
});

describe('invites are rate limited per admin and per tenant (M10-20, review 3 L1)', () => {
  it('an admin over its hourly limit gets 429 with Retry-After; the tenant limit holds across admins; another tenant is not affected; an hour later it works again', async () => {
    const c = await clinicWithAdmin('limit');
    const second = await addStaffMember(t.db, keys, {
      tenantId: c.tenantId,
      email: `second-admin-${++seq}@example.invalid`,
    });
    await t.db.withTenant(c.tenantId, (tx) =>
      tx.db
        .insertInto('iam.role_assignment')
        .values({
          role_id: c.roles.get('Clinic admin') as string,
          membership_id: second.membershipId,
          scope_type: 'tenant',
          location_id: null,
        })
        .execute(),
    );
    const secondCookie = await makeSession(t.db, c.tenantId, second.membershipId, clock.now(), []);
    const other = await clinicWithAdmin('limit-other');

    expect((await invite(c.cookie)).status).toBe(202);
    expect((await invite(c.cookie)).status).toBe(202);
    const over = await invite(c.cookie); // 3rd from the same admin: per-admin limit is 2
    expect(over.status).toBe(429);
    expect((await over.json()).code).toBe('rate_limited');
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);

    expect((await invite(secondCookie)).status).toBe(202); // 3rd for the tenant: tenant limit is 3
    expect((await invite(secondCookie)).status).toBe(429); // 4th for the tenant, though this admin sent only one

    expect((await invite(other.cookie)).status).toBe(202); // another tenant has its own buckets

    clock.advance(60 * 60 * 1000);
    expect((await invite(c.cookie)).status).toBe(202);
  });

  it('a caller without members.manage gets 403 and spends nothing from the tenant limit', async () => {
    const c = await clinicWithAdmin('limit-403');
    const front = await addStaffMember(t.db, keys, {
      tenantId: c.tenantId,
      email: `front-${++seq}@example.invalid`,
    });
    const frontCookie = await makeSession(t.db, c.tenantId, front.membershipId, clock.now(), [
      'contacts.view',
    ]);
    for (let i = 0; i < 5; i++) expect((await invite(frontCookie)).status).toBe(403);
    expect((await invite(c.cookie)).status).toBe(202);
    expect((await invite(c.cookie)).status).toBe(202);
  });
});

describe('the invite buckets in the limiter itself', () => {
  it('a spent hourly invite bucket is not dropped by the pinned-map cleanup after a minute idle, so the count cannot be reset by a flood of other keys', () => {
    const c = new TestClock('2026-12-21T08:00:00Z');
    const limiter = new RateLimiter(c, {
      copies: 1,
      partnerPerMinute: 60,
      clientShare: 0.5,
      uiPerMinute: 600,
      preAuthPerMinute: 6000,
      invitesPerInviterPerHour: 2,
      invitesPerTenantPerHour: 100,
    });
    limiter.invite('tenant-a', 'admin-a');
    limiter.invite('tenant-a', 'admin-a');
    expect(() => limiter.invite('tenant-a', 'admin-a')).toThrow(); // spent
    c.advance(5 * 60_000); // idle 5 minutes: past the one-minute cleanup age, far from an hour's refill
    // fill the pinned map with other pinned buckets so the cleanup runs
    for (let i = 0; i < MAX_PINNED_BUCKETS; i++) limiter.hostedForm(`form-${i}`, 10, '192.0.2.1', 1000);
    expect(() => limiter.invite('tenant-a', 'admin-a')).toThrow(); // still spent: not reset by the cleanup
  });
});
