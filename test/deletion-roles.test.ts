// M15-DEL3 (PADR-107 point 10, PADR-040/096): custom roles (create, edit, delete, move and delete) and cancelling a pending
// invite. What can hurt: an admin giving or taking more than they hold (the escalation rule and its mirror, on every change
// and on every holder a move touches), the tenant losing its last admin, the locked system role, another tenant's role
// (404), and a cancelled invite link that still signs someone in. Real PostgreSQL 18; synthetic data only.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { redeemInvite } from '../src/platform/identity/invite.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { type ApiHarness, makeServiceClient, makeSession, startApi, withSession } from './support/api.ts';
import { type Lab, startLab, type World, world } from './support/workflow-lead.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let lab: Lab;
let api: ApiHarness;

beforeAll(async () => {
  lab = await startLab();
  api = await startApi(lab.t.db, lab.clock, {
    registry: lab.api.registry,
    permissions: buildPermissionCatalogue(),
  });
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await lab?.dispose();
});

const ADMIN = ['roles.manage', 'roles.assign', 'members.manage', 'inquiries.view'];

async function sessionOf(w: World, permissions: string[]): Promise<{ cookie: string; id: string }> {
  const m = await w.member([]);
  return {
    cookie: await makeSession(lab.t.db, w.tenant.tenantId, m.id, lab.clock.now(), permissions),
    id: m.id,
  };
}

async function send(
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const headers = {
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    ...extra,
  };
  const res = await fetch(`${api.base}${path}`, {
    method,
    ...(cookie.startsWith('Bearer ')
      ? { headers: { ...headers, authorization: cookie } }
      : withSession(cookie, headers)),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, etag: res.headers.get('etag'), body: (text ? JSON.parse(text) : {}) as Json };
}
const one = async (sqlText: string, args: unknown[]) => (await lab.root.query(sqlText, args)).rows[0] as Json;

async function addRole(w: World, name: string, permissions: string[]): Promise<string> {
  const id = (
    await one('insert into iam.role (tenant_id, name) values ($1, $2) returning id', [
      w.tenant.tenantId,
      name,
    ])
  ).id as string;
  for (const p of permissions)
    await lab.root.query(
      'insert into iam.role_permission (tenant_id, role_id, permission) values ($1, $2, $3)',
      [w.tenant.tenantId, id, p],
    );
  return id;
}
const give = (w: World, roleId: string, membershipId: string) =>
  lab.root.query(
    `insert into iam.role_assignment (tenant_id, role_id, membership_id, scope_type) values ($1, $2, $3, 'tenant')`,
    [w.tenant.tenantId, roleId, membershipId],
  );
const permsOf = async (roleId: string) =>
  (
    await lab.root.query('select permission from iam.role_permission where role_id = $1 order by 1', [roleId])
  ).rows.map((r) => r.permission as string);
const etagOf = async (cookie: string, roleId: string) =>
  ((await send(cookie, 'GET', '/v1/roles')).body.data as { id: string; etag: string }[]).find(
    (r) => r.id === roleId,
  )?.etag as string;

describe('custom roles', () => {
  it('create and edit: never more than the caller holds; the system role is built in; If-Match is required', async () => {
    const w = await world(lab, 'role-edit', { fields: false });
    const admin = await sessionOf(w, ADMIN);
    const viewer = await sessionOf(w, ['inquiries.view']);
    expect((await send(viewer.cookie, 'POST', '/v1/roles', { name: 'Desk', permissions: [] })).status).toBe(
      403,
    );
    const made = await send(admin.cookie, 'POST', '/v1/roles', {
      name: 'Desk',
      permissions: ['inquiries.view'],
    });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    // a permission the caller does not hold: refused and audited, nothing made
    const wider = await send(admin.cookie, 'POST', '/v1/roles', {
      name: 'Wider',
      permissions: ['contacts.manage'],
    });
    expect(wider.status).toBe(403);
    expect(
      await one(`select count(*)::int as n from iam.role where name = 'Wider' and tenant_id = $1`, [
        w.tenant.tenantId,
      ]),
    ).toEqual({ n: 0 });
    expect((await send(admin.cookie, 'PATCH', `/v1/roles/${id}`, { name: 'Front desk' })).status).toBe(428);
    const tag = await etagOf(admin.cookie, id);
    const up = await send(
      admin.cookie,
      'PATCH',
      `/v1/roles/${id}`,
      { permissions: ['inquiries.view', 'contacts.manage'] },
      {
        'if-match': `"${tag}"`,
      },
    );
    expect(up.status).toBe(403);
    expect(await permsOf(id)).toEqual(['inquiries.view']);
    const ok = await send(
      admin.cookie,
      'PATCH',
      `/v1/roles/${id}`,
      { name: 'Front desk', permissions: [] },
      {
        'if-match': `"${tag}"`,
      },
    );
    expect(ok.status).toBe(200);
    expect(ok.body.name).toBe('Front desk');
    expect(await permsOf(id)).toEqual([]);
    const denied = await one(
      `select count(*)::int as n from platform.audit_log where action = 'access.escalation_denied' and actor_id = $1`,
      [admin.id],
    );
    expect(denied.n).toBeGreaterThanOrEqual(2);

    let system = (
      await one('select id from iam.role where is_system and tenant_id = $1', [w.tenant.tenantId])
    )?.id;
    if (!system)
      system = (
        await one(
          `insert into iam.role (tenant_id, name, is_system) values ($1, 'Tenant admin', true) returning id`,
          [w.tenant.tenantId],
        )
      ).id;
    expect((await send(admin.cookie, 'DELETE', `/v1/roles/${system}`)).body.code).toBe('built_in');
    expect(
      (await send(admin.cookie, 'PATCH', `/v1/roles/${system}`, { name: 'x' }, { 'if-match': '"x"' })).body
        .code,
    ).toBe('built_in');
  });

  it('delete: unused is erased; held answers 409 with counts; move and delete passes the escalation rule; another tenant’s role is 404', async () => {
    const w = await world(lab, 'role-del', { fields: false });
    const b = await world(lab, 'role-del-b', { fields: false });
    const admin = await sessionOf(w, ADMIN);
    const spare = await addRole(w, 'Spare', ['inquiries.view']);
    expect((await send(admin.cookie, 'DELETE', `/v1/roles/${spare}`)).status).toBe(204);
    expect(
      await one('select count(*)::int as n from iam.role_permission where role_id = $1', [spare]),
    ).toEqual({ n: 0 });

    const from = await addRole(w, 'Old desk', ['inquiries.view']);
    const to = await addRole(w, 'New desk', ['inquiries.view']);
    const wide = await addRole(w, 'Wide', ['contacts.manage']);
    const holder = await w.member([]);
    await give(w, from, holder.id);
    const held = await send(admin.cookie, 'DELETE', `/v1/roles/${from}`);
    expect(held.status).toBe(409);
    expect(held.body.usage).toEqual([{ kind: 'members', count: 1, action: 'move' }]);
    expect(JSON.stringify(held.body)).not.toContain('Old desk');

    const other = await addRole(b, 'Theirs', []);
    expect((await send(admin.cookie, 'GET', `/v1/roles/${other}/usage`)).status).toBe(404);
    expect((await send(admin.cookie, 'DELETE', `/v1/roles/${other}`)).status).toBe(404);
    expect(
      (await send(admin.cookie, 'POST', `/v1/roles/${from}/move-and-delete`, { replacement_id: other }))
        .status,
    ).toBe(404);
    expect(
      (await send(admin.cookie, 'POST', `/v1/roles/${from}/move-and-delete`, { replacement_id: from })).body
        .code,
    ).toBe('target_invalid');
    // the replacement gives what the caller does not hold: 403, nothing moved
    expect(
      (await send(admin.cookie, 'POST', `/v1/roles/${from}/move-and-delete`, { replacement_id: wide }))
        .status,
    ).toBe(403);
    expect(
      await one('select role_id from iam.role_assignment where membership_id = $1', [holder.id]),
    ).toEqual({ role_id: from });

    const ok = await send(admin.cookie, 'POST', `/v1/roles/${from}/move-and-delete`, { replacement_id: to });
    expect(ok.status).toBe(200);
    expect(ok.body.moved).toEqual([{ kind: 'members', count: 1, action: 'move' }]);
    expect(
      await one('select role_id, scope_type from iam.role_assignment where membership_id = $1', [holder.id]),
    ).toEqual({
      role_id: to,
      scope_type: 'tenant',
    });
    expect(await one('select count(*)::int as n from iam.role where id = $1', [from])).toEqual({ n: 0 });
  });

  it('the last-admin guard: a change that leaves no staff admin answers 400 last_admin and changes nothing', async () => {
    const w = await world(lab, 'role-last', { fields: false });
    const adminRole = await addRole(w, 'Only admins', ['roles.manage', 'members.manage']);
    const onlyAdmin = await w.member([]);
    await give(w, adminRole, onlyAdmin.id);
    // a service client is never counted as an admin; given both rights here by the test set-up only
    await makeServiceClient(lab.t.db, w.tenant.tenantId, 'svc-roles-last', [
      'roles.manage',
      'members.manage',
    ]);
    const bearer = `Bearer ${await api.token({ tenantId: w.tenant.tenantId, clientId: 'svc-roles-last' })}`;
    const tag = await etagOf(bearer, adminRole);
    const r = await send(
      bearer,
      'PATCH',
      `/v1/roles/${adminRole}`,
      { permissions: ['roles.manage'] },
      { 'if-match': `"${tag}"` },
    );
    expect(r.status).toBe(400);
    expect(r.body.errors).toEqual([{ field: 'permissions', code: 'last_admin' }]);
    expect(await permsOf(adminRole)).toEqual(['members.manage', 'roles.manage']);
  });
});

/** a staff member with one invite (synthetic secret); `expiresInMs` below 0 makes it an expired one */
async function invite(x: World, expiresInMs = 86_400_000): Promise<{ id: string; token: string }> {
  const m = await x.member([]);
  const secret = randomBytes(32).toString('base64url');
  const now = lab.clock.now().getTime();
  await lab.root.query(
    `insert into iam.membership_invite (tenant_id, membership_id, token_hash, created_at, expires_at)
     values ($1, $2, $3, $4, $5)`,
    [
      x.tenant.tenantId,
      m.id,
      createHash('sha256').update(`invite:${secret}`).digest(),
      new Date(Math.min(now, now + expiresInMs) - 60_000),
      new Date(now + expiresInMs),
    ],
  );
  return { id: m.id, token: `i1.${x.tenant.tenantId}.${secret}` };
}

describe('cancelling a pending invite', () => {
  // M15-DEL-F: the member list says where an invite waits, with the cancel route's own test
  it('GET /v1/members: invite_pending is true only while an unused, unexpired invite waits', async () => {
    const w = await world(lab, 'inv-flag', { fields: false });
    const admin = await sessionOf(w, ADMIN);
    const waiting = await invite(w);
    const expired = await invite(w, -86_400_000);
    const none = await w.member([]);
    const flags = async () => {
      const res = await send(admin.cookie, 'GET', '/v1/members?limit=200');
      expect(res.status).toBe(200);
      return new Map((res.body.data as Json[]).map((m) => [m.id as string, m.invite_pending as boolean]));
    };
    const before = await flags();
    expect(before.get(waiting.id)).toBe(true);
    expect(before.get(expired.id)).toBe(false);
    expect(before.get(none.id)).toBe(false);
    expect(before.get(admin.id)).toBe(false);
    expect((await send(admin.cookie, 'DELETE', `/v1/memberships/invites/${waiting.id}`)).status).toBe(204);
    expect((await flags()).get(waiting.id)).toBe(false);
  });

  it('GET /v1/members: a caller without members.manage gets 403; another tenant never lists the waiting invite', async () => {
    const w = await world(lab, 'inv-flag-iso', { fields: false });
    const b = await world(lab, 'inv-flag-iso-b', { fields: false });
    const plain = await sessionOf(w, ['inquiries.view']);
    const adminB = await sessionOf(b, ADMIN);
    const waiting = await invite(w);
    expect((await send(plain.cookie, 'GET', '/v1/members')).status).toBe(403);
    const listB = await send(adminB.cookie, 'GET', '/v1/members?limit=200');
    expect(listB.status).toBe(200);
    expect((listB.body.data as Json[]).length).toBeGreaterThan(0);
    expect((listB.body.data as Json[]).map((m) => m.id)).not.toContain(waiting.id);
  });

  it('erases the invite (the link answers like an unknown one) and removes the person who never joined; others get 403 or 404', async () => {
    const w = await world(lab, 'inv-cancel', { fields: false });
    const b = await world(lab, 'inv-cancel-b', { fields: false });
    const admin = await sessionOf(w, ADMIN);
    const plain = await sessionOf(w, ['inquiries.view']);
    const mine = await invite(w);
    const theirs = await invite(b);
    expect((await send(plain.cookie, 'DELETE', `/v1/memberships/invites/${mine.id}`)).status).toBe(403);
    expect((await send(admin.cookie, 'DELETE', `/v1/memberships/invites/${theirs.id}`)).status).toBe(404);
    expect((await send(admin.cookie, 'DELETE', `/v1/memberships/invites/${mine.id}`)).status).toBe(204);
    expect(
      await one('select count(*)::int as n from iam.membership_invite where membership_id = $1', [mine.id]),
    ).toEqual({
      n: 0,
    });
    expect((await one('select status from iam.membership where id = $1', [mine.id])).status).toBe('removed');
    const redeem = (token: string, tenantId: string) =>
      lab.t.db.withTenant(tenantId, (tx) =>
        redeemInvite(tx, { token, now: lab.clock.now(), correlationId: uuidv7() }),
      );
    const unknown = `i1.${w.tenant.tenantId}.${randomBytes(32).toString('base64url')}`;
    expect(await redeem(mine.token, w.tenant.tenantId)).toEqual(await redeem(unknown, w.tenant.tenantId));
    expect(await redeem(mine.token, w.tenant.tenantId)).toBeNull();
    // the other tenant's link still works
    expect(await redeem(theirs.token, b.tenant.tenantId)).not.toBeNull();
    // nothing pending any more: 404; the audit row holds no address
    expect((await send(admin.cookie, 'DELETE', `/v1/memberships/invites/${mine.id}`)).status).toBe(404);
    const audit = await one(
      `select data from platform.audit_log where action = 'membership.invite_cancelled' and entity_id = $1`,
      [mine.id],
    );
    expect(JSON.stringify(audit.data)).not.toContain('@');
  });
});
