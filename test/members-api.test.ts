// Team, roles and permissions API (UI1-13; PADR-007, 013, 039, 040, 074): GET /v1/roles (roles.manage), GET /v1/members
// (members.manage) and PATCH /v1/members/{id} (status and the whole set of role assignments, If-Match, Idempotency-Key),
// over HTTP, on real PostgreSQL. No migration and no new Problem code: only the existing codes are used.
//
// Written from the UI1-13 criteria in docs/build/TASKS-UI1.md before the code. Assumed beyond the criteria (the builder
// writes these into api/openapi.yaml; change a name here only with the criterion's support):
//   - the routes are reachable through startApi(db, clock, { identity, invites, registry, permissions }) with no extra
//     `configure` call, like the invite routes (they are built into buildServer; the sign-in e-mail is read with the same
//     IdentityKeys the identity provider and invite service were given);
//   - GET /v1/roles answers { data: Role[], catalogue: Permission[] } (schema RoleList); a Role is
//     { id, name, permissions: [{ key, module, description }], member_count } (member_count = ACTIVE members holding it);
//   - GET /v1/members answers { data: Member[], next_cursor } (schema MemberPage; query limit, cursor, status);
//     a Member is { id, status, created_at, removed_at, etag, email, role_assignments: [{ role_id, role_name,
//     scope_type, location_id }] } (schema Member); `etag` is the same value the PATCH needs in If-Match;
//   - PATCH /v1/members/{id} takes { status?, role_assignments?: [{ role_id, scope_type, location_id? }] }, answers 200
//     with an ETag header (the new etag) and changes nothing on a refusal;
//   - an escalation denial answers 403 `forbidden` and the denial is audited as `access.escalation_denied` (the rule is
//     createRole/assignRole in src/platform/policy/roles.ts: the helper must RETURN the denial so the audit row commits).
// A new Problem code is not used, so the oasdiff gate in GitHub CI has nothing new to flag. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS, ProblemError } from '../src/platform/http/problems.ts';
import { dedupe } from '../src/platform/http/routes/members.ts';
import {
  addStaffMember,
  createEmailCodeProvider,
  type IdentityKeys,
} from '../src/platform/identity/index.ts';
import { createInviteService } from '../src/platform/identity/invite.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  capture,
  grantPermissions,
  grantTreatingPermissions,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

interface RoleAssignment {
  role_id: string;
  role_name: string;
  scope_type: string;
  location_id: string | null;
}
interface Member {
  id: string;
  status: string;
  created_at: string;
  removed_at: string | null;
  etag: string;
  email: string;
  role_assignments: RoleAssignment[];
}

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let keys: IdentityKeys;
let boss: string; // cookie: members.manage + roles.manage + reports.view + locations.view, tenant-wide (tenant A)
let bossId: string;
let manageOnly: string; // members.manage only
let rolesOnly: string; // roles.manage only
let nobody: string; // neither
let bossB: string; // tenant B twin of boss
let bossBId: string;
let roleOk: string; // tenant A role holding reports.view (the boss holds it too)
let roleBig: string; // tenant A role holding reports.view + export.run (the boss does NOT hold export.run)
let roleBigB: string; // tenant B role
let location2: string; // a second Location of tenant A
const logs: string[] = [];
const addresses: string[] = [];
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = platformPermissions();

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const schema = spec.components.schemas[name];
  expect(schema, `schema ${name} in api/openapi.yaml`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  const ok = v(value);
  if (!ok) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
  return ok;
};

let seq = 0;
async function person(tenantId: string, label = 'person'): Promise<{ id: string; email: string }> {
  const email = `${label}-${++seq}@example.invalid`;
  addresses.push(email);
  const m = await addStaffMember(t.db, keys, { tenantId, email });
  return { id: m.membershipId, email };
}
async function caller(
  tenantId: string,
  perms: string[],
  label: string,
): Promise<{ cookie: string; id: string }> {
  const p = await person(tenantId, label);
  return { id: p.id, cookie: await makeSession(t.db, tenantId, p.id, api.clock.now(), perms) };
}
async function mkRole(tenantId: string, name: string, perms: string[]): Promise<string> {
  return t.db.withTenant(tenantId, async ({ db: tx }) => {
    const role = await tx.insertInto('iam.role').values({ name }).returning('id').executeTakeFirstOrThrow();
    if (perms.length)
      await tx
        .insertInto('iam.role_permission')
        .values(perms.map((permission) => ({ role_id: role.id, permission })))
        .execute();
    return role.id;
  });
}
const assignDirect = (tenantId: string, membershipId: string, roleId: string, locationId?: string) =>
  t.db.withTenant(tenantId, async ({ db: tx }) => {
    await tx
      .insertInto('iam.role_assignment')
      .values({
        role_id: roleId,
        membership_id: membershipId,
        scope_type: locationId ? 'location' : 'tenant',
        location_id: locationId ?? null,
      })
      .execute();
  });
const assignmentRows = (tenantId: string, membershipId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ role_id: string; scope_type: string; location_id: string | null }>`
        select role_id, scope_type, location_id from iam.role_assignment where membership_id = ${membershipId}
        order by role_id`.execute(tx.db)
      ).rows,
  );
const membershipStatus = (tenantId: string, id: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ status: string; removed_at: Date | null }>`
        select status, removed_at from iam.membership where id = ${id}`.execute(tx.db)
      ).rows[0],
  );
const removeDirect = (tenantId: string, id: string) =>
  t.db.withTenant(tenantId, async (tx) => {
    await sql`update iam.membership set status = 'removed', removed_at = ${api.clock.now()} where id = ${id}`.execute(
      tx.db,
    );
    await sql`delete from iam.role_assignment where membership_id = ${id}`.execute(tx.db);
  });
const auditRows = (tenantId: string, where: ReturnType<typeof sql>) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ action: string; actor_id: string | null; entity_id: string | null; data: unknown }>`
        select action, actor_id, entity_id, data from platform.audit_log where ${where}`.execute(tx.db)
      ).rows,
  );

/**
 * M6-08: what the route must call in the removal's own transaction, so the automations a removed publisher leaves
 * running reach the tenant's administrators. The real sink is `src/app/publisher-removed.ts`; here it is recorded.
 */
const publisherRemovedCalls: { membershipId: string; correlationId: string }[] = [];

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  const mail = new OutboxMailer();
  registry.register(idempotencyExpireKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    publisherRemoved: async (_tx, a) => {
      publisherRemovedCalls.push(a);
    },
    identity: createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys }),
    invites: createInviteService({
      db: t.db,
      clock,
      mailer: mail,
      keys,
      appOrigin: 'https://app.example.invalid',
    }),
    logSink: (l) => logs.push(l),
  });
  A = await makeTenant(t.db, 'Members API A', 'AE');
  B = await makeTenant(t.db, 'Members API B', 'IN');
  const ALL = ['members.manage', 'roles.manage', 'reports.view', 'locations.view'];
  ({ cookie: boss, id: bossId } = await caller(A.tenantId, ALL, 'boss'));
  ({ cookie: bossB, id: bossBId } = await caller(B.tenantId, ALL, 'bossb'));
  manageOnly = (await caller(A.tenantId, ['members.manage', 'locations.view'], 'manage')).cookie;
  rolesOnly = (await caller(A.tenantId, ['roles.manage', 'locations.view'], 'rolesonly')).cookie;
  nobody = (await caller(A.tenantId, ['locations.view'], 'nobody')).cookie;
  roleOk = await mkRole(A.tenantId, 'Front desk', ['reports.view']);
  roleBig = await mkRole(A.tenantId, 'Finance lead', ['reports.view', 'export.run']);
  roleBigB = await mkRole(B.tenantId, 'Branch finance', ['reports.view', 'export.run']);
  const loc = await t.db.withTenant(A.tenantId, (tx) =>
    tx.db
      .insertInto('platform.location')
      .values({ name: 'Second place', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow(),
  );
  location2 = loc.id;
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const read = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });
const quoted = (etag: string) => (etag.startsWith('"') ? etag : `"${etag}"`);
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
/** every Member the caller can list (pages of 100), optionally filtered */
async function listAll(cookie: string, qs = ''): Promise<Member[]> {
  const out: Member[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 100; i++) {
    const res: Response = await read(
      cookie,
      `/v1/members?limit=100${qs}${cursor ? `&cursor=${cursor}` : ''}`,
    );
    expect(res.status).toBe(200);
    const page = await res.json();
    out.push(...page.data);
    cursor = page.next_cursor;
    if (!cursor) return out;
  }
  throw new Error('paging did not end');
}
async function one(cookie: string, id: string): Promise<Member> {
  const found = (await listAll(cookie)).find((m) => m.id === id);
  if (!found) throw new Error(`member ${id} not listed`);
  return found;
}
/** PATCH with the member's current etag (read through the list) unless one is given */
async function patch(
  cookie: string,
  tenantCookie: string,
  id: string,
  body: unknown,
  ifMatch?: string,
  extra: Record<string, string> = {},
) {
  const etag = ifMatch ?? quoted((await one(tenantCookie, id)).etag);
  return send('PATCH', cookie, `/v1/members/${id}`, body, { 'if-match': etag, ...extra });
}
const patchA = (cookie: string, id: string, body: unknown, ifMatch?: string) =>
  patch(cookie, boss, id, body, ifMatch);
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
};
const tenantRole = (role_id: string) => ({ role_id, scope_type: 'tenant' });
const names = (m: Member) => m.role_assignments.map((a) => a.role_id).sort();

describe('the contract', () => {
  it('every Team and roles route is in api/openapi.yaml, with its schemas and its required headers', () => {
    const want: [string, string[]][] = [
      ['/v1/roles', ['get']],
      ['/v1/members', ['get']],
      ['/v1/members/{id}', ['patch']],
    ];
    for (const [path, methods] of want)
      for (const m of methods) expect(spec.paths[path]?.[m], `${m.toUpperCase()} ${path}`).toBeDefined();
    for (const s of ['Member', 'MemberPage', 'RoleList'])
      expect(spec.components.schemas[s], `schema ${s}`).toBeDefined();
    const op = JSON.stringify(spec.paths['/v1/members/{id}']?.patch);
    expect(op).toMatch(/If-Match/);
    expect(op).toMatch(/IdempotencyKey|Idempotency-Key/);
  });

  it('no new Problem code: the Problem.code enum is unchanged by this task', () => {
    // 56 codes today (before UI1-13): a 57th would trip the oasdiff gate in GitHub CI and needs the owner
    // (UI1-13 only: the next task that adds a code on purpose updates this number)
    expect(Object.keys(PROBLEMS)).toHaveLength(72); // PADR-107 in_use, target_invalid, last_location, built_in, too_many_to_move; M17-12/14 payment_refused; M17-16/17 operator_read_only; M10-02 added operator_access_not_open and operator_access_conflict; M10-04 second_factor_required; M10-05 invalid_client, key_overlap_active, invalid_jwk; M11-09 tenant_maintenance
    for (const code of [
      'forbidden',
      'not_found',
      'precondition_required',
      'precondition_failed',
      'bad_request',
      'idempotency_key_required',
    ] as const)
      expect(PROBLEMS[code], code).toBeDefined();
  });

  it('answers match the contract schemas (RoleList, MemberPage, Member)', async () => {
    const roles = await (await read(boss, '/v1/roles')).json();
    validate('RoleList', roles);
    const page = await (await read(boss, '/v1/members?limit=2')).json();
    validate('MemberPage', page);
    for (const m of page.data) validate('Member', m);
  });
});

describe('GET /v1/roles', () => {
  it('lists every role with its permissions and its count of ACTIVE members, plus the whole catalogue', async () => {
    const solo = await mkRole(A.tenantId, 'Counted role', ['reports.view', 'locations.view']);
    const m1 = await person(A.tenantId);
    const m2 = await person(A.tenantId);
    const m3 = await person(A.tenantId);
    for (const m of [m1, m2, m3]) await assignDirect(A.tenantId, m.id, solo);
    await removeDirect(A.tenantId, m3.id); // removal drops the assignment ...
    await assignDirect(A.tenantId, m3.id, solo); // ... a leftover row of a REMOVED member must not be counted
    await assignDirect(A.tenantId, m1.id, solo, location2); // two rows for one member count once
    const res = await read(boss, '/v1/roles');
    expect(res.status).toBe(200);
    const body = await res.json();
    const role = body.data.find((r: { id: string }) => r.id === solo);
    expect(role).toMatchObject({ id: solo, name: 'Counted role', member_count: 2 });
    expect(role.permissions.map((p: { key: string }) => p.key).sort()).toEqual([
      'locations.view',
      'reports.view',
    ]);
    expect(role.permissions.find((p: { key: string }) => p.key === 'reports.view')).toEqual({
      key: 'reports.view',
      module: 'platform',
      description: permissions.list().find((d) => d.key === 'reports.view')?.description,
    });
    // a role nobody holds is listed with zero
    const empty = await mkRole(A.tenantId, 'Nobody holds this', ['reports.view']);
    const again = await (await read(boss, '/v1/roles')).json();
    expect(again.data.find((r: { id: string }) => r.id === empty)?.member_count).toBe(0);
    // the whole catalogue, so the matrix can show what a role does NOT hold
    expect(body.catalogue.map((p: { key: string }) => p.key).sort()).toEqual(
      permissions
        .list()
        .map((d) => d.key)
        .sort(),
    );
    expect(body.catalogue.find((p: { key: string }) => p.key === 'members.manage')).toMatchObject({
      module: 'platform',
    });
    expect(body.catalogue.find((p: { key: string }) => p.key === 'roles.manage')).toBeDefined();
  });

  it('needs roles.manage: members.manage alone and no permission answer 403 forbidden', async () => {
    expect((await read(boss, '/v1/roles')).status).toBe(200);
    expect((await read(rolesOnly, '/v1/roles')).status).toBe(200);
    await problem(await read(manageOnly, '/v1/roles'), 'forbidden');
    await problem(await read(nobody, '/v1/roles'), 'forbidden');
  });

  it("isolation: tenant B sees its own roles and counts, never tenant A's, and A never sees B's", async () => {
    const bm = await person(B.tenantId);
    await assignDirect(B.tenantId, bm.id, roleBigB);
    const resB = await read(bossB, '/v1/roles');
    expect(resB.status).toBe(200);
    const b = await resB.json();
    const bNames = b.data.map((r: { name: string }) => r.name);
    expect(bNames).toContain('Branch finance'); // B sees its own (cannot pass by seeing nothing)
    expect(b.data.find((r: { id: string }) => r.id === roleBigB).member_count).toBe(1);
    expect(bNames).not.toContain('Front desk');
    expect(bNames).not.toContain('Finance lead');
    expect(b.data.map((r: { id: string }) => r.id)).not.toContain(roleOk);
    const resA = await read(boss, '/v1/roles');
    expect(resA.status).toBe(200);
    const a = await resA.json();
    expect(a.data.map((r: { id: string }) => r.id)).not.toContain(roleBigB);
    expect(a.data.map((r: { id: string }) => r.id)).toContain(roleOk);
  });
});

describe('GET /v1/members', () => {
  it('lists staff Memberships with status, dates, etag, the sign-in e-mail and role assignments; never an operator', async () => {
    const p = await person(A.tenantId, 'listed');
    await assignDirect(A.tenantId, p.id, roleOk);
    await assignDirect(A.tenantId, p.id, roleBig, location2);
    // an operator (platform support) Membership of tenant A: staff-only list must leave it out
    const opIdentity = uuidv7();
    await t.db.withPlatform(async (tx) => {
      await tx.db
        .insertInto('iam.identity')
        .values({ id: opIdentity, issuer: 'https://id.test.invalid/realms/crm', subject: `op-${opIdentity}` })
        .execute();
    });
    const raw = await t.raw('postgres');
    const op = await raw.query<{ id: string }>(
      `insert into iam.membership (tenant_id, identity_id, kind, expires_at) values ($1, $2, 'operator', '2099-01-01T00:00:00Z') returning id`,
      [A.tenantId, opIdentity],
    );
    const operatorId = op.rows[0]?.id as string;

    const res = await read(boss, '/v1/members?limit=100');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    const body = await res.json();
    validate('MemberPage', body);
    const row = body.data.find((m: Member) => m.id === p.id) as Member;
    expect(row).toMatchObject({ id: p.id, status: 'active', email: p.email, removed_at: null });
    expect(new Date(row.created_at).getTime()).not.toBeNaN();
    expect(typeof row.etag).toBe('string');
    expect(row.etag.length).toBeGreaterThan(0);
    expect([...row.role_assignments].sort((x, y) => x.role_id.localeCompare(y.role_id))).toEqual(
      [
        { role_id: roleOk, role_name: 'Front desk', scope_type: 'tenant', location_id: null },
        { role_id: roleBig, role_name: 'Finance lead', scope_type: 'location', location_id: location2 },
      ].sort((x, y) => x.role_id.localeCompare(y.role_id)),
    );
    expect((await listAll(boss)).map((m) => m.id)).not.toContain(operatorId);
    expect((await listAll(boss, '&status=removed')).map((m) => m.id)).not.toContain(operatorId);
    // a removed member shows removed_at
    await removeDirect(A.tenantId, p.id);
    const gone = await one(boss, p.id);
    expect(gone.status).toBe('removed');
    expect(gone.removed_at).not.toBeNull();
    expect(gone.role_assignments).toEqual([]);
    expect(gone.email).toBe(p.email);
  });

  it('is cursor paged by id with no gaps or repeats, and the status filter selects active or removed', async () => {
    const made = [];
    for (let i = 0; i < 5; i++) made.push((await person(A.tenantId, 'paged')).id);
    await removeDirect(A.tenantId, made[0] as string);
    await removeDirect(A.tenantId, made[1] as string);
    const all = await listAll(boss);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: Response = await read(boss, `/v1/members?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      const page = await res.json();
      expect(page.data.length).toBeLessThanOrEqual(2);
      seen.push(...page.data.map((m: Member) => m.id));
      cursor = page.next_cursor;
      pages++;
    } while (cursor && pages < 100);
    expect(pages).toBeGreaterThan(2);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual([...seen].sort());
    expect(seen).toEqual(all.map((m) => m.id));
    for (const id of made) expect(seen).toContain(id);

    const removed = await listAll(boss, '&status=removed');
    const active = await listAll(boss, '&status=active');
    expect(removed.every((m) => m.status === 'removed')).toBe(true);
    expect(active.every((m) => m.status === 'active')).toBe(true);
    expect(removed.map((m) => m.id)).toEqual(expect.arrayContaining([made[0], made[1]]));
    expect(removed.map((m) => m.id)).not.toContain(made[2]);
    expect(active.map((m) => m.id)).toEqual(expect.arrayContaining([made[2], made[3], made[4]]));
    expect(active.map((m) => m.id)).not.toContain(made[0]);
    expect((await read(boss, '/v1/members?status=sleeping')).status).toBe(400);
  });

  it('needs members.manage: roles.manage alone and no permission answer 403 forbidden', async () => {
    expect((await read(manageOnly, '/v1/members')).status).toBe(200);
    await problem(await read(rolesOnly, '/v1/members'), 'forbidden');
    await problem(await read(nobody, '/v1/members'), 'forbidden');
  });

  it("isolation: tenant B lists only its own members (with its own e-mail), never tenant A's", async () => {
    const own = await person(B.tenantId, 'bonly');
    const mineA = await person(A.tenantId, 'aonly');
    const b = await listAll(bossB);
    expect(b.map((m) => m.id)).toContain(own.id); // B sees its own: not an empty answer
    expect(b.find((m) => m.id === own.id)?.email).toBe(own.email);
    expect(b.map((m) => m.id)).not.toContain(mineA.id);
    expect(b.map((m) => m.id)).not.toContain(bossId);
    expect(JSON.stringify(b)).not.toContain(mineA.email);
    const a = await listAll(boss);
    expect(a.map((m) => m.id)).not.toContain(own.id);
    expect(a.map((m) => m.id)).not.toContain(bossBId);
    expect(a.map((m) => m.id)).toContain(mineA.id);
  });
});

describe('PATCH /v1/members/{id}: preconditions, permissions and unknown ids', () => {
  it('needs If-Match (428), refuses a stale one (412, current ETag in the header) and needs an Idempotency-Key (400)', async () => {
    const p = await person(A.tenantId);
    const path = `/v1/members/${p.id}`;
    const etag = quoted((await one(boss, p.id)).etag);
    await problem(await send('PATCH', boss, path, { status: 'removed' }), 'precondition_required');
    const stale = await send('PATCH', boss, path, { status: 'removed' }, { 'if-match': '"stale-etag"' });
    await problem(stale, 'precondition_failed');
    expect(stale.headers.get('etag')).toBe(etag);
    const noKey = await fetch(url(path), {
      method: 'PATCH',
      ...withSession(boss, { 'content-type': 'application/json', 'if-match': etag }),
      body: JSON.stringify({ status: 'removed' }),
    });
    await problem(noKey, 'idempotency_key_required');
    expect((await membershipStatus(A.tenantId, p.id))?.status).toBe('active'); // none of the refusals changed it
  });

  it('the ETag is derived from status and assignments: it moves when either changes, even by another route', async () => {
    const p = await person(A.tenantId);
    const e0 = (await one(boss, p.id)).etag;
    await assignDirect(A.tenantId, p.id, roleOk); // not through this API
    const e1 = (await one(boss, p.id)).etag;
    expect(e1).not.toBe(e0);
    // the etag read before the direct change is now stale
    await problem(await patch(boss, boss, p.id, { status: 'removed' }, quoted(e0)), 'precondition_failed');
    const ok = await patch(boss, boss, p.id, { status: 'removed' }, quoted(e1));
    expect(ok.status).toBe(200);
    const after = await one(boss, p.id);
    expect(after.etag).not.toBe(e1);
    expect(ok.headers.get('etag')).toBe(quoted(after.etag));
    // a second change with the first one's etag is stale
    await problem(await patch(boss, boss, p.id, { status: 'active' }, quoted(e1)), 'precondition_failed');
  });

  it('removing needs members.manage only; changing roles needs roles.manage too; a caller with neither gets 403 forbidden', async () => {
    const p = await person(A.tenantId);
    await assignDirect(A.tenantId, p.id, roleOk);
    const set = { role_assignments: [tenantRole(roleOk)] };
    // roles change without roles.manage
    await problem(await patch(manageOnly, boss, p.id, set), 'forbidden');
    // status change without members.manage
    await problem(await patch(rolesOnly, boss, p.id, { status: 'removed' }), 'forbidden');
    await problem(await patch(nobody, boss, p.id, { status: 'removed' }), 'forbidden');
    await problem(await patch(nobody, boss, p.id, set), 'forbidden');
    expect((await membershipStatus(A.tenantId, p.id))?.status).toBe('active');
    expect((await assignmentRows(A.tenantId, p.id)).length).toBe(1);
    // members.manage alone is enough to remove a member who holds nothing the caller lacks (a member who holds more is
    // refused: "you may only take away what you could give", test/members-lockout.test.ts)
    const plain = await person(A.tenantId, 'plain');
    expect((await patch(manageOnly, boss, plain.id, { status: 'removed' })).status).toBe(200);
    expect((await membershipStatus(A.tenantId, plain.id))?.status).toBe('removed');
  });

  it('refuses unknown fields, a bad status and a malformed assignment with 400 bad_request, and changes nothing', async () => {
    const p = await person(A.tenantId);
    const etag = quoted((await one(boss, p.id)).etag);
    for (const sneaky of [
      { email: 'other@example.invalid' },
      { kind: 'operator' },
      { id: uuidv7() },
      { status: 'sleeping' },
      { status: 'removed', extra: 1 },
      { role_assignments: 'admin' },
      { role_assignments: [{ role_id: roleOk }] }, // no scope
      { role_assignments: [{ role_id: roleOk, scope_type: 'location' }] }, // Location scope without a Location
      { role_assignments: [{ role_id: roleOk, scope_type: 'tenant', location_id: location2 }] },
      { role_assignments: [{ role_id: roleOk, scope_type: 'break_glass' }] }, // not an enforced scope type
      { role_assignments: [{ role_id: 'not-a-uuid', scope_type: 'tenant' }] },
    ])
      await problem(await patch(boss, boss, p.id, sneaky, etag), 'bad_request');
    expect((await membershipStatus(A.tenantId, p.id))?.status).toBe('active');
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([]);
  });

  it("isolation: another tenant's member, an unknown id, a malformed id and an operator Membership all answer the same 404; B's own member works", async () => {
    const mine = await person(A.tenantId, 'foreign');
    const own = await person(B.tenantId, 'bown');
    // B's own member works through the same route (the 404s cannot come from a broken route)
    expect((await patch(bossB, bossB, own.id, { status: 'removed' })).status).toBe(200);
    expect((await membershipStatus(B.tenantId, own.id))?.status).toBe('removed');

    const raw = await t.raw('postgres');
    const opIdentity = uuidv7();
    await t.db.withPlatform(async (tx) => {
      await tx.db
        .insertInto('iam.identity')
        .values({
          id: opIdentity,
          issuer: 'https://id.test.invalid/realms/crm',
          subject: `op2-${opIdentity}`,
        })
        .execute();
    });
    const op = await raw.query<{ id: string }>(
      `insert into iam.membership (tenant_id, identity_id, kind, expires_at) values ($1, $2, 'operator', '2099-01-01T00:00:00Z') returning id`,
      [A.tenantId, opIdentity],
    );
    const operatorId = op.rows[0]?.id as string;

    const init = (cookie: string, body: unknown) => ({
      method: 'PATCH',
      ...withSession(cookie, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
      }),
      body: JSON.stringify(body),
    });
    for (const body of [{ status: 'removed' }, { role_assignments: [tenantRole(roleOk)] }]) {
      // B's admin addressing A's member
      const foreign = await capture(url(`/v1/members/${mine.id}`), init(bossB, body));
      const unknown = await capture(url(`/v1/members/${uuidv7()}`), init(bossB, body));
      const malformed = await capture(url('/v1/members/not-a-uuid'), init(bossB, body));
      expect(foreign.status, JSON.stringify(body)).toBe(404);
      expect(stable(foreign)).toEqual(stable(unknown));
      expect(stable(malformed)).toEqual(stable(unknown));
      // A's admin addressing an operator Membership of its own tenant
      const operator = await capture(url(`/v1/members/${operatorId}`), init(boss, body));
      const unknownA = await capture(url(`/v1/members/${uuidv7()}`), init(boss, body));
      expect(operator.status).toBe(404);
      expect(stable(operator)).toEqual(stable(unknownA));
    }
    expect((await membershipStatus(A.tenantId, mine.id))?.status).toBe('active');
    expect(await assignmentRows(A.tenantId, mine.id)).toEqual([]);
  });

  it("isolation: another tenant's role and an unknown role answer the same 404 and assign nothing; the member's own tenant's role works", async () => {
    const p = await person(A.tenantId);
    const etag = quoted((await one(boss, p.id)).etag);
    const asRole = (role: string) =>
      capture(url(`/v1/members/${p.id}`), {
        method: 'PATCH',
        ...withSession(boss, {
          'content-type': 'application/json',
          'idempotency-key': uuidv7(),
          'if-match': etag,
        }),
        body: JSON.stringify({ role_assignments: [tenantRole(role)] }),
      });
    const foreign = await asRole(roleBigB);
    const unknown = await asRole(uuidv7());
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([]);
    expect((await patch(boss, boss, p.id, { role_assignments: [tenantRole(roleOk)] }, etag)).status).toBe(
      200,
    );
  });
});

describe('PATCH /v1/members/{id}: removal, reactivation and self-change', () => {
  it('removing ends the member’s sessions at the next request, drops their roles and records an audit row with ids and codes only', async () => {
    const p = await person(A.tenantId, 'leaver');
    await assignDirect(A.tenantId, p.id, roleOk);
    const theirs = await makeSession(t.db, A.tenantId, p.id, api.clock.now(), ['locations.view']);
    expect((await read(theirs, '/v1/locations')).status).toBe(200); // the session works before
    const res = await patchA(boss, p.id, { status: 'removed' });
    expect(res.status).toBe(200);
    expect((await read(theirs, '/v1/locations')).status).toBe(401); // and not after
    const row = await one(boss, p.id);
    expect(row).toMatchObject({ status: 'removed', role_assignments: [] });
    expect(row.removed_at).not.toBeNull();
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([]);
    const live = await t.db.withTenant(
      A.tenantId,
      async (tx) =>
        (
          await sql<{ n: number }>`select count(*)::int as n from iam.session
          where membership_id = ${p.id} and ended_at is null`.execute(tx.db)
        ).rows[0]?.n,
    );
    expect(live).toBe(0);
    const audits = await auditRows(A.tenantId, sql`entity_id = ${p.id}`);
    expect(audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(audits)).not.toContain(p.email);
    expect(JSON.stringify(audits)).not.toContain('leaver');
    // M6-08: and the automations this person published are said to the administrators, with an id and nothing else
    expect(publisherRemovedCalls.filter((c) => c.membershipId === p.id)).toHaveLength(1);
    expect(Object.keys(publisherRemovedCalls[0] ?? {}).sort()).toEqual(['correlationId', 'membershipId']);
  });

  it('reactivating a removed member makes it active again with NO roles, even if an old assignment is still on file', async () => {
    const p = await person(A.tenantId, 'returner');
    await assignDirect(A.tenantId, p.id, roleOk);
    expect((await patchA(boss, p.id, { status: 'removed' })).status).toBe(200);
    await assignDirect(A.tenantId, p.id, roleBig); // a leftover from older data
    const res = await patchA(boss, p.id, { status: 'active' });
    expect(res.status).toBe(200);
    const row = await one(boss, p.id);
    expect(row).toMatchObject({ status: 'active', removed_at: null, role_assignments: [] });
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([]);
    expect((await membershipStatus(A.tenantId, p.id))?.status).toBe('active');
    // back with their sign-in e-mail, ready to be given roles again
    expect(row.email).toBe(p.email);
    expect((await patchA(boss, p.id, { role_assignments: [tenantRole(roleOk)] })).status).toBe(200);
  });

  it('a caller cannot change its OWN Membership (403 forbidden): not remove itself, not change its roles', async () => {
    const before = await assignmentRows(A.tenantId, bossId);
    const etag = quoted((await one(boss, bossId)).etag);
    await problem(await patchA(boss, bossId, { status: 'removed' }, etag), 'forbidden');
    await problem(await patchA(boss, bossId, { role_assignments: [tenantRole(roleOk)] }, etag), 'forbidden');
    await problem(await patchA(boss, bossId, { role_assignments: [] }, etag), 'forbidden');
    expect((await membershipStatus(A.tenantId, bossId))?.status).toBe('active');
    expect(await assignmentRows(A.tenantId, bossId)).toEqual(before);
    expect((await read(boss, '/v1/members')).status).toBe(200); // still signed in
    // the same call for ANOTHER member works, so the 403 comes from the rule and not from a broken route
    const other = await person(A.tenantId);
    expect((await patchA(boss, other.id, { role_assignments: [tenantRole(roleOk)] })).status).toBe(200);
  });
});

describe('PATCH /v1/members/{id}: role assignments and the escalation rule', () => {
  it('sets the whole new set: adds, replaces and clears; the list and the database agree', async () => {
    const p = await person(A.tenantId);
    const other = await mkRole(A.tenantId, 'Reception', ['locations.view']);
    expect((await patchA(boss, p.id, { role_assignments: [tenantRole(roleOk)] })).status).toBe(200);
    expect(names(await one(boss, p.id))).toEqual([roleOk]);
    // replace: the old one goes, the new ones arrive
    expect(
      (await patchA(boss, p.id, { role_assignments: [tenantRole(other), tenantRole(roleOk)] })).status,
    ).toBe(200);
    expect(names(await one(boss, p.id))).toEqual([roleOk, other].sort());
    expect((await patchA(boss, p.id, { role_assignments: [tenantRole(other)] })).status).toBe(200);
    expect(names(await one(boss, p.id))).toEqual([other]);
    expect((await assignmentRows(A.tenantId, p.id)).map((r) => r.role_id)).toEqual([other]);
    // clear
    expect((await patchA(boss, p.id, { role_assignments: [] })).status).toBe(200);
    expect((await one(boss, p.id)).role_assignments).toEqual([]);
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([]);
    expect((await one(boss, p.id)).status).toBe('active'); // roles alone never touch the status
  });

  it('assigns a role for one Location (scope_type location, location_id), shown in the list and stored', async () => {
    const p = await person(A.tenantId);
    const res = await patchA(boss, p.id, {
      role_assignments: [{ role_id: roleOk, scope_type: 'location', location_id: A.locationIds[0] }],
    });
    expect(res.status).toBe(200);
    expect((await one(boss, p.id)).role_assignments).toEqual([
      { role_id: roleOk, role_name: 'Front desk', scope_type: 'location', location_id: A.locationIds[0] },
    ]);
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([
      { role_id: roleOk, scope_type: 'location', location_id: A.locationIds[0] },
    ]);
    // a Location of another tenant is not one the caller can name: refused, nothing stored
    const b = await t.db.withTenant(
      B.tenantId,
      async (tx) =>
        (await sql<{ id: string }>`select id from platform.location limit 1`.execute(tx.db)).rows[0]?.id,
    );
    const etag = quoted((await one(boss, p.id)).etag);
    const withLocation = (location_id: string | undefined) =>
      capture(url(`/v1/members/${p.id}`), {
        method: 'PATCH',
        ...withSession(boss, {
          'content-type': 'application/json',
          'idempotency-key': uuidv7(),
          'if-match': etag,
        }),
        body: JSON.stringify({
          role_assignments: [{ role_id: roleOk, scope_type: 'location', location_id }],
        }),
      });
    const foreign = await withLocation(b);
    const unknownLocation = await withLocation(uuidv7());
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknownLocation)); // another tenant's Location answers like an unknown one
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([
      { role_id: roleOk, scope_type: 'location', location_id: A.locationIds[0] },
    ]);
  });

  it('escalation: a role holding a permission the caller lacks is refused 403, nothing changes and the denial is audited without the e-mail', async () => {
    const p = await person(A.tenantId, 'target');
    await assignDirect(A.tenantId, p.id, roleOk);
    const before = await assignmentRows(A.tenantId, p.id);
    const deniedBefore = (
      await auditRows(A.tenantId, sql`action = 'access.escalation_denied' and actor_id = ${bossId}`)
    ).length;
    const res = await patchA(boss, p.id, { role_assignments: [tenantRole(roleOk), tenantRole(roleBig)] });
    await problem(res, 'forbidden');
    expect(await assignmentRows(A.tenantId, p.id)).toEqual(before); // nothing partly applied
    const denied = await auditRows(
      A.tenantId,
      sql`action = 'access.escalation_denied' and actor_id = ${bossId}`,
    );
    expect(denied.length).toBe(deniedBefore + 1); // the denial row committed although the request failed
    expect(JSON.stringify(denied.at(-1)?.data)).toContain('escalation');
    expect(JSON.stringify(denied)).toContain('export.run');
    expect(JSON.stringify(denied)).not.toContain(p.email);
    // the same member can be given the role the caller DOES hold in full
    expect((await patchA(boss, p.id, { role_assignments: [tenantRole(roleOk)] })).status).toBe(200);
  });

  it('escalation is checked per scope: a caller holding a permission only at one Location cannot grant it tenant-wide there or elsewhere', async () => {
    const scoped = await person(A.tenantId, 'scopedboss');
    // tenant-wide members.manage + roles.manage, but reports.view only at the first Location
    const cookie = await makeSession(t.db, A.tenantId, scoped.id, api.clock.now(), [
      'members.manage',
      'roles.manage',
      'locations.view',
    ]);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: scoped.id },
      ['reports.view'],
      A.locationIds[0],
    );
    const p = await person(A.tenantId);
    const at = (scope: Record<string, unknown>) => ({ role_assignments: [{ role_id: roleOk, ...scope }] });
    await problem(await patch(cookie, boss, p.id, at({ scope_type: 'tenant' })), 'forbidden');
    await problem(
      await patch(cookie, boss, p.id, at({ scope_type: 'location', location_id: location2 })),
      'forbidden',
    );
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([]);
    const ok = await patch(cookie, boss, p.id, at({ scope_type: 'location', location_id: A.locationIds[0] }));
    expect(ok.status).toBe(200);
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([
      { role_id: roleOk, scope_type: 'location', location_id: A.locationIds[0] },
    ]);
  });
});

describe('PATCH /v1/members/{id}: the treating-doctor scope (M2-08)', () => {
  const at = (scope: Record<string, unknown>) => ({ role_assignments: [{ role_id: roleOk, ...scope }] });

  it('assigns a role in the treating scope: stored without a Location, shown in the list, valid against the contract', async () => {
    const p = await person(A.tenantId);
    const res = await patchA(boss, p.id, at({ scope_type: 'treating_doctor' }));
    expect(res.status).toBe(200);
    validate('MemberWritten', await res.json());
    const shown = await one(boss, p.id);
    validate('Member', shown);
    expect(shown.role_assignments).toEqual([
      { role_id: roleOk, role_name: 'Front desk', scope_type: 'treating_doctor', location_id: null },
    ]);
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([
      { role_id: roleOk, scope_type: 'treating_doctor', location_id: null },
    ]);
    // the same role in tenant scope is a DIFFERENT assignment: both can be held, none collapses into the other
    const both = await patchA(boss, p.id, {
      role_assignments: [{ role_id: roleOk, scope_type: 'treating_doctor' }, tenantRole(roleOk)],
    });
    expect(both.status).toBe(200);
    expect((await assignmentRows(A.tenantId, p.id)).map((r) => r.scope_type).sort()).toEqual([
      'tenant',
      'treating_doctor',
    ]);
  });

  it('refuses what it refused before: a Location with the treating scope, break_glass, a made-up scope', async () => {
    const p = await person(A.tenantId);
    for (const scope of [
      { scope_type: 'treating_doctor', location_id: A.locationIds[0] },
      { scope_type: 'break_glass' },
      { scope_type: 'guardian' },
      { scope_type: 'treating' },
    ])
      await problem(await patchA(boss, p.id, at(scope)), 'bad_request');
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([]);
  });

  it('escalation: a caller who holds the permission only as a treating doctor may give treating scope, not tenant or Location scope', async () => {
    const doc = await person(A.tenantId, 'treatingboss');
    const cookie = await makeSession(t.db, A.tenantId, doc.id, api.clock.now(), [
      'members.manage',
      'roles.manage',
      'locations.view',
    ]);
    await grantTreatingPermissions(t.db, A.tenantId, { kind: 'membership', id: doc.id }, ['reports.view']);
    const p = await person(A.tenantId);
    await problem(await patch(cookie, boss, p.id, at({ scope_type: 'tenant' })), 'forbidden');
    await problem(
      await patch(cookie, boss, p.id, at({ scope_type: 'location', location_id: A.locationIds[0] })),
      'forbidden',
    );
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([]);
    expect((await patch(cookie, boss, p.id, at({ scope_type: 'treating_doctor' }))).status).toBe(200);
  });

  it('escalation: a caller who does not hold the permission at all cannot give it in treating scope', async () => {
    const weak = await person(A.tenantId, 'weakboss');
    const cookie = await makeSession(t.db, A.tenantId, weak.id, api.clock.now(), [
      'members.manage',
      'roles.manage',
      'locations.view',
    ]);
    const p = await person(A.tenantId);
    await problem(await patch(cookie, boss, p.id, at({ scope_type: 'treating_doctor' })), 'forbidden');
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([]);
  });

  it('taking a treating assignment away is checked against the same rule (the mirror)', async () => {
    const p = await person(A.tenantId);
    await patchA(boss, p.id, at({ scope_type: 'treating_doctor' }));
    const weak = await person(A.tenantId, 'weakremover');
    const cookie = await makeSession(t.db, A.tenantId, weak.id, api.clock.now(), [
      'members.manage',
      'roles.manage',
      'locations.view',
    ]);
    await problem(await patch(cookie, boss, p.id, { role_assignments: [] }), 'forbidden');
    expect(await assignmentRows(A.tenantId, p.id)).toHaveLength(1);
    expect((await patchA(boss, p.id, { role_assignments: [] })).status).toBe(200);
  });

  it('M10-16 C3a: an admin who holds a permission only at one Location cannot give it as "patients they treat"', async () => {
    const scoped = await person(A.tenantId, 'locationonly');
    const cookie = await makeSession(t.db, A.tenantId, scoped.id, api.clock.now(), [
      'members.manage',
      'roles.manage',
      'locations.view',
    ]);
    // reports.view is held at the first Location only, never tenant-wide and never as a treating doctor
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: scoped.id },
      ['reports.view'],
      A.locationIds[0],
    );
    const p = await person(A.tenantId);
    const deniedBefore = (
      await auditRows(A.tenantId, sql`action = 'access.escalation_denied' and actor_id = ${scoped.id}`)
    ).length;
    await problem(await patch(cookie, boss, p.id, at({ scope_type: 'treating_doctor' })), 'forbidden');
    expect(await assignmentRows(A.tenantId, p.id)).toEqual([]);
    const denied = await auditRows(
      A.tenantId,
      sql`action = 'access.escalation_denied' and actor_id = ${scoped.id}`,
    );
    expect(denied.length).toBe(deniedBefore + 1);
    // not a blanket refusal: the same caller may give the permission at the Location where it holds it
    const ok = await patch(cookie, boss, p.id, at({ scope_type: 'location', location_id: A.locationIds[0] }));
    expect(ok.status).toBe(200);
  });

  it('M10-16 C1: the role-change audit records every assignment before and after (role id, scope type, Location id), no names, and tenant B cannot see it', async () => {
    const p = await person(A.tenantId, 'audited');
    expect((await patchA(boss, p.id, at({ scope_type: 'treating_doctor' }))).status).toBe(200);
    const loc0 = A.locationIds[0] as string;
    const res = await patchA(boss, p.id, {
      role_assignments: [tenantRole(roleOk), { role_id: roleOk, scope_type: 'location', location_id: loc0 }],
    });
    expect(res.status).toBe(200);
    const where = sql`action = 'membership.roles_changed' and entity_id = ${p.id} order by id`;
    const rows = await auditRows(A.tenantId, where);
    expect(rows).toHaveLength(2); // one per change; the newest is the one asserted below
    const data = rows.at(-1)?.data as Record<string, unknown[]>;
    expect(Object.keys(data).sort()).toEqual([
      'after_location_ids',
      'after_role_ids',
      'after_scope_types',
      'before_location_ids',
      'before_role_ids',
      'before_scope_types',
      'location_ids',
      'role_ids',
    ]); // exactly these: the two old fields stay, nothing else (no role_name, no e-mail) is added
    expect(data.before_role_ids).toEqual([roleOk]);
    expect(data.before_scope_types).toEqual(['treating_doctor']);
    expect(data.before_location_ids).toEqual([null]);
    expect(data.after_role_ids).toEqual([roleOk, roleOk]);
    expect(data.after_scope_types).toEqual(['tenant', 'location']);
    expect(data.after_location_ids).toEqual([null, loc0]);
    // the arrays line up one to one, within the before set and within the after set
    expect(
      new Set(
        [data.before_role_ids, data.before_scope_types, data.before_location_ids].map((a) => a?.length),
      ),
    ).toEqual(new Set([1]));
    expect(
      new Set([data.after_role_ids, data.after_scope_types, data.after_location_ids].map((a) => a?.length)),
    ).toEqual(new Set([2]));
    // the two old fields are unchanged in meaning
    expect(data.role_ids).toEqual([roleOk, roleOk]);
    expect(data.location_ids).toEqual([loc0]);
    // ids and codes only: neither the role's name nor the member's e-mail is in the row
    expect(JSON.stringify(rows.at(-1))).not.toContain('Front desk');
    expect(JSON.stringify(rows.at(-1))).not.toContain(p.email);
    // isolation: tenant B cannot read tenant A's row, and tenant B has its own, with the same shape
    expect(await auditRows(B.tenantId, where)).toEqual([]);
    const deskB = await mkRole(B.tenantId, 'Branch desk', ['reports.view']);
    const pB = await person(B.tenantId, 'audited-b');
    expect((await patch(bossB, bossB, pB.id, { role_assignments: [tenantRole(deskB)] })).status).toBe(200);
    const rowsB = await auditRows(
      B.tenantId,
      sql`action = 'membership.roles_changed' and entity_id = ${pB.id}`,
    );
    expect(rowsB).toHaveLength(1);
    const dataB = rowsB[0]?.data as Record<string, unknown[]>;
    expect(dataB.before_scope_types).toEqual([]);
    expect(dataB.after_scope_types).toEqual(['tenant']);
    expect(dataB.after_role_ids).toEqual([deskB]);
    expect(
      await auditRows(A.tenantId, sql`action = 'membership.roles_changed' and entity_id = ${pB.id}`),
    ).toEqual([]);
  });
});

describe('dedupe(): a malformed assignment is refused, never widened to tenant-wide (M10-16 C2)', () => {
  const role = uuidv7();
  const loc = uuidv7();
  const refused = (item: Record<string, unknown>) => {
    try {
      dedupe([item as never]);
    } catch (e) {
      expect(e).toBeInstanceOf(ProblemError);
      const err = e as ProblemError;
      expect({ code: err.code, status: PROBLEMS[err.code].status }).toEqual({
        code: 'bad_request',
        status: 400,
      });
      expect(err.extra?.errors?.map((x) => x.field)).toContain('role_assignments');
      return;
    }
    throw new Error(`dedupe accepted ${JSON.stringify(item)}`);
  };

  it('a Location row without a Location id and an unknown scope type throw 400; the three valid shapes map unchanged', () => {
    refused({ role_id: role, scope_type: 'location' });
    refused({ role_id: role, scope_type: 'location', location_id: null });
    refused({ role_id: role, scope_type: 'break_glass' });
    expect(
      dedupe([
        { role_id: role.toUpperCase(), scope_type: 'tenant' },
        { role_id: role, scope_type: 'location', location_id: loc },
        { role_id: role, scope_type: 'treating_doctor' },
        { role_id: role, scope_type: 'tenant', location_id: null }, // a duplicate of the first
      ]),
    ).toEqual([
      { roleId: role, scope: { type: 'tenant' } },
      { roleId: role, scope: { type: 'location', locationId: loc } },
      { roleId: role, scope: { type: 'treating_doctor' } },
    ]);
  });
});

describe('PATCH /v1/members/{id}: idempotency and concurrency', () => {
  it('the same Idempotency-Key and body replays the answer and changes nothing more; a different body is 422', async () => {
    const p = await person(A.tenantId);
    const etag = quoted((await one(boss, p.id)).etag);
    const key = uuidv7();
    const run = (body: unknown) =>
      send('PATCH', boss, `/v1/members/${p.id}`, body, { 'if-match': etag, 'idempotency-key': key });
    const body = { role_assignments: [tenantRole(roleOk)] };
    const first = await run(body);
    expect(first.status).toBe(200);
    const firstBody = await first.text();
    const replay = await run(body);
    expect(replay.status).toBe(200);
    expect(await replay.text()).toBe(firstBody);
    expect(await assignmentRows(A.tenantId, p.id)).toHaveLength(1);
    await problem(await run({ role_assignments: [] }), 'idempotency_key_reused');
    expect(await assignmentRows(A.tenantId, p.id)).toHaveLength(1);
    // removal replays the same way, with no second effect
    const key2 = uuidv7();
    const e2 = quoted((await one(boss, p.id)).etag);
    const rm = () =>
      send(
        'PATCH',
        boss,
        `/v1/members/${p.id}`,
        { status: 'removed' },
        { 'if-match': e2, 'idempotency-key': key2 },
      );
    expect((await rm()).status).toBe(200);
    expect((await rm()).status).toBe(200);
    expect((await membershipStatus(A.tenantId, p.id))?.status).toBe('removed');
  });

  it('two changes at once with the same If-Match: exactly one wins and the other gets 412 (repeated)', async () => {
    const other = await mkRole(A.tenantId, 'Race role', ['locations.view']);
    for (let i = 0; i < 6; i++) {
      const p = await person(A.tenantId);
      const etag = quoted((await one(boss, p.id)).etag);
      const go = (role: string) =>
        send(
          'PATCH',
          boss,
          `/v1/members/${p.id}`,
          { role_assignments: [tenantRole(role)] },
          { 'if-match': etag },
        );
      const [x, y] = await Promise.all([go(roleOk), go(other)]);
      expect([x.status, y.status].sort(), `round ${i}`).toEqual([200, 412]);
      const rows = await assignmentRows(A.tenantId, p.id);
      expect(rows, `round ${i}`).toHaveLength(1); // the loser changed nothing
    }
  });
});

describe('privacy', () => {
  it('no sign-in e-mail is in any table (audit, idempotency store, change feed ...) or in any log line after all of the above', async () => {
    // the scan below is only meaningful once the routes have really handled these addresses
    const listed = await listAll(boss);
    expect(listed.length).toBeGreaterThan(10);
    expect(listed.filter((m) => addresses.includes(m.email)).length).toBeGreaterThan(10);
    const c = await t.raw('postgres');
    const tables = (
      await c.query<{ name: string }>(
        `select format('%I.%I', n.nspname, c.relname) as name
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
          order by 1`,
      )
    ).rows;
    const hits: Record<string, number> = {};
    for (const { name } of tables) {
      const r = await c.query<{ n: string }>(
        `select count(*)::text as n from ${name} x where strpos(lower(x::text), '@example.invalid') > 0`,
      );
      if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
    }
    expect(hits).toEqual({});
    expect(addresses.length).toBeGreaterThan(10);
    expect(logs.length).toBeGreaterThan(0);
    const text = logs.join('\n').toLowerCase();
    expect(text).not.toContain('@example.invalid');
    for (const a of addresses) expect(text, a).not.toContain(a.split('@')[0] as string);
  });
});
