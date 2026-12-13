// M10-07 (PADR-040): POST /v1/roles/{id}/field-visibility, the one write behind the tenant admin "field visibility"
// screen. It switches ONE of the three tier permissions (sensitive_data.view, health_data.view, clinical_record.view)
// on or off for ONE role. Real PostgreSQL, over HTTP. The task asks for little ("one route test, one refusal test"), so
// this file is small on purpose: the route works both ways, the refusals, one isolation case, one replay.
//
// Written from docs/build/TASKS-M10.md (M10-07) and .orchestration/M10-07/03-plan.md before the code. Fails today
// because the route, `removePermissionFromRole`, the `is_system` guard and `is_system` in GET /v1/roles do not exist.
//
// Judgment calls where the plan left something open (change one only with the criterion's support):
//   - Success answers 200 with the role as GET /v1/roles shows it: { id, name, permissions: [{ key, ... }],
//     member_count, is_system }. The plan says "the same role shape"; I read only `permissions[].key` and `is_system`.
//   - Refusals (no roles.manage, escalation, system role) all answer 403 `forbidden`: problems.ts has no separate
//     escalation code and the plan says to reuse `forbidden`. So the three refusals are told apart here by their SETUP
//     (a control call from the same caller that succeeds), not by the wire. No new Problem code is used, so the
//     oasdiff gate in GitHub CI has nothing new to flag; the new PATH is additive.
//   - A body whose `permission` is not one of the three tier keys (even a real catalogue key such as roles.manage), or
//     that lacks a boolean `granted`, is 400 `bad_request` (closed enum, plan "Body schema").
//   - The Tenant admin (is_system) role is locked for EVERY caller, on grant and on revoke (plan, "owner question
//     resolved"). The caller in that test is NOT assigned the role, so the self-assign guard cannot be what refuses it.
//     The grant direction is only meaningful when the role lacks the permission, so one is deleted from it first.
//   - Unknown, malformed and other-tenant role ids answer one byte-identical 404, checked before any write.
//   - Idempotency replay is proven by the audit row count (one, not two) plus an identical replayed answer; the
//     different-body 422 belongs to shared infrastructure and is not repeated here.
// Not covered: the self-assign refusal of the new route (existing guard, unchanged), the screen (browser tests).
// Synthetic data only.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  ensureTenantAdminRole,
  FIELD_VISIBILITY_PERMISSIONS,
  platformPermissions,
  TENANT_ADMIN_ROLE,
} from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, capture, makeSession, stable, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

interface RoleOut {
  id: string;
  name: string;
  permissions: { key: string }[];
  member_count: number;
  is_system: boolean;
}

const TIERS = ['sensitive_data.view', 'health_data.view', 'clinical_record.view'] as const;

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let keys: IdentityKeys;
let bossA: { cookie: string; id: string }; // roles.manage + the three tier permissions (tenant A)
let bossB: { cookie: string; id: string }; // the same, tenant B
let rolesNoTier: { cookie: string; id: string }; // roles.manage + sensitive_data.view only
let tiersNoRoles: { cookie: string; id: string }; // the three tier permissions, no roles.manage
let adminRoleA: string; // the Tenant admin (is_system) role of tenant A
const clock = new TestClock('2026-12-13T08:00:00Z');
const registry = new WorkRegistry();
const catalogue = platformPermissions();

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, { parameters?: { $ref?: string }[] }>>;
};

let seq = 0;
async function caller(tenantId: string, perms: string[], label: string) {
  const m = await addStaffMember(t.db, keys, {
    tenantId,
    email: `${label}-${++seq}@example.invalid`,
  });
  return {
    id: m.membershipId,
    cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), perms),
  };
}
const mkRole = (tenantId: string, name: string, perms: string[]) =>
  t.db.withTenant(tenantId, async ({ db: tx }) => {
    const role = await tx.insertInto('iam.role').values({ name }).returning('id').executeTakeFirstOrThrow();
    if (perms.length)
      await tx
        .insertInto('iam.role_permission')
        .values(perms.map((permission) => ({ role_id: role.id, permission })))
        .execute();
    return role.id;
  });
const held = (tenantId: string, roleId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    (
      await sql<{
        permission: string;
      }>`select permission from iam.role_permission where role_id = ${roleId} order by permission`.execute(
        tx.db,
      )
    ).rows.map((r) => r.permission),
  );
const auditOf = (tenantId: string, roleId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ action: string; actor_id: string | null; data: unknown }>`
        select action, actor_id, data from platform.audit_log
         where entity_id = ${roleId} and action = 'role_permission.changed' order by at, id`.execute(tx.db)
      ).rows,
  );

const denialsOf = (tenantId: string, roleId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{
          entity_type: string | null;
          entity_id: string | null;
          data: { attempted?: string };
        }>`
        select entity_type, entity_id, data from platform.audit_log
         where entity_id = ${roleId} and action = 'access.escalation_denied' order by at, id`.execute(tx.db)
      ).rows,
  );

const url = (path: string) => `${api.base}${path}`;
const listRoles = async (cookie: string): Promise<RoleOut[]> => {
  const res = await fetch(url('/v1/roles'), withSession(cookie));
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: RoleOut[] }).data;
};
const initOf = (cookie: string, body: unknown, key = uuidv7()) => ({
  method: 'POST',
  ...withSession(cookie, {
    'content-type': 'application/json',
    'idempotency-key': key,
  }),
  body: JSON.stringify(body),
  redirect: 'manual' as const,
});
const toggle = (cookie: string, roleId: string, body: unknown, key?: string) =>
  fetch(url(`/v1/roles/${roleId}/field-visibility`), initOf(cookie, body, key));
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const body = (await res.json()) as { code: string };
  expect({ status: res.status, code: body.code }).toEqual({
    status: PROBLEMS[code].status,
    code,
  });
};

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  api = await startApi(t.db, clock, { registry, permissions: catalogue });
  A = await makeTenant(t.db, 'Field visibility A', 'AE');
  B = await makeTenant(t.db, 'Field visibility B', 'IN');
  const withRoles = ['roles.manage', ...TIERS];
  bossA = await caller(A.tenantId, withRoles, 'boss');
  bossB = await caller(B.tenantId, withRoles, 'bossb');
  rolesNoTier = await caller(A.tenantId, ['roles.manage', 'sensitive_data.view'], 'rolesnotier');
  tiersNoRoles = await caller(A.tenantId, [...TIERS], 'tiersnoroles');
  // the system role goes to tenant A's first admin, NOT to any caller above (so self-assign can never be the reason)
  adminRoleA = (
    await ensureTenantAdminRole(t.db, {
      tenantId: A.tenantId,
      membershipId: A.adminMembershipId as string,
      catalogue,
    })
  ).roleId;
});
afterAll(async () => {
  await t?.dispose();
});

describe('POST /v1/roles/{id}/field-visibility: the contract', () => {
  it('is in api/openapi.yaml as a POST action with the CSRF and Idempotency-Key parameters', () => {
    const op = spec.paths['/v1/roles/{id}/field-visibility']?.post;
    expect(op, 'POST /v1/roles/{id}/field-visibility in api/openapi.yaml').toBeDefined();
    const refs = (op?.parameters ?? []).map((p) => p.$ref);
    expect(refs).toContain('#/components/parameters/CsrfToken');
    expect(refs).toContain('#/components/parameters/IdempotencyKey');
  });

  it('FIELD_VISIBILITY_PERMISSIONS is exactly the three tier permissions, all in the permission catalogue', () => {
    expect([...FIELD_VISIBILITY_PERMISSIONS].sort()).toEqual([...TIERS].sort());
    for (const p of TIERS) expect(catalogue.has(p), p).toBe(true);
  });
});

describe('POST /v1/roles/{id}/field-visibility: grant and revoke', () => {
  it('a caller holding roles.manage and the permission grants it to a role and revokes it again; both are listed and audited', async () => {
    const roleId = await mkRole(A.tenantId, 'Reception', ['locations.view']);
    const seen = async () =>
      (await listRoles(bossA.cookie)).find((r) => r.id === roleId)?.permissions.map((p) => p.key) ?? [];

    // grant
    const on = await toggle(bossA.cookie, roleId, {
      permission: 'health_data.view',
      granted: true,
    });
    expect(on.status).toBe(200);
    const onBody = (await on.json()) as RoleOut;
    expect(onBody.id).toBe(roleId);
    expect(onBody.permissions.map((p) => p.key)).toContain('health_data.view');
    expect(await seen()).toContain('health_data.view');
    expect(await held(A.tenantId, roleId)).toContain('health_data.view');
    // the other permissions of the role are untouched
    expect(await held(A.tenantId, roleId)).toContain('locations.view');

    // revoke
    const off = await toggle(bossA.cookie, roleId, {
      permission: 'health_data.view',
      granted: false,
    });
    expect(off.status).toBe(200);
    expect(((await off.json()) as RoleOut).permissions.map((p) => p.key)).not.toContain('health_data.view');
    expect(await seen()).not.toContain('health_data.view');
    expect(await seen()).toContain('locations.view');
    expect(await held(A.tenantId, roleId)).toEqual(['locations.view']);

    // one audit row per change, ids and codes only
    const rows = await auditOf(A.tenantId, roleId);
    expect(rows.map((r) => ({ action: r.action, actor: r.actor_id, data: r.data }))).toEqual([
      {
        action: 'role_permission.changed',
        actor: bossA.id,
        data: { permission: 'health_data.view', granted: true },
      },
      {
        action: 'role_permission.changed',
        actor: bossA.id,
        data: { permission: 'health_data.view', granted: false },
      },
    ]);

    // no-ops: revoking what the role does not hold, and granting what it already holds, answer 200 and audit nothing
    expect(
      (
        await toggle(bossA.cookie, roleId, {
          permission: 'health_data.view',
          granted: false,
        })
      ).status,
    ).toBe(200);
    expect(await auditOf(A.tenantId, roleId)).toHaveLength(2);
    expect(
      (
        await toggle(bossA.cookie, roleId, {
          permission: 'clinical_record.view',
          granted: true,
        })
      ).status,
    ).toBe(200);
    expect(await auditOf(A.tenantId, roleId)).toHaveLength(3); // the real grant is audited
    expect(
      (
        await toggle(bossA.cookie, roleId, {
          permission: 'clinical_record.view',
          granted: true,
        })
      ).status,
    ).toBe(200);
    expect(await auditOf(A.tenantId, roleId)).toHaveLength(3); // the repeat is not
    expect(await held(A.tenantId, roleId)).toEqual(['clinical_record.view', 'locations.view']);

    // GET /v1/roles now says which role is locked
    const all = await listRoles(bossA.cookie);
    expect(all.find((r) => r.id === roleId)?.is_system).toBe(false);
    expect(all.find((r) => r.name === TENANT_ADMIN_ROLE)?.is_system).toBe(true);
  });
});

describe('POST /v1/roles/{id}/field-visibility: refusals', () => {
  it('refuses a caller without roles.manage, a caller lacking the permission, the Tenant admin role for everyone, and a non-tier permission; nothing changes', async () => {
    const roleId = await mkRole(A.tenantId, 'Nurse', ['locations.view']);
    const before = await held(A.tenantId, roleId);

    // 1. holds every tier permission but not roles.manage: 403
    await problem(
      await toggle(tiersNoRoles.cookie, roleId, {
        permission: 'sensitive_data.view',
        granted: true,
      }),
      'forbidden',
    );
    expect(await held(A.tenantId, roleId)).toEqual(before);

    // 2. holds roles.manage but not health_data.view: escalation, 403 (control: the same caller CAN grant the one it holds)
    await problem(
      await toggle(rolesNoTier.cookie, roleId, {
        permission: 'health_data.view',
        granted: true,
      }),
      'forbidden',
    );
    expect(await held(A.tenantId, roleId)).toEqual(before);
    expect(
      (
        await toggle(rolesNoTier.cookie, roleId, {
          permission: 'sensitive_data.view',
          granted: true,
        })
      ).status,
    ).toBe(200);
    expect(await held(A.tenantId, roleId)).toEqual([...before, 'sensitive_data.view'].sort());
    // ... and it cannot take away what it does not hold either (the mirror): health_data.view stays
    const withHealth = await mkRole(A.tenantId, 'Doctor', ['health_data.view']);
    await problem(
      await toggle(rolesNoTier.cookie, withHealth, {
        permission: 'health_data.view',
        granted: false,
      }),
      'forbidden',
    );
    expect(await held(A.tenantId, withHealth)).toEqual(['health_data.view']);

    // 3. the Tenant admin (is_system) role: locked for a caller holding EVERYTHING, on revoke ...
    const adminBefore = await held(A.tenantId, adminRoleA);
    expect(adminBefore).toEqual(expect.arrayContaining([...TIERS]));
    await problem(
      await toggle(bossA.cookie, adminRoleA, {
        permission: 'sensitive_data.view',
        granted: false,
      }),
      'forbidden',
    );
    expect(await held(A.tenantId, adminRoleA)).toEqual(adminBefore);
    // ... and on grant (take one away directly first, so a grant would really change something)
    const raw = await t.raw('postgres');
    try {
      await raw.query(
        `delete from iam.role_permission where tenant_id = $1 and role_id = $2 and permission = 'clinical_record.view'`,
        [A.tenantId, adminRoleA],
      );
    } finally {
      await raw.end();
    }
    const adminGap = await held(A.tenantId, adminRoleA);
    expect(adminGap).not.toContain('clinical_record.view');
    await problem(
      await toggle(bossA.cookie, adminRoleA, {
        permission: 'clinical_record.view',
        granted: true,
      }),
      'forbidden',
    );
    expect(await held(A.tenantId, adminRoleA)).toEqual(adminGap);
    // both refusals are audited against the role itself (entity_type 'role', entity_id = the Tenant admin role)
    const denials = await denialsOf(A.tenantId, adminRoleA);
    expect(
      denials.map((d) => ({
        type: d.entity_type,
        id: d.entity_id,
        attempted: d.data.attempted,
      })),
    ).toEqual([
      { type: 'role', id: adminRoleA, attempted: 'edit_system_role' },
      { type: 'role', id: adminRoleA, attempted: 'edit_system_role' },
    ]);
    // the control: the same caller, the same permission, a normal role: works
    expect(
      (
        await toggle(bossA.cookie, roleId, {
          permission: 'clinical_record.view',
          granted: true,
        })
      ).status,
    ).toBe(200);

    // 4. closed enum: a real catalogue permission that is not a tier permission, junk, and a missing flag are 400
    const afterOk = await held(A.tenantId, roleId);
    for (const body of [
      { permission: 'roles.manage', granted: true },
      { permission: 'export.run', granted: true },
      { permission: 'not.a.permission', granted: true },
      { permission: 'health_data.view' },
      { permission: 'health_data.view', granted: 'yes' },
    ])
      await problem(await toggle(bossA.cookie, roleId, body), 'bad_request');
    expect(await held(A.tenantId, roleId)).toEqual(afterOk);
  });
});

describe('POST /v1/roles/{id}/field-visibility: isolation', () => {
  it("another tenant's role id, an unknown id and a malformed id answer one byte-identical 404 and change nothing; the tenant's own role works", async () => {
    const foreign = await mkRole(A.tenantId, 'Foreign hygienist', ['health_data.view', 'locations.view']);
    const own = await mkRole(B.tenantId, 'Own hygienist', ['locations.view']);
    const foreignBefore = await held(A.tenantId, foreign);

    // tenant B's admin works on its own role, both directions (so the 404s below cannot come from a broken route)
    expect(
      (
        await toggle(bossB.cookie, own, {
          permission: 'health_data.view',
          granted: true,
        })
      ).status,
    ).toBe(200);
    expect(await held(B.tenantId, own)).toContain('health_data.view');
    expect(
      (
        await toggle(bossB.cookie, own, {
          permission: 'health_data.view',
          granted: false,
        })
      ).status,
    ).toBe(200);
    expect(await held(B.tenantId, own)).not.toContain('health_data.view');

    for (const body of [
      { permission: 'health_data.view', granted: false }, // would be a silent 200 from a 0-row delete
      { permission: 'sensitive_data.view', granted: true }, // would be a 500 from the foreign key on insert
    ]) {
      const other = await capture(url(`/v1/roles/${foreign}/field-visibility`), initOf(bossB.cookie, body));
      const unknown = await capture(
        url(`/v1/roles/${uuidv7()}/field-visibility`),
        initOf(bossB.cookie, body),
      );
      const malformed = await capture(
        url('/v1/roles/not-a-uuid/field-visibility'),
        initOf(bossB.cookie, body),
      );
      expect(other.status, JSON.stringify(body)).toBe(404);
      expect(stable(other)).toEqual(stable(unknown));
      expect(stable(malformed)).toEqual(stable(unknown));
    }
    expect(await held(A.tenantId, foreign)).toEqual(foreignBefore);
    expect(await auditOf(A.tenantId, foreign)).toEqual([]);
    // and the other way: tenant A's admin cannot reach B's role
    const a2b = await capture(
      url(`/v1/roles/${own}/field-visibility`),
      initOf(bossA.cookie, { permission: 'health_data.view', granted: true }),
    );
    expect(a2b.status).toBe(404);
    expect(await held(B.tenantId, own)).toEqual(['locations.view']);
  });
});

describe('POST /v1/roles/{id}/field-visibility: replay', () => {
  it('the same Idempotency-Key and body replays the answer and applies (and audits) once', async () => {
    const roleId = await mkRole(A.tenantId, 'Replay role', ['locations.view']);
    const key = uuidv7();
    const body = { permission: 'clinical_record.view', granted: true };
    const first = await toggle(bossA.cookie, roleId, body, key);
    expect(first.status).toBe(200);
    const firstText = await first.text();
    const again = await toggle(bossA.cookie, roleId, body, key);
    expect(again.status).toBe(200);
    expect(await again.text()).toBe(firstText);
    expect(await held(A.tenantId, roleId)).toEqual(['clinical_record.view', 'locations.view']);
    expect(await auditOf(A.tenantId, roleId)).toHaveLength(1);
  });
});
