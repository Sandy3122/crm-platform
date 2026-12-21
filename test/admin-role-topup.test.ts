// M10-12 (review HIGH-4): the locked "Tenant admin" role of every existing tenant is kept current on upgrade. Written from
// the approved plan (.orchestration/M10-12/03-plan.md, "Tests" and "Round 1 changes") and the acceptance criteria in
// docs/build/TASKS-M10.md, BEFORE the code exists. Real PostgreSQL; synthetic data only. No new route, table or Problem
// code, so no OpenAPI change and nothing for the oasdiff gate.
//
// Proved: topUpTenantAdminRoles adds exactly the missing catalogue permissions, never removes one, never creates or assigns
// a role, one tenant per transaction, audited once (codes only), safe to run twice and safe when two runs overlap for real;
// the topped-up admin reaches the routes that need the four newer permissions; a tenant not in the list is untouched; a
// tenant that fails does not stop the rest (and rolls back whole); a spawned worker process does the top-up by itself at
// start (the "an upgrade cannot skip it" wiring).
// Not proved: the hourly repeat of the worker's loop (only the start-up pass is observed), and a rolling deploy with an old
// worker holding a smaller catalogue.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { TENANT_ADMIN_ROLE, topUpTenantAdminRoles } from '../src/platform/policy/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

// what an M8-era admin role lacks today: the permissions that came with M9 and M10
const NEWER = [
  'operator_access.manage',
  'security.manage',
  'sign_in_policy.manage',
  'service_clients.manage',
].sort();
// a permission an older build had and the catalogue no longer lists: the rule is that it is never removed
const LEGACY = 'legacy.retired_permission';
const ACTION = 'access.admin_role_ensured';
const catalogue = buildPermissionCatalogue();
const allKeys = catalogue.list().map((p) => p.key);
const ROUTES = [
  ['sign_in_policy.manage', '/v1/sign-in-policy'],
  ['operator_access.manage', '/v1/operator-access-requests'],
  ['service_clients.manage', '/v1/service-clients'],
  ['security.manage', '/v1/security/ip-allowlist'],
] as const;

let t: TestDb;
let api: ApiHarness;
let seq = 0;
const fresh = (label: string) => makeTenant(t.db, `Admin topup ${label} ${++seq}`, seq % 2 ? 'AE' : 'IN');

/** A tenant as M8 left it: a locked Tenant admin role holding the catalogue minus the newer four (plus a legacy key). */
async function m8Admin(
  tenant: Tenant,
  o: { legacy?: boolean; isSystem?: boolean; assign?: boolean; role?: boolean } = {},
): Promise<string> {
  return t.db.withTenant(tenant.tenantId, async (tx) => {
    const role = await tx.db
      .insertInto('iam.role')
      .values({ name: TENANT_ADMIN_ROLE, is_system: o.isSystem ?? true })
      .returning('id')
      .executeTakeFirstOrThrow();
    const keys = allKeys.filter((k) => !NEWER.includes(k)).concat(o.legacy ? [LEGACY] : []);
    await tx.db
      .insertInto('iam.role_permission')
      .values(keys.map((permission) => ({ role_id: role.id, permission })))
      .execute();
    if (o.assign ?? true) {
      await tx.db
        .insertInto('iam.role_assignment')
        .values({
          role_id: role.id,
          membership_id: tenant.adminMembershipId as string,
          scope_type: 'tenant',
          location_id: null,
        })
        .execute();
    }
    return role.id;
  });
}

const held = (tenantId: string, roleId: string) =>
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
const rolesOf = (tenantId: string) =>
  t.db.withTenant(tenantId, (tx) =>
    tx.db.selectFrom('iam.role').select(['id', 'name', 'is_system']).execute(),
  );
const assignmentsOf = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    Number(
      (
        await tx.db
          .selectFrom('iam.role_assignment')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    ),
  );
const auditsOf = (tenantId: string) =>
  t.db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.audit_log')
      .select(['actor_type', 'actor_id', 'entity_type', 'entity_id', 'data'])
      .where('action', '=', ACTION)
      .execute(),
  );
const sorted = (xs: string[]) => [...xs].sort();

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db);
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('topUpTenantAdminRoles: the role gains what is missing, never loses, audited, safe twice', () => {
  it('AC1: an M8-shaped role is topped up to the catalogue and keeps its legacy key; audited once with codes only; a second run adds nothing', async () => {
    const A = await fresh('shape');
    const roleId = await m8Admin(A, { legacy: true });
    const before = await held(A.tenantId, roleId);
    expect(before).not.toContain(NEWER[0]);
    expect(before).toContain(LEGACY);
    const assignmentsBefore = await assignmentsOf(A.tenantId);

    const [r] = await topUpTenantAdminRoles(t.db, { tenantIds: [A.tenantId], catalogue });
    expect(r).toMatchObject({ tenantId: A.tenantId, added: NEWER.length });
    expect(r?.error).toBeUndefined();
    expect(r?.skipped).toBeUndefined();

    // exactly the catalogue plus the legacy key: nothing removed, nothing else added
    expect(await held(A.tenantId, roleId)).toEqual(sorted([...allKeys, LEGACY]));
    // the role was not given to anyone new, and no second role was made
    expect(await assignmentsOf(A.tenantId)).toBe(assignmentsBefore);
    expect(await rolesOf(A.tenantId)).toHaveLength(1);

    const rows = await auditsOf(A.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_type: 'system',
      actor_id: null,
      entity_type: 'role',
      entity_id: roleId,
    });
    const data = rows[0]?.data as Record<string, unknown>;
    expect(sorted(data.permissions as string[])).toEqual(NEWER);
    expect(data.permissions_added).toBe(NEWER.length);
    expect(data.assigned).toBe(false);
    // codes only: no membership id, no name
    expect(JSON.stringify(data)).not.toContain(A.adminMembershipId as string);
    expect(data).not.toHaveProperty('membership_id');

    // safe twice: no change, no second audit row
    const [again] = await topUpTenantAdminRoles(t.db, { tenantIds: [A.tenantId], catalogue });
    expect(again).toMatchObject({ tenantId: A.tenantId, added: 0 });
    expect(await held(A.tenantId, roleId)).toEqual(sorted([...allKeys, LEGACY]));
    expect(await auditsOf(A.tenantId)).toHaveLength(1);
  });

  it('AC1 (overlap): a run that overlaps another writer of the same key never fails and never double-writes', async () => {
    // three rounds, each a fresh tenant and a different key held: the overlap is real, not luck
    for (let round = 0; round < NEWER.length - 1; round++) {
      const A = await fresh(`overlap${round}`);
      const roleId = await m8Admin(A);
      const heldKey = NEWER[round] as string;
      let release!: () => void;
      const gate = new Promise<void>((res) => {
        release = res;
      });
      let inserted!: () => void;
      const insertedP = new Promise<void>((res) => {
        inserted = res;
      });
      // a transaction that has written one of the missing keys and not committed yet
      const holder = t.db.withTenant(A.tenantId, async (tx) => {
        await tx.db
          .insertInto('iam.role_permission')
          .values({ role_id: roleId, permission: heldKey })
          .execute();
        inserted();
        await gate;
      });
      try {
        await insertedP;
        let settled = false;
        const run = topUpTenantAdminRoles(t.db, { tenantIds: [A.tenantId], catalogue }).finally(() => {
          settled = true;
        });
        await sleep(400);
        // it is genuinely waiting on the held key's primary key, so the overlap is real
        expect(settled, 'the top-up should be waiting for the other writer').toBe(false);
        release();
        await holder;
        const [r] = await run;
        expect(r?.error, `round ${round}`).toBeUndefined();
        // what it really added: the other keys only, never the one the other writer put there
        expect(r?.added).toBe(NEWER.length - 1);
        expect(await held(A.tenantId, roleId)).toEqual(sorted(allKeys));
        const rows = await auditsOf(A.tenantId);
        expect(rows).toHaveLength(1);
        const listed = (rows[0]?.data as { permissions: string[] } | undefined)?.permissions;
        expect(sorted(listed ?? [])).toEqual(NEWER.filter((k) => k !== heldKey));
      } finally {
        release();
        await holder.catch(() => undefined);
      }
    }
  }, 60_000);
});

describe('topUpTenantAdminRoles: the new routes open, other tenants untouched, one failure does not stop the rest', () => {
  it('AC2: the admin of an M8-shaped tenant gets 403 on the four newer routes before the top-up and 200 after', async () => {
    const A = await fresh('routes');
    await m8Admin(A);
    // no other role is granted: whatever the admin can do comes from the Tenant admin role alone
    const cookie = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), []);
    const status = async (path: string) => (await fetch(`${api.base}${path}`, withSession(cookie))).status;
    for (const [, path] of ROUTES) expect(await status(path), `before: ${path}`).toBe(403);
    await topUpTenantAdminRoles(t.db, { tenantIds: [A.tenantId], catalogue });
    for (const [perm, path] of ROUTES) expect(await status(path), `after: ${path} (${perm})`).toBe(200);
  }, 60_000);

  it('AC2 (isolation and failure): tenants not listed are untouched, a tenant with no admin role or a person-made one is skipped, a failing tenant is reported and rolled back whole, and the tenants after it are still done', async () => {
    const D = await fresh('fails');
    const A = await fresh('listed');
    const B = await fresh('unlisted');
    const C = await fresh('norole');
    const E = await fresh('personmade');
    const roleD = await m8Admin(D);
    const roleA = await m8Admin(A);
    const roleB = await m8Admin(B);
    // a role a person made with the reserved name: not the system role, so never trusted or topped up
    const roleE = await m8Admin(E, { isSystem: false });
    const beforeB = await held(B.tenantId, roleB);
    const beforeE = await held(E.tenantId, roleE);

    // a real database failure for D only: the audit insert of the top-up is refused (owner role, in this test's own database)
    const root = await t.raw('postgres');
    await root.query(`
      create function public.m10_12_fail_one_tenant() returns trigger language plpgsql as $$
      begin
        if new.tenant_id = '${D.tenantId}'::uuid and new.action = '${ACTION}' then
          raise exception 'forced failure for the test' using errcode = 'P0001';
        end if;
        return new;
      end $$`);
    await root.query(`
      create trigger m10_12_fail_one_tenant before insert on platform.audit_log
      for each row execute function public.m10_12_fail_one_tenant()`);
    let results: Awaited<ReturnType<typeof topUpTenantAdminRoles>>;
    try {
      // D first: the tenants after the failure must still be done
      results = await topUpTenantAdminRoles(t.db, {
        tenantIds: [D.tenantId, A.tenantId, C.tenantId, E.tenantId],
        catalogue,
      });
    } finally {
      await root.query('drop trigger if exists m10_12_fail_one_tenant on platform.audit_log');
      await root.query('drop function if exists public.m10_12_fail_one_tenant()');
    }
    const of = (id: string) => results.find((r) => r.tenantId === id);

    // D: reported with an error, and nothing of it was kept (one transaction per tenant)
    expect(of(D.tenantId)?.error).toBeTruthy();
    expect(await held(D.tenantId, roleD)).toEqual(sorted(allKeys.filter((k) => !NEWER.includes(k))));
    expect(await auditsOf(D.tenantId)).toHaveLength(0);
    // A, listed after D: topped up
    expect(of(A.tenantId)).toMatchObject({ added: NEWER.length });
    expect(await held(A.tenantId, roleA)).toEqual(sorted(allKeys));
    // C has no admin role: skipped, and no role is created
    expect(of(C.tenantId)?.skipped).toBe('no_admin_role');
    expect(await rolesOf(C.tenantId)).toEqual([]);
    // E has only a person-made role of that name: skipped, unchanged, no system role made next to it
    expect(of(E.tenantId)?.skipped).toBe('no_admin_role');
    expect(await held(E.tenantId, roleE)).toEqual(beforeE);
    expect(await rolesOf(E.tenantId)).toHaveLength(1);
    // B was not in the list: role, audit and access unchanged
    expect(of(B.tenantId)).toBeUndefined();
    expect(await held(B.tenantId, roleB)).toEqual(beforeB);
    expect(await auditsOf(B.tenantId)).toHaveLength(0);

    const cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), []);
    expect((await fetch(`${api.base}/v1/service-clients`, withSession(cookieB))).status).toBe(403);
    // control, so the 403 above is not "nothing works": run B for itself and its admin is let in, while the run above
    // wrote nothing into B
    await topUpTenantAdminRoles(t.db, { tenantIds: [B.tenantId], catalogue });
    expect((await fetch(`${api.base}/v1/service-clients`, withSession(cookieB))).status).toBe(200);
    expect(await held(B.tenantId, roleB)).toEqual(sorted(allKeys));
    expect(await auditsOf(B.tenantId)).toHaveLength(1);
    // and A is as the first run left it
    expect(await held(A.tenantId, roleA)).toEqual(sorted(allKeys));
  }, 60_000);
});

describe('wiring: a worker process tops the role up by itself at start', () => {
  let t2: TestDb;
  beforeAll(async () => {
    t2 = await createTestDb();
  }, 60_000);
  afterAll(async () => {
    await t2?.dispose();
  });

  it('AC1 (no human step): after `node src/app/worker.ts` starts against an M8-shaped tenant, the role holds the whole catalogue; a tenant with no admin role gets none', async () => {
    const A = await makeTenant(t2.db, 'Admin topup worker A', 'AE');
    const C = await makeTenant(t2.db, 'Admin topup worker C', 'IN');
    const roleId = await t2.db.withTenant(A.tenantId, async (tx) => {
      const role = await tx.db
        .insertInto('iam.role')
        .values({ name: TENANT_ADMIN_ROLE, is_system: true })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('iam.role_permission')
        .values(
          allKeys.filter((k) => !NEWER.includes(k)).map((permission) => ({ role_id: role.id, permission })),
        )
        .execute();
      return role.id;
    });
    const heldNow = () =>
      t2.db.withTenant(A.tenantId, async (tx) =>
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
    expect(await heldNow()).not.toContain(NEWER[0]);

    const key = () => randomBytes(32).toString('base64');
    let output = '';
    const child: ChildProcess = spawn(process.execPath, ['src/app/worker.ts'], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
        CRM_DB_HOST: t2.config.host,
        CRM_DB_PORT: String(t2.config.port),
        CRM_DB_NAME: t2.name,
        CRM_DB_PASSWORD: DB_PASSWORD,
        CRM_IDENTITY_HMAC_KEY: key(),
        CRM_IDENTITY_ENCRYPTION_KEY: key(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d) => {
      output += String(d);
    });
    child.stderr?.on('data', (d) => {
      output += String(d);
    });
    const exited = new Promise<number | null>((res) => child.once('exit', (code) => res(code)));
    try {
      const deadline = Date.now() + 30_000;
      let current = await heldNow();
      while (Date.now() < deadline && current.length < allKeys.length) {
        await sleep(500);
        current = await heldNow();
      }
      expect(current, `worker output: ${output.slice(-1500)}`).toEqual(sorted(allKeys));
      // it only adds to the system role: nothing created for the tenant that had none, nobody newly assigned
      expect(
        await t2.db.withTenant(C.tenantId, (tx) => tx.db.selectFrom('iam.role').select('id').execute()),
      ).toEqual([]);
      expect(
        await t2.db.withTenant(A.tenantId, (tx) =>
          tx.db.selectFrom('iam.role_assignment').select('id').execute(),
        ),
      ).toEqual([]);
    } finally {
      child.kill('SIGTERM');
      const stopped = await Promise.race([exited, sleep(8000).then(() => 'late' as const)]);
      if (stopped === 'late') {
        child.kill('SIGKILL');
        await exited;
      }
    }
  }, 90_000);
});
