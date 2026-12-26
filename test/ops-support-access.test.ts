// M17-16 (PADR-023, PADR-102 points 7 and 11): support access with the business's approval, from the operator console.
// What must hold:
//   - owner and support ask (the same function as the command: one pending request, one row in the business's audit);
//     billing may not; the list shows pending, approved and ended requests;
//   - without the business's approval nothing opens; once approved, "Open" mints a one-time hand-off code for that grant
//     only, for the operator who asked; the CRM address exchanges it for a read-only session (one audit row in the
//     business: the business approved it and sees it);
//   - the session reads only, and ends when the grant ends or the business revokes it;
//   - a founder look of the same operator never touches the support Membership: after a revoked grant, a look leaves every
//     Membership row as it was (created_at, removed_at, status, end), and a later approval shows no trace of the look.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { csrfToken } from '../src/platform/http/auth.ts';
import { createEmailCodeProvider } from '../src/platform/identity/index.ts';
import {
  endLook,
  listSupportAccess,
  type OperatorRole,
  openLook,
  openSupportAccess,
  SupportOpenRefused,
  startLook,
} from '../src/platform/ops/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { type ApiHarness, csrfOf, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';
import { makeCookieSecondFactorFresh } from './support/second-factor.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T09:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const MIN = 60_000;
const ADMIN_PERMS = [
  ...new Set([
    ...platformPermissions()
      .list()
      .map((d) => d.key),
    'operator_access.manage',
  ]),
];

let t: TestDb;
let api: ApiHarness;
let ip = 0;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let A: Tenant;
let admin = '';
let seq = 0;
const browsers = new Map<OperatorRole | 'support2', OpsBrowser>();
const as = (who: OperatorRole | 'support2') => browsers.get(who) as OpsBrowser;
const ticket = () => `OPS-${200 + ++seq}`;

const exchange = (code: string) =>
  fetch(`${api.base}/v1/auth/handoff`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
const codeOf = (url: string) => url.slice(url.indexOf('#') + 1);
const cookieOf = (res: Response) =>
  /__Host-crm_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? '';
const crm = (cookie: string, method: string, path: string, body?: unknown) =>
  fetch(`${api.base}${path}`, {
    method,
    headers: {
      cookie: `__Host-crm_session=${cookie}`,
      'x-csrf-token': cookie.startsWith('h1.') ? csrfToken(cookie.split('.')[2] as string) : csrfOf(cookie),
      ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
/** the business admin approves or revokes in the CRM, as today (approval needs a fresh second factor) */
const decide = async (id: string, verb: 'approve' | 'revoke') => {
  if (verb === 'approve') await makeCookieSecondFactorFresh(t, admin, now());
  return crm(admin, 'POST', `/v1/operator-access-requests/${id}/${verb}`);
};
const ask = (who: OperatorRole | 'support2', minutes?: number) =>
  as(who).call('POST', `/businesses/${A.tenantId}/support-access`, {
    reason: 'customer_issue',
    ticket: ticket(),
    ...(minutes ? { minutes } : {}),
  });
const open = (who: OperatorRole | 'support2', grantId: string) =>
  as(who).call('POST', `/businesses/${A.tenantId}/support-access/${grantId}/open`);
const auditActions = async () =>
  (
    await (
      await t.raw('postgres')
    ).query('select action from platform.audit_log where tenant_id = $1 and action like $2 order by at, id', [
      A.tenantId,
      'operator_access.%',
    ])
  ).rows.map((r) => r.action as string);

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, {
    ops: { host: OPS_HOST, identityKeys: keys, mailer },
    identity: createEmailCodeProvider({ db: t.db, clock, mailer, keys }),
  });
  for (const [who, role] of [
    ['owner', 'owner'],
    ['support', 'support'],
    ['billing', 'billing'],
    ['support2', 'support'],
  ] as const) {
    const email = `${who}.access@ops.example.invalid`;
    await makeOperator(t.db, keys, { email, role, at: now() });
    const br = new OpsBrowser(api.server.app, { ip: `10.72.0.${++ip}` });
    await firstSignIn(br, email, (e) => mailer.operatorCodeFor(e), now);
    browsers.set(who, br);
  }
  A = await makeTenant(t.db, 'Accessco Alpha Studio', 'AE');
  admin = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, now(), ADMIN_PERMS);
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('support access from the console', () => {
  it('owner and support ask (pending, in the business audit); billing may not; a ticket is required', async () => {
    const billing = await ask('billing');
    expect(billing.status).toBe(403);
    expect(billing.body.code).toBe('role_forbidden');
    const noTicket = await as('support').call('POST', `/businesses/${A.tenantId}/support-access`, {
      reason: 'customer_issue',
    });
    expect(noTicket.status).toBe(422);
    const made = await ask('support', 30);
    expect(made.status).toBe(201);
    const list = await as('support').call('GET', `/businesses/${A.tenantId}/support-access`);
    expect(list.status).toBe(200);
    expect(list.body.data.find((g: { id: string }) => g.id === made.body.id)).toMatchObject({
      status: 'pending',
      mine: true,
      requestedMinutes: 30,
    });
    expect((await as('billing').call('GET', `/businesses/${A.tenantId}/support-access`)).status).toBe(403);
    expect(await auditActions()).toContain('operator_access.requested');
  });

  it('the business revoking the grant ends its session at the next request', async () => {
    const made = await ask('owner', 60);
    const grantId = made.body.id as string;
    expect((await decide(grantId, 'approve')).status).toBe(200);
    const res = await exchange(codeOf((await open('owner', grantId)).body.url));
    const cookie = cookieOf(res);
    expect((await crm(cookie, 'GET', '/v1/locations')).status).toBe(200);
    expect((await decide(grantId, 'revoke')).status).toBe(200);
    expect((await crm(cookie, 'GET', '/v1/locations')).status).toBe(401);
  });

  it('a look after a revoked grant changes no Membership; a later approval shows no trace of the look', async () => {
    const root = await t.raw('postgres');
    const memberships = async () =>
      JSON.stringify(
        (await root.query('select * from iam.membership where tenant_id = $1 order by id', [A.tenantId]))
          .rows,
      );
    const owner = (
      await root.query(
        `select id, identity_id from platform.operator where role = 'owner' order by created_at limit 1`,
      )
    ).rows[0] as { id: string; identity_id: string };
    const before = await memberships();
    // the owner's revoked support Membership is in there; the owner now looks at the same business
    const look = await startLook(t.db, clock, {
      businessId: A.tenantId,
      operatorId: owner.id,
      identityId: owner.identity_id,
      minutes: 60,
      reasonCode: 'customer_issue',
      ticket: ticket(),
    });
    const { code } = await openLook(t.db, keys, clock, {
      businessId: A.tenantId,
      lookId: look.id,
      operatorId: owner.id,
    });
    const res = await exchange(code);
    expect(res.status).toBe(201);
    const cookie = cookieOf(res);
    expect((await crm(cookie, 'GET', '/v1/locations')).status).toBe(200);
    expect((await crm(cookie, 'GET', '/v1/members')).status).toBe(403); // the read-only template has no member list
    expect(await memberships()).toBe(before);
    await endLook(t.db, clock, {
      businessId: A.tenantId,
      lookId: look.id,
      operatorId: owner.id,
      role: 'owner',
    });
    expect(await memberships()).toBe(before);

    // a new request approved after the look: its Membership carries the grant's own times, nothing of the look
    const made = await ask('owner', 30);
    expect((await decide(made.body.id, 'approve')).status).toBe(200);
    const after = await memberships();
    expect(after).not.toContain(look.id);
    expect(after).not.toContain(look.expiresAt.toISOString());
    const lookRow = (await root.query('select * from platform.founder_look where id = $1', [look.id]))
      .rows[0];
    expect(Object.keys(lookRow)).not.toContain('membership_id');
    const views = await root.query('select membership_id from platform.operator_handoff where look_id = $1', [
      look.id,
    ]);
    expect(views.rows).toEqual([{ membership_id: null }]);
  });

  it('nothing opens without approval; after approval only the asking operator opens it, read only, until it ends', async () => {
    const made = await ask('support', 30);
    const grantId = made.body.id as string;
    const before = await open('support', grantId);
    expect(before.status).toBe(409);
    expect(before.body.errors).toEqual([{ field: 'request', code: 'not_approved' }]);

    expect((await decide(grantId, 'approve')).status).toBe(200);
    // another operator's grant answers like an unknown one
    expect((await open('support2', grantId)).status).toBe(404);
    const opened = await open('support', grantId);
    expect(opened.status).toBe(200);
    const res = await exchange(codeOf(opened.body.url));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ tenant_id: A.tenantId, operator_view: 'support' });
    const cookie = cookieOf(res);
    expect(await auditActions()).toContain('operator_access.opened');

    const me = await crm(cookie, 'GET', '/v1/auth/session');
    expect(await me.json()).toMatchObject({ operator_view: 'support' });
    expect((await crm(cookie, 'GET', '/v1/locations')).status).toBe(200);
    const write = await crm(cookie, 'POST', '/v1/locations', { name: 'Never Made' });
    expect(write.status).toBe(403);
    expect((await write.json()).code).toBe('operator_read_only');
    // each read is in our log with the grant
    const logged = await (await t.raw('postgres')).query(
      'select count(*)::int n from platform.operator_look_read where grant_id = $1',
      [grantId],
    );
    expect(logged.rows[0].n).toBe(2);

    // the grant's end ends the session by itself
    clock.advance(30 * MIN + 1000);
    expect((await crm(cookie, 'GET', '/v1/locations')).status).toBe(401);
    // (the console's own session idled out meanwhile; the same functions its routes call)
    const helper = await (await t.raw('postgres')).query(
      `select o.id, o.identity_id from platform.operator o where o.role = 'support' order by o.created_at, o.id limit 1`,
    );
    const mine = { businessId: A.tenantId, identityId: helper.rows[0].identity_id as string, now: now() };
    const listed = await listSupportAccess(t.db, mine);
    expect(listed.find((g) => g.id === grantId)).toMatchObject({ status: 'ended' });
    await expect(
      openSupportAccess(t.db, keys, { ...mine, grantId, operatorId: helper.rows[0].id as string }),
    ).rejects.toBeInstanceOf(SupportOpenRefused);
  });
});
