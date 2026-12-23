// M10-02: operator access requests (PADR-023) - a platform operator asks for access to ONE tenant, a tenant admin approves
// or denies, the access ends by itself (2 h default, 8 h hard cap) or when the admin revokes it. Written from the task's
// criteria and the approved plan (.orchestration/M10-02/03-plan.md, rev 3) BEFORE the code exists.
//
// The interface these tests assume (the plan fixes the rules, not every name; a name that must change is changed here
// with a reason in the builder's note):
//   - `requestOperatorAccess(db, { tenantId, identityId, reasonCode, ticketCode, requestedMinutes? })` -> `{ id }`, exported
//     from src/platform/identity/index.ts. It is the ONLY way to make a request (no HTTP route: the ops tool calls it).
//     requestedMinutes defaults to 120; above 480 (or below 1) it THROWS and stores nothing.
//   - GET  /v1/operator-access-requests                 -> 200 { data: [{ id, status, reason_code, ticket_code,
//                                                          requested_minutes, membership_id|null, decided_by|null,
//                                                          decided_at|null, expires_at|null, revoked_at|null }] }
//   - POST /v1/operator-access-requests/{id}/approve | /deny | /revoke  -> 200 the request (no body needed)
//     all four need `operator_access.manage` (platform catalogue); the three writes need CSRF + Idempotency-Key.
//     A request that is already decided (denied, revoked, past expires_at, or lost a race) answers 409.
//   - approval creates (or revives) an operator Membership (kind 'operator', expires_at = decided_at + requested_minutes)
//     whose grants are the fixed "Support (read-only)" list: `.view` codes only, minus retention_hold.view, revenue.view,
//     sensitive_data.view, health_data.view and clinical_record.view (owner decision b).
//   - a new Problem code for the 409 trips the oasdiff gate in GitHub CI (the owner approves that line).
// Synthetic data only: invented addresses on example.com / .invalid.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import * as identity from '../src/platform/identity/index.ts';
import { loadGrants, platformPermissions } from '../src/platform/policy/index.ts';
import { type ApiHarness, csrfOf, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { addStaffMember, testKeys } from './support/identity.ts';
import { makeCookieSecondFactorFresh, setStamp } from './support/second-factor.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const BASE = '/v1/operator-access-requests';
const MIN = 60_000;
const HOUR = 60 * MIN;
const NEVER = '0194c1de-0000-7000-8000-000000000000'; // a well-formed id nobody has
const EXCLUDED = [
  'retention_hold.view',
  'revenue.view',
  'sensitive_data.view',
  'health_data.view',
  'clinical_record.view',
];
/** a tenant admin: every platform permission plus the new one, tenant-wide (provisioning grants no role; tests grant directly) */
const ADMIN_PERMS = [
  ...new Set([
    ...platformPermissions()
      .list()
      .map((d) => d.key),
    'operator_access.manage',
  ]),
];

const clock = new TestClock('2026-12-14T08:00:00Z');
let t: TestDb;
let api: ApiHarness;
let seq = 0;
const newTenant = (country: 'AE' | 'IN' = 'AE') => makeTenant(t.db, `Operator access ${++seq}`, country);

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, {
    // a probe that needs one health-tier permission, so "operator gets 403" is about the permission and not a missing route
    configure: (server) => {
      for (const perm of ['health_data.view', 'clinical_record.view', 'sensitive_data.view']) {
        server.app.get(`/v1/_probe/${perm.replace('.', '-')}`, async (req) =>
          server.pipeline.run(req, async ({ access }) => {
            await access.require(perm);
            return { ok: true };
          }),
        );
      }
    },
  });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---------- helpers ----------

const requestFn = () => {
  const fn = (identity as Record<string, unknown>).requestOperatorAccess as
    | ((db: unknown, input: Record<string, unknown>) => Promise<{ id: string }>)
    | undefined;
  if (typeof fn !== 'function')
    throw new Error(
      'requestOperatorAccess is not exported from src/platform/identity/index.ts (M10-02 plan)',
    );
  return fn;
};

async function newOperatorIdentity(): Promise<string> {
  return t.db.withPlatform(async ({ db }) => {
    const row = await db
      .insertInto('iam.identity')
      .values({
        issuer: 'https://ops.example.invalid/realms/support',
        subject: `operator-${crypto.randomUUID()}`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
}

/** an operator's request, through the ops-tool function */
async function ask(
  tenant: Tenant,
  o: { identityId?: string; minutes?: number; reason?: string; ticket?: string } = {},
) {
  const identityId = o.identityId ?? (await newOperatorIdentity());
  const r = await requestFn()(t.db, {
    tenantId: tenant.tenantId,
    identityId,
    reasonCode: o.reason ?? 'support_ticket',
    ticketCode: o.ticket ?? `TKT-${1000 + ++seq}`,
    ...(o.minutes === undefined ? {} : { requestedMinutes: o.minutes }),
  });
  return { id: r.id, identityId };
}

const adminCookie = (tenant: Tenant, perms: string[] = ADMIN_PERMS) =>
  makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, clock.now(), perms);
// M10-04b: an operator session is gated unconditionally (it needs a second-factor stamp on the session, whatever the tenant's
// sign-in policy says). These tests are about the Membership's end and its grants, not the gate, so the session is stamped.
const operatorCookie = async (tenant: Tenant, membershipId: string, extra: string[] = []) => {
  const cookie = await makeSession(t.db, tenant.tenantId, membershipId, clock.now(), extra);
  await setStamp(t, cookie, clock.now());
  return cookie;
};

const call = (
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fetch(`${api.base}${path}`, {
    method,
    headers: {
      cookie: `__Host-crm_session=${cookie}`,
      'x-csrf-token': csrfOf(cookie),
      ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
// M10-04 (PADR-091): approving needs an active second factor and a stamp under 10 minutes old on the calling session.
// Every approval below is about something else, so the caller is given the factor (stamped at the platform clock, which
// several tests move) right before it approves; deny and revoke are not gated and get nothing.
const act = async (cookie: string, id: string, verb: 'approve' | 'deny' | 'revoke') => {
  if (verb === 'approve') await makeCookieSecondFactorFresh(t, cookie, clock.now());
  return call(cookie, 'POST', `${BASE}/${id}/${verb}`);
};
const list = async (cookie: string): Promise<Json[]> => {
  const res = await call(cookie, 'GET', BASE);
  expect(res.status).toBe(200);
  return (await res.json()).data;
};

const rowOf = (tenant: Tenant, id: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('iam.operator_access_request' as never)
      .selectAll()
      .where('id' as never, '=', id as never)
      .executeTakeFirst(),
  ) as Promise<Json | undefined>;
const membershipOf = (tenant: Tenant, id: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db.selectFrom('iam.membership').selectAll().where('id', '=', id).executeTakeFirst(),
  ) as Promise<Json | undefined>;
const auditOf = (tenant: Tenant, action: string, entityId: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('platform.audit_log')
      .selectAll()
      .where('action', '=', action)
      .where('entity_id', '=', entityId)
      .execute(),
  ) as Promise<Json[]>;
const problem = async (res: Response) => {
  const b = (await res.json()) as Json;
  return { status: res.status, code: b.code, title: b.title };
};

/** requested, approved by the tenant admin: returns what the tests need next */
async function approved(tenant: Tenant, o: { minutes?: number; identityId?: string } = {}) {
  const req = await ask(tenant, o);
  const admin = await adminCookie(tenant);
  const res = await act(admin, req.id, 'approve');
  expect(res.status, 'approve').toBe(200);
  const row = await rowOf(tenant, req.id);
  return { ...req, admin, membershipId: row?.membership_id as string, row };
}

// ---------- the request step (ops-tool function, no HTTP route) ----------

describe('the request step', () => {
  it('requestOperatorAccess stores a pending request; pending rows have no decision, expiry or Membership; the default is 120 minutes', async () => {
    const A = await newTenant();
    const { id } = await ask(A);
    const row = await rowOf(A, id);
    expect(row).toMatchObject({ status: 'pending', requested_minutes: 120 });
    expect(row?.decided_at).toBeNull();
    expect(row?.expires_at).toBeNull();
    expect(row?.membership_id).toBeNull();
    expect(row?.decided_by).toBeNull();
    const audit = await auditOf(A, 'operator_access.requested', id);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor_type).toBe('operator');
  });

  it('an approved request has decision time, expiry and Membership all set', async () => {
    const A = await newTenant();
    const a = await approved(A);
    expect(a.row?.status).toBe('approved');
    expect(a.row?.decided_at).not.toBeNull();
    expect(a.row?.expires_at).not.toBeNull();
    expect(a.row?.membership_id).toBe(a.membershipId);
    expect(a.row?.decided_by).toBe(A.adminMembershipId);
  });

  it('8h cap: requestedMinutes above 480 is REFUSED, not clamped, and nothing is stored (480 is allowed)', async () => {
    const A = await newTenant();
    const fn = requestFn(); // a missing function must fail the test for that reason, not pass as "refused"
    const before = (await list(await adminCookie(A))).length;
    for (const minutes of [481, 1000, 0, -5]) {
      await expect(
        fn(t.db, {
          tenantId: A.tenantId,
          identityId: await newOperatorIdentity(),
          reasonCode: 'support_ticket',
          ticketCode: 'TKT-1',
          requestedMinutes: minutes,
        }),
        String(minutes),
      ).rejects.toThrow();
    }
    expect((await list(await adminCookie(A))).length).toBe(before);
    const ok = await ask(A, { minutes: 480 });
    expect((await rowOf(A, ok.id))?.requested_minutes).toBe(480);
  });

  it('8h cap, server side: the table itself refuses 481 minutes and an expiry more than 8 hours after the decision', async () => {
    const A = await newTenant();
    const a = await approved(A, { minutes: 480 });
    const pg = await t.raw('postgres');
    const code = async (sql: string, params: unknown[]) => {
      try {
        await pg.query(sql, params);
        return 'ok';
      } catch (e) {
        return (e as { code?: string }).code;
      }
    };
    expect(
      await code(
        `insert into iam.operator_access_request (tenant_id, requested_by, reason_code, ticket_code, requested_minutes, status) values ($1, $2, 'support_ticket', 'TKT-9', 481, 'pending')`,
        [A.tenantId, a.identityId],
      ),
    ).toBe('23514');
    expect(
      await code(
        `update iam.operator_access_request set expires_at = decided_at + interval '9 hours' where id = $1`,
        [a.id],
      ),
    ).toBe('23514');
    expect(
      await code(`update iam.operator_access_request set expires_at = decided_at where id = $1`, [a.id]),
    ).toBe('23514'); // the end is after the decision
    expect(
      await code(
        `update iam.operator_access_request set expires_at = decided_at + interval '8 hours' where id = $1`,
        [a.id],
      ),
    ).toBe('ok');
  });

  it('an operator-kind Membership without an end date is refused by the table (mutation: with one it is accepted)', async () => {
    const A = await newTenant();
    const pg = await t.raw('postgres');
    const identityId = await newOperatorIdentity();
    await expect(
      pg.query(`insert into iam.membership (tenant_id, identity_id, kind) values ($1, $2, 'operator')`, [
        A.tenantId,
        identityId,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    await pg.query(
      `insert into iam.membership (tenant_id, identity_id, kind, expires_at) values ($1, $2, 'operator', now() + interval '1 hour')`,
      [A.tenantId, identityId],
    );
  });

  it('there is no HTTP route for the request step: POST on the collection is not found, while the list exists', async () => {
    const A = await newTenant();
    const cookie = await adminCookie(A);
    expect((await call(cookie, 'GET', BASE)).status).toBe(200);
    const res = await call(cookie, 'POST', BASE, { reason_code: 'support_ticket', ticket_code: 'TKT-1' });
    expect([404, 405]).toContain(res.status);
  });
});

// ---------- permission ----------

describe('the permission', () => {
  it('operator_access.manage is in the platform catalogue (so the Tenant admin role picks it up)', () => {
    expect(platformPermissions().has('operator_access.manage')).toBe(true);
  });

  it('a signed-in member without operator_access.manage is refused 403 on all four routes and nothing changes', async () => {
    const A = await newTenant();
    const req = await ask(A);
    const plain = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: 'plain@example.com',
    });
    const cookie = await makeSession(t.db, A.tenantId, plain.membershipId, clock.now(), [
      'locations.view',
      'members.manage',
      'roles.manage',
      'security.manage',
    ]);
    expect((await call(cookie, 'GET', BASE)).status).toBe(403);
    for (const verb of ['approve', 'deny', 'revoke'] as const) {
      const res = await act(cookie, req.id, verb);
      expect(res.status, verb).toBe(403);
      expect((await problem(res)).code).toBe('forbidden');
    }
    expect((await rowOf(A, req.id))?.status).toBe('pending');
  });

  it('an unauthenticated call is the plain 401', async () => {
    expect((await fetch(`${api.base}${BASE}`)).status).toBe(401);
  });

  it('escalation: an approver who lacks a Support-template permission tenant-wide is refused 403 and nothing is created', async () => {
    const A = await newTenant();
    const req = await ask(A);
    // may approve operator access, but does not hold reports.view / changes.view / workflows.view ...
    const cookie = await adminCookie(A, ['operator_access.manage', 'locations.view']);
    const res = await act(cookie, req.id, 'approve');
    expect(res.status).toBe(403);
    const row = await rowOf(A, req.id);
    expect(row?.status).toBe('pending');
    expect(row?.membership_id).toBeNull();
    // mutation: the full admin approves the same request
    expect((await act(await adminCookie(A), req.id, 'approve')).status).toBe(200);
  });
});

// ---------- approve, deny, revoke, expiry ----------

describe('approve, deny, revoke and expiry', () => {
  it('approval sets the expiry from the platform clock (default 2 h, 90 min when asked) and creates an active operator Membership', async () => {
    const A = await newTenant();
    const now = clock.now().getTime();
    const d = await approved(A);
    expect(new Date(d.row?.decided_at).getTime()).toBe(now);
    expect(new Date(d.row?.expires_at).getTime()).toBe(now + 120 * MIN);
    const m = await membershipOf(A, d.membershipId);
    expect(m).toMatchObject({ kind: 'operator', status: 'active', identity_id: d.identityId });
    expect(new Date(m?.expires_at).getTime()).toBe(now + 120 * MIN);
    const short = await approved(A, { minutes: 90 });
    expect(new Date(short.row?.expires_at).getTime()).toBe(clock.now().getTime() + 90 * MIN);
    const long = await approved(A, { minutes: 480 });
    expect(new Date(long.row?.expires_at).getTime() - new Date(long.row?.decided_at).getTime()).toBe(
      8 * HOUR,
    );
  });

  it('a denied request creates no Membership and is final: approve, revoke and deny again all answer 409', async () => {
    const A = await newTenant();
    const req = await ask(A);
    const admin = await adminCookie(A);
    expect((await act(admin, req.id, 'deny')).status).toBe(200);
    const row = await rowOf(A, req.id);
    expect(row).toMatchObject({ status: 'denied', membership_id: null });
    expect(row?.decided_by).toBe(A.adminMembershipId);
    for (const verb of ['approve', 'revoke', 'deny'] as const) {
      const res = await act(admin, req.id, verb);
      expect(res.status, verb).toBe(409);
    }
    expect((await rowOf(A, req.id))?.status).toBe('denied');
  });

  it('a decided request cannot be decided again: deny an approved one, approve a revoked one, revoke twice, revoke a pending one: all 409', async () => {
    const A = await newTenant();
    const d = await approved(A);
    expect((await act(d.admin, d.id, 'deny')).status).toBe(409);
    expect((await act(d.admin, d.id, 'approve')).status).toBe(409);
    expect((await membershipOf(A, d.membershipId))?.status).toBe('active'); // the failed calls changed nothing
    expect((await act(d.admin, d.id, 'revoke')).status).toBe(200);
    expect((await act(d.admin, d.id, 'revoke')).status).toBe(409);
    expect((await act(d.admin, d.id, 'approve')).status).toBe(409);
    const pending = await ask(A);
    expect((await act(d.admin, pending.id, 'revoke')).status).toBe(409);
    expect((await rowOf(A, pending.id))?.status).toBe('pending');
  });

  it('a request past its expiry cannot be approved again or revoked: 409 (expiry is derived, there is no expired row)', async () => {
    const A = await newTenant();
    const d = await approved(A, { minutes: 30 });
    clock.advance(31 * MIN);
    const admin = await adminCookie(A);
    expect((await act(admin, d.id, 'approve')).status).toBe(409);
    expect((await act(admin, d.id, 'revoke')).status).toBe(409);
    expect((await auditOf(A, 'operator_access.expired', d.id)).length).toBe(0);
    const row = (await list(admin)).find((r) => r.id === d.id);
    expect(new Date(row.expires_at).getTime()).toBeLessThan(clock.now().getTime());
  });

  it('revoke ends the Membership and its live sessions at once (end_reason revoked), and the old cookie stops working', async () => {
    const A = await newTenant();
    const d = await approved(A);
    const op = await operatorCookie(A, d.membershipId);
    expect((await call(op, 'GET', '/v1/locations')).status).toBe(200); // live before the revoke
    const at = clock.now();
    expect((await act(d.admin, d.id, 'revoke')).status).toBe(200);
    const row = await rowOf(A, d.id);
    expect(row?.status).toBe('revoked');
    expect(new Date(row?.revoked_at).getTime()).toBe(at.getTime());
    const m = await membershipOf(A, d.membershipId);
    expect(m).toMatchObject({ status: 'removed' });
    expect(new Date(m?.removed_at).getTime()).toBe(at.getTime());
    const sessions = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('iam.session')
        .select(['ended_at', 'end_reason'])
        .where('membership_id', '=', d.membershipId)
        .execute(),
    );
    expect(sessions.length).toBeGreaterThan(0);
    for (const s of sessions) expect(s).toMatchObject({ end_reason: 'revoked' });
    expect((await call(op, 'GET', '/v1/locations')).status).toBe(401);
  });

  const requestCount = (tenant: Tenant) =>
    t.db.withTenant(tenant.tenantId, ({ db }) =>
      db
        .selectFrom('iam.operator_access_request' as never)
        .select('id' as never)
        .execute(),
    ) as Promise<unknown[]>;
  const issuerOf = (identityId: string) =>
    t.db.withPlatform(async ({ db }) => {
      const row = await db
        .selectFrom('iam.identity')
        .select('issuer')
        .where('id', '=', identityId)
        .executeTakeFirstOrThrow();
      return row.issuer;
    });

  it('the operator-issuer allow-list: a staff identity and an identity from an unlisted issuer cannot even ask (refused at the request step, no row stored); a listed operator can', async () => {
    const A = await newTenant();
    const fn = requestFn();
    const staff = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: 'nurse@example.com',
    });
    const outsider = await t.db.withPlatform(async ({ db }) => {
      const row = await db
        .insertInto('iam.identity')
        .values({
          issuer: 'https://idp.example.invalid/realms/other',
          subject: `other-${crypto.randomUUID()}`,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    const before = (await requestCount(A)).length;
    for (const [who, identityId] of [
      ['staff identity', staff.identityId],
      ['identity from an unlisted issuer', outsider],
    ] as const) {
      await expect(
        fn(t.db, {
          tenantId: A.tenantId,
          identityId,
          reasonCode: 'support_ticket',
          ticketCode: 'OPS-1001',
        }),
        who,
      ).rejects.toThrow();
    }
    expect((await requestCount(A)).length).toBe(before);
    expect((await membershipOf(A, staff.membershipId))?.kind).toBe('staff');
    // control: an identity from the operator issuer is accepted, so the refusals above are about the issuer
    const ok = await ask(A);
    expect((await rowOf(A, ok.id))?.status).toBe('pending');
  });

  it('joinOperator, second safeguard: even if a staff identity got a request past the allow-list, approving it is refused and nothing changes', async () => {
    const A = await newTenant();
    const staff = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: 'nurse2@example.com',
    });
    // the list is widened on purpose for this one call, to reach the approval-time check
    const req = await requestFn()(t.db, {
      tenantId: A.tenantId,
      identityId: staff.identityId,
      reasonCode: 'support_ticket',
      ticketCode: 'OPS-1002',
      operatorIssuers: [await issuerOf(staff.identityId)],
    });
    const res = await act(await adminCookie(A), req.id, 'approve');
    expect([409, 422]).toContain(res.status);
    expect((await membershipOf(A, staff.membershipId))?.kind).toBe('staff');
    expect((await rowOf(A, req.id))?.status).toBe('pending');
  });

  it('joinOperator: a second approval while the first access is still live answers 409 and leaves the first untouched', async () => {
    const A = await newTenant();
    const first = await approved(A);
    const again = await ask(A, { identityId: first.identityId });
    const res = await act(first.admin, again.id, 'approve');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'operator_access_conflict' });
    const m = await membershipOf(A, first.membershipId);
    expect(new Date(m?.expires_at).getTime()).toBe(new Date(first.row?.expires_at).getTime());
  });

  it('joinOperator: after expiry or a revoke the SAME Membership comes back with a new end date (unique per identity)', async () => {
    const A = await newTenant();
    // expired
    const one = await approved(A, { minutes: 15 });
    clock.advance(16 * MIN);
    const admin = await adminCookie(A);
    const second = await ask(A, { identityId: one.identityId, minutes: 60 });
    expect((await act(admin, second.id, 'approve')).status).toBe(200);
    const row2 = await rowOf(A, second.id);
    expect(row2?.membership_id).toBe(one.membershipId);
    const m = await membershipOf(A, one.membershipId);
    expect(m).toMatchObject({ kind: 'operator', status: 'active', removed_at: null });
    expect(new Date(m?.expires_at).getTime()).toBe(clock.now().getTime() + 60 * MIN);
    // revoked
    expect((await act(admin, second.id, 'revoke')).status).toBe(200);
    const third = await ask(A, { identityId: one.identityId, minutes: 45 });
    expect((await act(admin, third.id, 'approve')).status).toBe(200);
    const m3 = await membershipOf(A, one.membershipId);
    expect(m3).toMatchObject({ status: 'active', removed_at: null });
    expect(new Date(m3?.expires_at).getTime()).toBe(clock.now().getTime() + 45 * MIN);
    expect((await rowOf(A, third.id))?.membership_id).toBe(one.membershipId);
  });

  it('the access ends exactly at expires_at: live one millisecond before, refused 401 at the end', async () => {
    const A = await newTenant();
    const d = await approved(A, { minutes: 60 });
    clock.advance(60 * MIN - 1);
    const op = await operatorCookie(A, d.membershipId); // fresh, so only the Membership's own end can refuse it
    expect((await call(op, 'GET', '/v1/locations')).status).toBe(200);
    clock.advance(1);
    expect((await call(op, 'GET', '/v1/locations')).status).toBe(401);
  });
});

// ---------- concurrency ----------

describe('two simultaneous decisions on one request', () => {
  it('two approvals at the same moment: exactly one 200 and one 409, one Membership, one approved audit row (repeated)', async () => {
    const A = await newTenant();
    for (let round = 0; round < 8; round++) {
      const req = await ask(A);
      const [c1, c2] = await Promise.all([adminCookie(A), adminCookie(A)]);
      const [r1, r2] = await Promise.all([act(c1, req.id, 'approve'), act(c2, req.id, 'approve')]);
      expect([r1.status, r2.status].sort(), `round ${round}`).toEqual([200, 409]);
      const row = await rowOf(A, req.id);
      expect(row?.status).toBe('approved');
      const count = await t.db.withTenant(A.tenantId, ({ db }) =>
        db.selectFrom('iam.membership').select('id').where('identity_id', '=', req.identityId).execute(),
      );
      expect(count).toHaveLength(1);
      expect(await auditOf(A, 'operator_access.approved', req.id)).toHaveLength(1);
    }
  });

  it("an approval and a denial at the same moment: one wins, the other 409, and the stored state is the winner's (repeated)", async () => {
    const A = await newTenant();
    for (let round = 0; round < 6; round++) {
      const req = await ask(A);
      const [c1, c2] = await Promise.all([adminCookie(A), adminCookie(A)]);
      const [ra, rd] = await Promise.all([act(c1, req.id, 'approve'), act(c2, req.id, 'deny')]);
      expect([ra.status, rd.status].sort(), `round ${round}`).toEqual([200, 409]);
      const row = await rowOf(A, req.id);
      expect(row?.status).toBe(ra.status === 200 ? 'approved' : 'denied');
      expect(
        (await auditOf(A, 'operator_access.approved', req.id)).length +
          (await auditOf(A, 'operator_access.denied', req.id)).length,
      ).toBe(1);
    }
  });
});

// ---------- the list is the tenant's view (owner decision a) and the audit trail ----------

describe('visible to the tenant: the list and the audit rows', () => {
  it('GET shows open and past requests with status, decided_by, decided_at, expires_at and revoked_at', async () => {
    const A = await newTenant();
    const pending = await ask(A);
    const denied = await ask(A);
    const live = await approved(A);
    const revoked = await approved(A);
    const admin = await adminCookie(A);
    expect((await act(admin, denied.id, 'deny')).status).toBe(200);
    expect((await act(admin, revoked.id, 'revoke')).status).toBe(200);
    const rows = await list(admin);
    const by = (id: string) => rows.find((r) => r.id === id);
    expect(by(pending.id)).toMatchObject({
      status: 'pending',
      decided_by: null,
      decided_at: null,
      expires_at: null,
      revoked_at: null,
    });
    expect(by(denied.id)).toMatchObject({
      status: 'denied',
      decided_by: A.adminMembershipId,
      revoked_at: null,
    });
    expect(by(denied.id).decided_at).not.toBeNull();
    expect(by(live.id)).toMatchObject({
      status: 'approved',
      decided_by: A.adminMembershipId,
      revoked_at: null,
    });
    expect(by(live.id).expires_at).not.toBeNull();
    expect(by(revoked.id)).toMatchObject({ status: 'revoked', decided_by: A.adminMembershipId });
    expect(by(revoked.id).revoked_at).not.toBeNull();
    expect(by(live.id)).toMatchObject({ reason_code: 'support_ticket', requested_minutes: 120 });
  });

  it('approve, deny and revoke each write one audit row by the staff actor; the request writes one by the operator', async () => {
    const A = await newTenant();
    const d = await approved(A);
    const x = await ask(A);
    expect((await act(d.admin, x.id, 'deny')).status).toBe(200);
    expect((await act(d.admin, d.id, 'revoke')).status).toBe(200);
    for (const [action, id, actor] of [
      ['operator_access.requested', d.id, 'operator'],
      ['operator_access.approved', d.id, 'membership'],
      ['operator_access.revoked', d.id, 'membership'],
      ['operator_access.denied', x.id, 'membership'],
    ] as const) {
      const rows = await auditOf(A, action, id);
      expect(rows, action).toHaveLength(1);
      expect(rows[0]?.actor_type, action).toBe(actor);
      if (actor === 'membership') expect(rows[0]?.actor_id).toBe(A.adminMembershipId);
    }
  });
});

// ---------- isolation ----------

describe('isolation: the four routes', () => {
  it("GET lists only the caller's own tenant's requests, and each tenant sees its own (both non-empty)", async () => {
    const A = await newTenant('AE');
    const B = await newTenant('IN');
    const a = await ask(A);
    const b = await ask(B);
    const listA = (await list(await adminCookie(A))).map((r) => r.id);
    const listB = (await list(await adminCookie(B))).map((r) => r.id);
    expect(listA).toContain(a.id);
    expect(listB).toContain(b.id);
    expect(listA).not.toContain(b.id);
    expect(listB).not.toContain(a.id);
  });

  it("approve, deny and revoke on another tenant's request answer exactly like an unknown or malformed id (404), change nothing, and B can act on its own", async () => {
    const A = await newTenant('AE');
    const B = await newTenant('IN');
    const inA = await ask(A);
    const liveA = await approved(A);
    const cookieB = await adminCookie(B);
    for (const verb of ['approve', 'deny', 'revoke'] as const) {
      const foreign = await act(cookieB, inA.id, verb);
      const unknown = await act(cookieB, NEVER, verb);
      const malformed = await act(cookieB, 'not-a-uuid', verb);
      expect(foreign.status, verb).toBe(404);
      const foreignProblem = await problem(foreign); // a response body can be read once
      expect(foreignProblem).toEqual(await problem(unknown));
      expect(foreignProblem).toEqual(await problem(malformed));
    }
    const foreignLive = await act(cookieB, liveA.id, 'revoke');
    expect(foreignLive.status).toBe(404);
    expect((await rowOf(A, inA.id))?.status).toBe('pending');
    expect((await rowOf(A, liveA.id))?.status).toBe('approved');
    expect((await membershipOf(A, liveA.membershipId))?.status).toBe('active');
    // control: B can see and decide its own, so the 404s above are not "the routes see nothing"
    const ownB = await ask(B);
    expect((await act(cookieB, ownB.id, 'approve')).status).toBe(200);
    expect((await rowOf(B, ownB.id))?.status).toBe('approved');
  });

  it('a Membership of tenant A that signs in with tenant B in its cookie is refused 401 (the cookie names the tenant)', async () => {
    const A = await newTenant('AE');
    const B = await newTenant('IN');
    const d = await approved(A);
    const op = await operatorCookie(A, d.membershipId);
    const swapped = op.replace(A.tenantId, B.tenantId);
    expect((await call(op, 'GET', '/v1/locations')).status).toBe(200);
    expect((await call(swapped, 'GET', '/v1/locations')).status).toBe(401);
  });
});

describe('isolation triple against a dead operator Membership (expired, revoked)', () => {
  async function deadOperator(how: 'expired' | 'revoked') {
    const A = await newTenant('AE');
    const B = await newTenant('IN');
    const d = await approved(A, { minutes: 30 });
    const liveOp = await operatorCookie(A, d.membershipId);
    // controls while alive: the operator reads A's own data; B's staff reads B's own data
    const own = await call(liveOp, 'GET', '/v1/locations');
    expect(own.status, 'a live operator reads the tenant it was approved for').toBe(200);
    expect((await own.json()).data.map((l: Json) => l.id)).toEqual(A.locationIds);
    const bAdmin = await adminCookie(B);
    const bOwn = await call(bAdmin, 'GET', '/v1/locations');
    expect(bOwn.status).toBe(200);
    expect((await bOwn.json()).data.map((l: Json) => l.id)).toEqual(B.locationIds);
    if (how === 'expired') clock.advance(31 * MIN);
    else expect((await act(d.admin, d.id, 'revoke')).status).toBe(200);
    // a brand-new session on the dead Membership, so only the Membership itself can be the reason
    const dead = await operatorCookie(A, d.membershipId);
    return { A, B, dead, liveOp, d };
  }

  for (const how of ['expired', 'revoked'] as const) {
    it(`${how}: own tenant, unknown id, other tenant's id and a swapped tenant all answer the same 401, and the old session is dead too`, async () => {
      const { A, B, dead, liveOp, d } = await deadOperator(how);
      const swapped = dead.replace(A.tenantId, B.tenantId);
      const answers = await Promise.all([
        call(dead, 'GET', '/v1/locations'), // own tenant, list
        call(dead, 'GET', `/v1/locations/${A.locationIds[0]}`), // own tenant, one record
        call(dead, 'GET', `/v1/locations/${NEVER}`), // unknown
        call(dead, 'GET', `/v1/locations/${B.locationIds[0]}`), // other tenant's record
        call(swapped, 'GET', `/v1/locations/${B.locationIds[0]}`), // cookie pointed at the other tenant
        call(dead, 'GET', BASE), // the request list
        call(dead, 'GET', '/v1/members'),
        call(liveOp, 'GET', '/v1/locations'), // the session that was open before
      ]);
      const seen = await Promise.all(answers.map(problem));
      for (const s of seen)
        expect(s).toEqual({ status: 401, code: 'unauthenticated', title: seen[0]?.title });
      expect(new Set(seen.map((s) => JSON.stringify(s))).size).toBe(1);
      expect((await membershipOf(A, d.membershipId))?.kind).toBe('operator');
    });
  }

  it("a live operator sees only its own tenant: another tenant's Location answers like an unknown one (404)", async () => {
    const A = await newTenant('AE');
    const B = await newTenant('IN');
    const d = await approved(A);
    const op = await operatorCookie(A, d.membershipId);
    const foreign = await call(op, 'GET', `/v1/locations/${B.locationIds[0]}`);
    const unknown = await call(op, 'GET', `/v1/locations/${NEVER}`);
    expect(foreign.status).toBe(404);
    expect(await problem(foreign)).toEqual(await problem(unknown));
    expect((await call(op, 'GET', `/v1/locations/${A.locationIds[0]}`)).status).toBe(200);
  });
});

// ---------- read-only, and no health data ----------

describe('the Support (read-only) template', () => {
  it('the operator grants are the fixed list: only .view codes, none of the five excluded, and not empty', async () => {
    const A = await newTenant();
    const d = await approved(A);
    const catalogue = platformPermissions();
    const grants = await t.db.withTenant(A.tenantId, (tx) =>
      loadGrants(tx, catalogue, { kind: 'membership', id: d.membershipId }, clock.now()),
    );
    const held = grants
      .fingerprint()
      .split(',')
      .filter(Boolean)
      .map((g) => g.split('@')[0] as string);
    expect(held).toEqual(
      expect.arrayContaining(['locations.view', 'reports.view', 'changes.view', 'workflows.view']),
    );
    for (const p of held) expect(p.endsWith('.view'), p).toBe(true);
    for (const p of EXCLUDED) expect(held, p).not.toContain(p);
    // mutation: a staff member with the same role names does get them (the list is about the operator, not the catalogue)
    const staff = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: 'doctor@example.com',
    });
    await makeSession(t.db, A.tenantId, staff.membershipId, clock.now(), [
      'health_data.view',
      'revenue.view',
    ]);
    const staffGrants = await t.db.withTenant(A.tenantId, (tx) =>
      loadGrants(tx, catalogue, { kind: 'membership', id: staff.membershipId }, clock.now()),
    );
    expect(staffGrants.has('health_data.view')).toBe(true);
  });

  it('loadGrants called directly (a job, a delivery re-check) gives an expired or revoked operator Membership NO permissions; a live one has them', async () => {
    const A = await newTenant();
    const catalogue = platformPermissions();
    const held = (membershipId: string) =>
      t.db.withTenant(A.tenantId, async (tx) =>
        (await loadGrants(tx, catalogue, { kind: 'membership', id: membershipId }, clock.now()))
          .fingerprint()
          .split(',')
          .filter(Boolean),
      );
    // expired: the end date passes, nothing else changes (status stays active)
    const expiring = await approved(A, { minutes: 20 });
    expect((await held(expiring.membershipId)).length).toBeGreaterThan(0); // control: live
    clock.advance(21 * MIN);
    expect((await membershipOf(A, expiring.membershipId))?.status).toBe('active');
    expect(await held(expiring.membershipId)).toEqual([]);
    // revoked: removed before its end date
    const revoking = await approved(A, { minutes: 120 });
    expect((await held(revoking.membershipId)).length).toBeGreaterThan(0); // control: live
    expect((await act(await adminCookie(A), revoking.id, 'revoke')).status).toBe(200);
    expect(await held(revoking.membershipId)).toEqual([]);
  });

  it('a live operator session reading anything behind health_data.view, clinical_record.view or sensitive_data.view gets 403 (owner decision b)', async () => {
    const A = await newTenant();
    const d = await approved(A);
    const bare = await operatorCookie(A, d.membershipId);
    // even if a role granting them were assigned to the operator Membership, the fixed list wins
    const withRole = await operatorCookie(A, d.membershipId, [
      'health_data.view',
      'clinical_record.view',
      'sensitive_data.view',
    ]);
    for (const probe of ['health_data-view', 'clinical_record-view', 'sensitive_data-view']) {
      for (const cookie of [bare, withRole]) {
        expect((await call(cookie, 'GET', `/v1/_probe/${probe}`)).status, probe).toBe(403);
      }
    }
    // control: a staff member holding the permission gets 200 on the same probe, so the route exists and the 403 is the permission
    const staff = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: 'clinician@example.com',
    });
    const staffCookie = await makeSession(t.db, A.tenantId, staff.membershipId, clock.now(), [
      'health_data.view',
      'clinical_record.view',
      'sensitive_data.view',
    ]);
    for (const perm of ['health_data-view', 'clinical_record-view', 'sensitive_data-view'])
      expect((await call(staffCookie, 'GET', `/v1/_probe/${perm}`)).status, perm).toBe(200);
  });

  it('an operator cannot write anywhere: approving its own request, changing settings or members, with or without a role granting write permissions: all 403', async () => {
    const A = await newTenant();
    const d = await approved(A);
    const own = await ask(A, { identityId: d.identityId });
    const bare = await operatorCookie(A, d.membershipId);
    const withRole = await operatorCookie(A, d.membershipId, [
      'operator_access.manage',
      'security.manage',
      'members.manage',
      'roles.manage',
      'locations.manage',
    ]);
    for (const cookie of [bare, withRole]) {
      for (const verb of ['approve', 'deny', 'revoke'] as const) {
        const res = await act(cookie, own.id, verb);
        expect(res.status, verb).toBe(403);
      }
      expect((await call(cookie, 'POST', '/v1/security/ip-allowlist', { cidr: '192.0.2.0/24' })).status).toBe(
        403,
      );
      expect(
        (
          await call(
            cookie,
            'PATCH',
            `/v1/members/${A.adminMembershipId}`,
            { status: 'removed' },
            { 'if-match': '"x"' },
          )
        ).status,
      ).toBe(403);
      expect((await call(cookie, 'GET', '/v1/members')).status).toBe(403);
      expect((await call(cookie, 'GET', '/v1/roles')).status).toBe(403);
      expect((await call(cookie, 'GET', BASE)).status).toBe(403);
    }
    expect((await rowOf(A, own.id))?.status).toBe('pending');
    const adminRow = await membershipOf(A, A.adminMembershipId as string);
    expect(adminRow?.status).toBe('active');
  });

  it('an operator Membership is invisible to the members and roles routes: the admin gets 404 for it, like an unknown id, and it is not listed', async () => {
    const A = await newTenant();
    const d = await approved(A);
    const admin = await adminCookie(A);
    const asOperator = await call(
      admin,
      'PATCH',
      `/v1/members/${d.membershipId}`,
      { status: 'removed' },
      { 'if-match': '"x"' },
    );
    const asUnknown = await call(
      admin,
      'PATCH',
      `/v1/members/${NEVER}`,
      { status: 'removed' },
      { 'if-match': '"x"' },
    );
    expect(asOperator.status).toBe(404);
    expect(await problem(asOperator)).toEqual(await problem(asUnknown));
    const members = (await (await call(admin, 'GET', '/v1/members')).json()).data.map((m: Json) => m.id);
    expect(members).toContain(A.adminMembershipId);
    expect(members).not.toContain(d.membershipId);
    expect((await membershipOf(A, d.membershipId))?.status).toBe('active');
  });
});
