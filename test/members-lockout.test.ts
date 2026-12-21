// Team and roles, second round (UI1-13; PADR-039, 040): the lock-out rules found by the isolation audit, over HTTP on
// real PostgreSQL. Written before the fix, from the audit findings, not from the implementation. No new Problem code
// (the suite in members-api.test.ts pins 56): a refusal for the last admin is 400 `bad_request` with errors[] code
// `last_admin`; a refusal for taking away what the caller could not give is 403 `forbidden`.
//
// Intended behaviour (what the fix must do):
//   M1(a) "You may only take away what you could give" (mirror of PADR-040): removing a Membership, or setting its
//         role assignments, is allowed only when the caller holds, at tenant scope, every permission the target
//         holds that the change takes away. Otherwise 403 forbidden, nothing changes (the target keeps its roles and
//         sessions) and the denial is audited as `access.escalation_denied` (ids and codes only) and COMMITS. The
//         authorisation check comes BEFORE the last-admin guard, so a caller without the target's permissions always
//         gets 403 (never the 400).
//   M1(b) Last-admin guard, inside the write transaction: a removal, or a new set of assignments that drops the
//         permissions, is refused (400, `last_admin`) when it would leave NO other active staff Membership holding
//         both `roles.manage` and `members.manage` at tenant scope. It serialises per tenant (for example
//         pg_advisory_xact_lock), so two admins removing each other at the same moment cannot both win.
//   (c)   Removing a member voids its unused invites (iam.membership_invite.voided_at), so a later reactivation does
//         not revive an old link.
//   (d)   One stored e-mail ciphertext that cannot be decrypted makes that member's `email` null in GET /v1/members;
//         the list still answers 200.
//   (e)   The `access.escalation_denied` audit row carries the target Membership as its entity (entity_type
//         'membership', entity_id = the target's id) and still no e-mail.
//
// The caller of the "last admin" cases is a SERVICE CLIENT (Bearer token) holding both permissions: a staff caller that
// passes rule (a) is itself an admin, so the guard can only be reached by it through the race. Every tenant here is a
// fresh makeTenant (its first administrator Membership has no role, so it never counts as an admin). Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import {
  addStaffMember,
  createEmailCodeProvider,
  type IdentityKeys,
} from '../src/platform/identity/index.ts';
import { createInviteService, redeemInvite } from '../src/platform/identity/invite.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  csrfOf,
  makeServiceClient,
  makeSession,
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

interface Member {
  id: string;
  status: string;
  etag: string;
  email: string | null;
  role_assignments: { role_id: string; role_name: string; scope_type: string; location_id: string | null }[];
}
/** how a caller proves who it is: a session cookie (with its CSRF token) or a Bearer token */
interface Who {
  headers: Record<string, string>;
}
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const ADMIN = ['members.manage', 'roles.manage'];
let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
const mail = new OutboxMailer();
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = platformPermissions();
const logs: string[] = [];
const addresses: string[] = [];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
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
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

let seq = 0;
const fresh = (): Promise<Tenant> => makeTenant(t.db, `Lockout ${++seq}`, 'AE');
const cookieWho = (cookie: string): Who => withSession(cookie);
const bearerWho = (token: string): Who => ({ headers: { authorization: `Bearer ${token}` } });

interface Person {
  id: string;
  email: string;
  cookie: string;
  who: Who;
}
/** a staff Membership with a live session and exactly these permissions (one role, tenant-wide) */
async function caller(tenantId: string, perms: string[], label: string): Promise<Person> {
  const email = `${label}-${++seq}@example.invalid`;
  addresses.push(email);
  const m = await addStaffMember(t.db, keys, { tenantId, email });
  const cookie = await makeSession(t.db, tenantId, m.membershipId, api.clock.now(), perms);
  return { id: m.membershipId, email, cookie, who: cookieWho(cookie) };
}
/** a staff Membership with no session and no role */
async function bare(tenantId: string, label: string): Promise<{ id: string; email: string }> {
  const email = `${label}-${++seq}@example.invalid`;
  addresses.push(email);
  const m = await addStaffMember(t.db, keys, { tenantId, email });
  return { id: m.membershipId, email };
}
/** a service client holding these permissions, and a Bearer caller for it (not a staff Membership) */
async function service(tenantId: string, perms: string[]): Promise<Who> {
  const clientId = `svc-lockout-${++seq}`;
  await makeServiceClient(t.db, tenantId, clientId, perms);
  return bearerWho(await api.token({ tenantId, clientId }));
}
async function mkRole(tenantId: string, name: string, perms: string[]): Promise<string> {
  return t.db.withTenant(tenantId, async ({ db: tx }) => {
    const role = await tx.insertInto('iam.role').values({ name }).returning('id').executeTakeFirstOrThrow();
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
const removeDirect = (tenantId: string, id: string) =>
  t.db.withTenant(tenantId, async (tx) => {
    await sql`update iam.membership set status = 'removed', removed_at = ${api.clock.now()} where id = ${id}`.execute(
      tx.db,
    );
    await sql`delete from iam.role_assignment where membership_id = ${id}`.execute(tx.db);
  });
const assignmentRows = (tenantId: string, id: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ role_id: string; scope_type: string; location_id: string | null }>`
        select role_id, scope_type, location_id from iam.role_assignment where membership_id = ${id}
        order by role_id, scope_type`.execute(tx.db)
      ).rows,
  );
const statusOf = (tenantId: string, id: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (await sql<{ status: string }>`select status from iam.membership where id = ${id}`.execute(tx.db))
        .rows[0]?.status,
  );
const openSessions = (tenantId: string, id: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ n: number }>`select count(*)::int as n from iam.session
        where membership_id = ${id} and ended_at is null`.execute(tx.db)
      ).rows[0]?.n,
  );
/** active STAFF Memberships holding both admin permissions in one role assigned tenant-wide */
const tenantAdmins = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ n: number }>`
        select count(distinct m.id)::int as n
          from iam.membership m
          join iam.role_assignment a on a.membership_id = m.id and a.scope_type = 'tenant'
          join iam.role_permission p1 on p1.role_id = a.role_id and p1.permission = 'roles.manage'
          join iam.role_permission p2 on p2.role_id = a.role_id and p2.permission = 'members.manage'
         where m.kind = 'staff' and m.status = 'active' and m.removed_at is null`.execute(tx.db)
      ).rows[0]?.n ?? 0,
  );
const denials = (tenantId: string, actorId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{
          actor_id: string | null;
          entity_type: string | null;
          entity_id: string | null;
          data: unknown;
        }>`select actor_id, entity_type, entity_id, data from platform.audit_log
            where action = 'access.escalation_denied' and actor_id = ${actorId} order by id`.execute(tx.db)
      ).rows,
  );

const url = (path: string) => `${api.base}${path}`;
const read = (who: Who, path: string) => fetch(url(path), { ...who, redirect: 'manual' });
const quoted = (etag: string) => (etag.startsWith('"') ? etag : `"${etag}"`);
const send = (who: Who, id: string, body: unknown, ifMatch: string) =>
  fetch(url(`/v1/members/${id}`), {
    method: 'PATCH',
    headers: {
      ...who.headers,
      'content-type': 'application/json',
      'idempotency-key': uuidv7(),
      'if-match': ifMatch,
    },
    body: JSON.stringify(body),
    redirect: 'manual',
  });
async function listAll(who: Who): Promise<Member[]> {
  const out: Member[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 100; i++) {
    const res: Response = await read(who, `/v1/members?limit=100${cursor ? `&cursor=${cursor}` : ''}`);
    expect(res.status).toBe(200);
    const page = await res.json();
    out.push(...page.data);
    cursor = page.next_cursor;
    if (!cursor) return out;
  }
  throw new Error('paging did not end');
}
async function etagOf(who: Who, id: string): Promise<string> {
  const found = (await listAll(who)).find((m) => m.id === id);
  if (!found) throw new Error(`member ${id} not listed`);
  return quoted(found.etag);
}
/** PATCH with the member's current etag (read by the same caller) */
const patch = async (who: Who, id: string, body: unknown) => send(who, id, body, await etagOf(who, id));
const tenantRole = (role_id: string) => ({ role_id, scope_type: 'tenant' });
const forbidden = async (res: Response) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({
    status: PROBLEMS.forbidden.status,
    code: 'forbidden',
  });
  validate('Problem', body);
};
const lastAdmin = async (res: Response) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({
    status: PROBLEMS.bad_request.status,
    code: 'bad_request',
  });
  expect(
    (body.errors as { code: string }[] | undefined)?.some((e) => e.code === 'last_admin'),
    JSON.stringify(body),
  ).toBe(true);
  validate('Problem', body);
};
/** the target is still signed in: its cookie works and its session rows are open */
async function stillSignedIn(tenantId: string, p: Person) {
  expect((await read(p.who, '/v1/locations')).status).toBe(200);
  expect(await openSessions(tenantId, p.id)).toBeGreaterThan(0);
}

describe('M1(a): you may only take away what you could give', () => {
  it('a caller without roles.manage cannot remove the member who holds it: 403, nothing changes, sessions stay, denial audited with the target as entity', async () => {
    const T = await fresh();
    // a third full admin exists, so the last-admin guard cannot be what refuses: this is the mirror rule alone
    await caller(T.tenantId, [...ADMIN, 'locations.view'], 'fulladmin');
    const target = await caller(T.tenantId, [...ADMIN, 'locations.view'], 'target');
    const low = await caller(T.tenantId, ['members.manage', 'locations.view'], 'low');
    const rolesBefore = await assignmentRows(T.tenantId, target.id);
    const deniedBefore = (await denials(T.tenantId, low.id)).length;

    await forbidden(await patch(low.who, target.id, { status: 'removed' }));

    expect(await statusOf(T.tenantId, target.id)).toBe('active');
    expect(await assignmentRows(T.tenantId, target.id)).toEqual(rolesBefore);
    await stillSignedIn(T.tenantId, target);
    const rows = await denials(T.tenantId, low.id);
    expect(rows.length).toBe(deniedBefore + 1); // the denial row committed although the request failed
    const row = rows.at(-1);
    expect(row).toMatchObject({ actor_id: low.id, entity_type: 'membership', entity_id: target.id });
    expect(JSON.stringify(rows)).toContain('roles.manage');
    expect(JSON.stringify(rows)).not.toContain(target.email);
    expect(JSON.stringify(rows)).not.toContain(low.email);
    // changing the same member's roles is refused for the same caller as well (already today, by roles.manage)
    await forbidden(await patch(low.who, target.id, { role_assignments: [] }));
    expect(await assignmentRows(T.tenantId, target.id)).toEqual(rolesBefore);
  });

  it('a caller who lacks one permission the target holds cannot clear its roles or remove it (403), and the same call by a caller who holds all of them works', async () => {
    const T = await fresh();
    const finance = await mkRole(T.tenantId, 'Finance admin', [...ADMIN, 'export.run', 'locations.view']);
    const keeperRole = await mkRole(T.tenantId, 'Keeper', [...ADMIN, 'locations.view']);
    const target = await caller(T.tenantId, ['locations.view'], 'finance-target');
    await assignDirect(T.tenantId, target.id, finance);
    // lacks export.run (but holds both admin permissions, so it is itself an admin: the guard is not in play)
    const mid = await caller(T.tenantId, [...ADMIN, 'locations.view'], 'mid');
    const full = await caller(T.tenantId, [...ADMIN, 'export.run', 'locations.view'], 'full');
    const rolesBefore = await assignmentRows(T.tenantId, target.id);
    const deniedBefore = (await denials(T.tenantId, mid.id)).length;

    await forbidden(await patch(mid.who, target.id, { role_assignments: [] }));
    await forbidden(await patch(mid.who, target.id, { role_assignments: [tenantRole(keeperRole)] })); // drops export.run
    await forbidden(await patch(mid.who, target.id, { status: 'removed' }));

    expect(await statusOf(T.tenantId, target.id)).toBe('active');
    expect(await assignmentRows(T.tenantId, target.id)).toEqual(rolesBefore);
    await stillSignedIn(T.tenantId, target);
    const rows = await denials(T.tenantId, mid.id);
    expect(rows.length).toBe(deniedBefore + 3);
    expect(rows.every((r) => r.entity_type === 'membership' && r.entity_id === target.id)).toBe(true);
    expect(JSON.stringify(rows)).toContain('export.run');

    // positive control: a caller who holds every permission the target holds may do each of them
    expect((await patch(full.who, target.id, { role_assignments: [tenantRole(keeperRole)] })).status).toBe(
      200,
    );
    expect((await patch(full.who, target.id, { role_assignments: [] })).status).toBe(200);
    expect((await patch(full.who, mid.id, { status: 'removed' })).status).toBe(200);
    expect(await statusOf(T.tenantId, mid.id)).toBe('removed');
  });

  it('isolation of the rule: the same denial in tenant B does not touch tenant A, and each tenant keeps its own audit rows', async () => {
    const A = await fresh();
    const B = await fresh();
    const targetA = await caller(A.tenantId, [...ADMIN, 'locations.view'], 'a-target');
    const lowA = await caller(A.tenantId, ['members.manage', 'locations.view'], 'a-low');
    const targetB = await caller(B.tenantId, [...ADMIN, 'locations.view'], 'b-target');
    const lowB = await caller(B.tenantId, ['members.manage', 'locations.view'], 'b-low');
    const keepB = await caller(B.tenantId, [...ADMIN, 'locations.view'], 'b-keep');
    await forbidden(await patch(lowA.who, targetA.id, { status: 'removed' }));
    // tenant B's low caller addressing tenant A's member: unknown there (404), never the 403 that names a real member
    const cross = await send(lowB.who, targetA.id, { status: 'removed' }, '"1"');
    expect(cross.status).toBe(404);
    expect(await statusOf(A.tenantId, targetA.id)).toBe('active');
    // tenant B sees its own denial for its own member, with its own entity id
    await forbidden(await patch(lowB.who, targetB.id, { status: 'removed' }));
    expect((await denials(B.tenantId, lowB.id)).at(-1)?.entity_id).toBe(targetB.id);
    expect((await denials(B.tenantId, lowA.id)).length).toBe(0);
    expect((await denials(A.tenantId, lowB.id)).length).toBe(0);
    // and B's full admin can remove B's target (the rule is not a blanket refusal)
    expect((await patch(keepB.who, targetB.id, { status: 'removed' })).status).toBe(200);
  });
});

describe('M1(b): the last admin', () => {
  const adminRoleFor = (tenantId: string) =>
    mkRole(tenantId, `Admin ${uuidv7().slice(-6)}`, [...ADMIN, 'locations.view']);

  it('removing, or demoting, the only staff admin is refused 400 last_admin and changes nothing; with a second admin the same removal works', async () => {
    const T = await fresh();
    const s = await service(T.tenantId, [...ADMIN, 'locations.view']); // not a staff Membership
    const x = await caller(T.tenantId, [...ADMIN, 'locations.view'], 'admin-x');
    const y = await caller(T.tenantId, [...ADMIN, 'locations.view'], 'admin-y');
    const weak = await mkRole(T.tenantId, 'Reports only', ['reports.view']);
    const both = await adminRoleFor(T.tenantId);
    expect(await tenantAdmins(T.tenantId)).toBe(2);

    // positive control: two admins, so removing one is allowed
    expect((await patch(s, x.id, { status: 'removed' })).status).toBe(200);
    expect(await tenantAdmins(T.tenantId)).toBe(1);

    // y is now the only one
    const yRoles = await assignmentRows(T.tenantId, y.id);
    await lastAdmin(await patch(s, y.id, { status: 'removed' }));
    await lastAdmin(await patch(s, y.id, { role_assignments: [] }));
    await lastAdmin(await patch(s, y.id, { role_assignments: [tenantRole(weak)] })); // drops both permissions
    expect(await statusOf(T.tenantId, y.id)).toBe('active');
    expect(await assignmentRows(T.tenantId, y.id)).toEqual(yRoles);
    await stillSignedIn(T.tenantId, y);
    expect(await tenantAdmins(T.tenantId)).toBe(1);

    // the guard looks at the RESULT: a new set that keeps both permissions is allowed
    expect((await patch(s, y.id, { role_assignments: [tenantRole(both)] })).status).toBe(200);
    expect(await tenantAdmins(T.tenantId)).toBe(1);
    await lastAdmin(await patch(s, y.id, { status: 'removed' })); // and still the last one
  });

  it('M10-16 C3b: moving the only admin to "patients they treat" is refused 400 last_admin and changes nothing; with a second admin it is allowed', async () => {
    const T = await fresh();
    const s = await service(T.tenantId, [...ADMIN, 'locations.view']); // not a staff Membership
    const y = await caller(T.tenantId, [...ADMIN, 'locations.view'], 'treating-y');
    const both = await adminRoleFor(T.tenantId);
    await assignDirect(T.tenantId, y.id, both);
    const treating = (role_id: string) => ({ role_id, scope_type: 'treating_doctor' });
    const yRows = await assignmentRows(T.tenantId, y.id);
    expect(await tenantAdmins(T.tenantId)).toBe(1);
    // the same role, but only for the patients y treats: y keeps no tenant-wide admin role
    await lastAdmin(await patch(s, y.id, { role_assignments: [treating(both)] }));
    expect(await assignmentRows(T.tenantId, y.id)).toEqual(yRows);
    expect(await statusOf(T.tenantId, y.id)).toBe('active');
    await stillSignedIn(T.tenantId, y);
    // positive control: with another tenant-wide admin the same move goes through
    await caller(T.tenantId, [...ADMIN, 'locations.view'], 'treating-x');
    expect((await patch(s, y.id, { role_assignments: [treating(both)] })).status).toBe(200);
    expect((await assignmentRows(T.tenantId, y.id)).map((r) => r.scope_type)).toEqual(['treating_doctor']);
  });

  it('only ACTIVE staff admins with BOTH permissions at TENANT scope count as "another admin"', async () => {
    const T = await fresh();
    const s = await service(T.tenantId, [...ADMIN, 'locations.view']);
    const both = await adminRoleFor(T.tenantId);
    const onlyRoles = await mkRole(T.tenantId, 'Roles only', ['roles.manage', 'locations.view']);
    const x = await bare(T.tenantId, 'target-admin');
    await assignDirect(T.tenantId, x.id, both);
    // the three look like admins but do not count: Location scope, one permission only, removed with a leftover row
    const atLocation = await bare(T.tenantId, 'location-admin');
    await assignDirect(T.tenantId, atLocation.id, both, T.locationIds[0]);
    const half = await bare(T.tenantId, 'half-admin');
    await assignDirect(T.tenantId, half.id, onlyRoles);
    const gone = await bare(T.tenantId, 'gone-admin');
    await assignDirect(T.tenantId, gone.id, both);
    await removeDirect(T.tenantId, gone.id);
    await assignDirect(T.tenantId, gone.id, both); // a leftover from older data

    await lastAdmin(await patch(s, x.id, { status: 'removed' }));
    expect(await statusOf(T.tenantId, x.id)).toBe('active');

    // make the Location-scoped one a tenant-wide admin through the API: now another admin exists and x may go
    expect((await patch(s, atLocation.id, { role_assignments: [tenantRole(both)] })).status).toBe(200);
    expect((await patch(s, x.id, { status: 'removed' })).status).toBe(200);
    expect(await statusOf(T.tenantId, x.id)).toBe('removed');
  });

  it("isolation: another tenant's admin does not count, and the other tenant's own last admin is guarded by its own count", async () => {
    const A = await fresh();
    const B = await fresh();
    const sA = await service(A.tenantId, [...ADMIN, 'locations.view']);
    const sB = await service(B.tenantId, [...ADMIN, 'locations.view']);
    const xA = await caller(A.tenantId, [...ADMIN, 'locations.view'], 'a-only-admin');
    await caller(B.tenantId, [...ADMIN, 'locations.view'], 'b-admin-one');
    const b2 = await caller(B.tenantId, [...ADMIN, 'locations.view'], 'b-admin-two');
    // B has two admins and A has one: tenant B's admins never make A's removal legal ...
    await lastAdmin(await patch(sA, xA.id, { status: 'removed' }));
    expect(await statusOf(A.tenantId, xA.id)).toBe('active');
    // ... and B (with its own two) can remove one
    expect((await patch(sB, b2.id, { status: 'removed' })).status).toBe(200);
  });

  it('two admins removing each other at the same moment: exactly one wins, an admin always remains (repeated)', async () => {
    const outcomes: string[] = [];
    for (let round = 0; round < 10; round++) {
      const T = await fresh();
      const a = await caller(T.tenantId, [...ADMIN, 'locations.view'], `race-a${round}`);
      const b = await caller(T.tenantId, [...ADMIN, 'locations.view'], `race-b${round}`);
      expect(await tenantAdmins(T.tenantId)).toBe(2);
      const [eB, eA] = [await etagOf(a.who, b.id), await etagOf(b.who, a.id)];
      const [x, y] = await Promise.all([
        send(a.who, b.id, { status: 'removed' }, eB),
        send(b.who, a.id, { status: 'removed' }, eA),
      ]);
      const codes = [x.status, y.status].sort();
      outcomes.push(`${round}:${codes.join('/')}`);
      // the loser is refused (400 last_admin, or 401 when the winner already ended its session, or 403)
      expect(
        codes.filter((s) => s === 200),
        `round ${round}: ${codes}`,
      ).toHaveLength(1);
      expect([x.status, y.status].filter((s) => s !== 200).every((s) => [400, 401, 403].includes(s))).toBe(
        true,
      );
      expect(await tenantAdmins(T.tenantId), `round ${round}: ${codes}`).toBeGreaterThanOrEqual(1);
    }
    expect(outcomes).toHaveLength(10);
  });
});

describe('(c) removing a member voids its unused invites', () => {
  it('after removal the member’s unused invite is voided (and cannot be revived by reactivation); another member’s invite is untouched', async () => {
    const T = await fresh();
    const boss = await caller(T.tenantId, [...ADMIN, 'locations.view'], 'inviter');
    const linkOf = async (to: string) => {
      for (let i = 0; i < 50 && !mail.invites.some((m) => m.to === to); i++)
        await new Promise((r) => setTimeout(r, 20));
      const sent = mail.invites.filter((m) => m.to === to).at(-1);
      if (!sent) throw new Error('no invite mail');
      return sent.link.split('#')[1] as string;
    };
    const invite = async (email: string) => {
      addresses.push(email);
      const { membershipId } = await createInviteService({
        db: t.db,
        clock,
        mailer: mail,
        keys,
        appOrigin: 'https://app.example.invalid',
      }).invite({ tenantId: T.tenantId, email, invitedBy: boss.id, correlationId: uuidv7() });
      return { id: membershipId, token: await linkOf(email) };
    };
    const leaver = await invite(`leaver-${++seq}@example.invalid`);
    const stayer = await invite(`stayer-${++seq}@example.invalid`);
    const invites = (membershipId: string) =>
      t.db.withTenant(
        T.tenantId,
        async (tx) =>
          (
            await sql<{ used_at: Date | null; voided_at: Date | null }>`
            select used_at, voided_at from iam.membership_invite where membership_id = ${membershipId}`.execute(
              tx.db,
            )
          ).rows,
      );
    expect((await invites(leaver.id)).map((r) => r.voided_at)).toEqual([null]); // an unused, live invite

    expect((await patch(boss.who, leaver.id, { status: 'removed' })).status).toBe(200);

    const after = await invites(leaver.id);
    expect(after).toHaveLength(1);
    expect(after[0]?.voided_at, 'the removed member’s unused invite must be voided').not.toBeNull();
    expect(after[0]?.used_at).toBeNull();
    expect((await invites(stayer.id)).map((r) => r.voided_at)).toEqual([null]); // only the removed member's

    // reactivation does not bring the old link back
    expect((await patch(boss.who, leaver.id, { status: 'active' })).status).toBe(200);
    const redeem = (token: string) =>
      t.db.withTenant(T.tenantId, (tx) =>
        redeemInvite(tx, { token, now: api.clock.now(), correlationId: uuidv7() }),
      );
    expect(await redeem(leaver.token), 'the old link of a reactivated member must not work').toBeNull();
    // control: another member's untouched link still works, so the null above is not a broken link format
    expect((await redeem(stayer.token))?.membershipId).toBe(stayer.id);
  });
});

describe('(d) one undecryptable stored e-mail', () => {
  it('turns that member’s email into null in GET /v1/members; the list still answers 200 and everyone else keeps their address', async () => {
    const T = await fresh();
    const boss = await caller(T.tenantId, [...ADMIN, 'locations.view'], 'lister');
    const good = await bare(T.tenantId, 'good-address');
    const bad = await bare(T.tenantId, 'bad-address');
    const other = await fresh();
    const otherPerson = await caller(other.tenantId, [...ADMIN, 'locations.view'], 'other-tenant');

    const before = await listAll(boss.who);
    expect(before.find((m) => m.id === bad.id)?.email).toBe(bad.email); // readable before

    // one row of iam.identity_email gets bytes the key cannot authenticate (the app role may not update it)
    const raw = await t.raw('postgres');
    const hit = await raw.query(
      `update iam.identity_email set email_ciphertext = decode(repeat('ab', 64), 'hex')
        where identity_id = (select identity_id from iam.membership where id = $1) returning identity_id`,
      [bad.id],
    );
    expect(hit.rowCount).toBe(1);

    const res = await read(boss.who, '/v1/members?limit=100');
    expect(res.status, 'one corrupt address must not turn the whole list into a 500').toBe(200);
    const page = await res.json();
    validate('MemberPage', page);
    const byId = new Map((page.data as Member[]).map((m) => [m.id, m]));
    expect(byId.get(bad.id)?.email).toBeNull();
    expect(byId.get(bad.id)?.status).toBe('active'); // the member is still listed
    expect(byId.get(good.id)?.email).toBe(good.email);
    expect(byId.get(boss.id)?.email).toBe(boss.email);
    // another tenant's list is unaffected
    expect((await listAll(otherPerson.who)).find((m) => m.id === otherPerson.id)?.email).toBe(
      otherPerson.email,
    );
    // the failure does not leak the stored bytes or an address into a log line
    expect(logs.join('\n').toLowerCase()).not.toContain('@example.invalid');
  });
});

describe('(e) the escalation audit row names the target Membership', () => {
  it('a role the caller may not give: 403, the audit row has entity_type membership and entity_id = the target, and no e-mail', async () => {
    const T = await fresh();
    const big = await mkRole(T.tenantId, 'Finance lead', ['reports.view', 'export.run']);
    const boss = await caller(T.tenantId, [...ADMIN, 'reports.view', 'locations.view'], 'granter');
    const target = await bare(T.tenantId, 'grantee');
    const before = (await denials(T.tenantId, boss.id)).length;

    await forbidden(await patch(boss.who, target.id, { role_assignments: [tenantRole(big)] }));

    expect(await assignmentRows(T.tenantId, target.id)).toEqual([]);
    const rows = await denials(T.tenantId, boss.id);
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)).toMatchObject({ actor_id: boss.id, entity_type: 'membership', entity_id: target.id });
    expect(JSON.stringify(rows)).toContain('export.run');
    expect(JSON.stringify(rows)).not.toContain(target.email);
    expect(JSON.stringify(rows)).not.toContain(boss.email);
    // the CSRF-protected cookie path was used (a write with the session's token), so this is the real route
    expect(csrfOf(boss.cookie).length).toBeGreaterThan(0);
  });
});
