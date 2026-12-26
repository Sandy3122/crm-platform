// M17-15 (PADR-102 points 6-8): People in the operator console. What must hold:
//   - a staff user is found by their EXACT sign-in address only: a partial address, a wildcard or a domain alone is refused
//     (422 exact_email_required) and an unknown address is 404, both in the activity log; the answer holds ids, business
//     names and states and role names, never an address;
//   - owner and support may look up and act; billing is refused (403, logged); no session and a CRM session are 401;
//   - each lookup and each action (second-factor reset, sign out everywhere, block, unblock) is in the activity log with its
//     reason and ticket ('attempted' then 'done'), and in each business's own audit; no address in the log;
//   - a blocked person has no session anywhere: live sessions end and stop, and no sign-in path makes a new one until
//     unblocked.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { createSession } from '../src/platform/http/session.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';
import { credentialsOf, enrol } from './support/second-factor.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T12:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const codeOf = (email: string) => mailer.operatorCodeFor(email);

const STAFF = 'front.desk@people.example.invalid';
const GOOD = { reason: 'locked_out', ticket: 'OPS-4101' };

let t: TestDb;
let api: ApiHarness;
let ip = 0;
const browser = () => new OpsBrowser(api.server.app, { ip: `10.41.0.${++ip}` });
let owner: OpsBrowser;
let support: OpsBrowser;
let billing: OpsBrowser;
const ids: Record<string, string> = {};
let A: { tenantId: string };
let B: { tenantId: string };
let staff: { identityId: string; inA: string; inB: string };

async function namedRole(tenantId: string, membershipId: string, name: string) {
  await t.db.withTenant(tenantId, async ({ db: tx }) => {
    const role = await tx.insertInto('iam.role').values({ name }).returning('id').executeTakeFirstOrThrow();
    await tx
      .insertInto('iam.role_assignment')
      .values({ role_id: role.id, membership_id: membershipId, scope_type: 'tenant' })
      .execute();
  });
}

async function logRows(operatorId: string, action: string) {
  const root = await t.raw('postgres');
  return (
    await root.query(
      `select result, result_code, reason_code, ticket, business_id from platform.operator_action
        where operator_id = $1 and action = $2 order by at, id`,
      [operatorId, action],
    )
  ).rows;
}

async function auditRows(tenantId: string, action: string) {
  const root = await t.raw('postgres');
  return (
    await root.query(
      `select actor_type, entity_id, data from platform.audit_log where tenant_id = $1 and action = $2 order by at, id`,
      [tenantId, action],
    )
  ).rows;
}

const crmStatus = async (cookie: string) =>
  (await fetch(`${api.base}/v1/locations`, { headers: { cookie: `__Host-crm_session=${cookie}` } })).status;

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, { ops: { host: OPS_HOST, identityKeys: keys, mailer } });
  for (const role of ['owner', 'support', 'billing'] as const) {
    const email = `${role}.people@ops.example.invalid`;
    ids[role] = (await makeOperator(t.db, keys, { email, role, at: now() })).operatorId;
    const b = browser();
    await firstSignIn(b, email, codeOf, now);
    if (role === 'owner') owner = b;
    if (role === 'support') support = b;
    if (role === 'billing') billing = b;
  }
  A = await makeTenant(t.db, 'People Alpha');
  B = await makeTenant(t.db, 'People Beta');
  const a = await addStaffMember(t.db, keys, { tenantId: A.tenantId, email: STAFF });
  const b = await addStaffMember(t.db, keys, { tenantId: B.tenantId, email: STAFF });
  staff = { identityId: a.identityId, inA: a.membershipId, inB: b.membershipId };
  await namedRole(A.tenantId, a.membershipId, 'Front desk');
  await namedRole(B.tenantId, b.membershipId, 'Billing clerk');
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('finding a staff user by their exact address', () => {
  it('owner and support find them; the answer has businesses and role names, never the address; both are logged', async () => {
    for (const [who, b] of [
      ['owner', owner],
      ['support', support],
    ] as const) {
      const r = await b.call('POST', '/staff-users/lookup', { email: `  ${STAFF.toUpperCase()} `, ...GOOD });
      expect(r.status, who).toBe(200);
      expect(r.body.staffUserId).toBe(staff.identityId);
      expect(r.body.signInBlocked).toBe(false);
      const byId = Object.fromEntries(
        r.body.businesses.map((x: { businessId: string }) => [x.businessId, x]),
      );
      expect(byId[A.tenantId]).toEqual({
        businessId: A.tenantId,
        businessName: 'People Alpha',
        businessState: 'active',
        membership: 'active',
        roles: ['Front desk'],
      });
      expect(byId[B.tenantId].roles).toEqual(['Billing clerk']);
      expect(JSON.stringify(r.body).toLowerCase()).not.toContain('front.desk');
      expect(await logRows(ids[who] as string, 'staff.read')).toEqual([
        {
          result: 'attempted',
          result_code: null,
          reason_code: 'locked_out',
          ticket: 'OPS-4101',
          business_id: null,
        },
        {
          result: 'done',
          result_code: null,
          reason_code: 'locked_out',
          ticket: 'OPS-4101',
          business_id: null,
        },
      ]);
    }
  });

  it('a partial address, a wildcard or a domain alone is refused (422, logged); an unknown address is 404 (logged)', async () => {
    const b = browser();
    const email = 'owner.partial@ops.example.invalid';
    const { operatorId } = await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    await firstSignIn(b, email, codeOf, now);
    for (const partial of [
      'front.desk',
      'front.desk@',
      '@people.example.invalid',
      '*@people.example.invalid',
      'front%',
    ]) {
      const r = await b.call('POST', '/staff-users/lookup', { email: partial, ...GOOD });
      expect(r, partial).toMatchObject({
        status: 422,
        body: { code: 'validation_failed', errors: [{ field: 'email', code: 'exact_email_required' }] },
      });
    }
    const unknown = await b.call('POST', '/staff-users/lookup', {
      email: 'nobody@people.example.invalid',
      ...GOOD,
    });
    expect(unknown).toMatchObject({ status: 404, body: { code: 'not_found' } });
    const rows = await logRows(operatorId, 'staff.read');
    expect(rows.filter((r) => r.result === 'refused').map((r) => r.result_code)).toEqual([
      ...Array(5).fill('exact_email_required'),
      'not_found',
    ]);
    // the log has codes only: no address of any kind
    const root = await t.raw('postgres');
    const all = (
      await root.query(`select * from platform.operator_action where operator_id = $1`, [operatorId])
    ).rows;
    expect(JSON.stringify(all)).not.toMatch(/@|front|nobody/);
  });

  it('billing is refused (logged); a missing ticket is 422; no session and a CRM session are 401', async () => {
    expect(await billing.call('POST', '/staff-users/lookup', { email: STAFF, ...GOOD })).toMatchObject({
      status: 403,
      body: { code: 'role_forbidden' },
    });
    expect((await logRows(ids.billing as string, 'staff.read')).map((r) => r.result_code)).toEqual([
      'role_forbidden',
    ]);
    expect(
      (await owner.call('POST', '/staff-users/lookup', { email: STAFF, reason: 'locked_out' })).status,
    ).toBe(422);
    expect(
      (await browser().call('POST', '/staff-users/lookup', { email: STAFF, ...GOOD }, { csrf: 'x' })).status,
    ).toBe(401);
    const crm = await makeSession(t.db, A.tenantId, staff.inA, now());
    const r = await api.server.app.inject({
      method: 'POST',
      url: '/ops/v1/staff-users/lookup',
      headers: { host: OPS_HOST, cookie: `__Host-crm_session=${crm}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ email: STAFF, ...GOOD }),
    });
    expect(r.statusCode).toBe(401);
  });
});

describe('helping a staff user', () => {
  const at = (path: string) => `/staff-users/${staff.identityId}/${path}`;

  it('sign out everywhere ends their sessions in every business, with an audit row in each and our log', async () => {
    const inA = await makeSession(t.db, A.tenantId, staff.inA, now());
    const inB = await makeSession(t.db, B.tenantId, staff.inB, now());
    expect(await crmStatus(inA)).toBe(200);
    const r = await support.call('POST', at('sign-out-everywhere'), GOOD);
    expect(r.status).toBe(200);
    expect(await crmStatus(inA)).toBe(401);
    expect(await crmStatus(inB)).toBe(401);
    for (const tenant of [A, B]) {
      const rows = await auditRows(tenant.tenantId, 'auth.sessions_ended_by_operator');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_type: 'operator',
        entity_id: staff.identityId,
        data: { ticket_code: 'OPS-4101', reason_code: 'locked_out' },
      });
      expect(rows[0].data.sessions_ended).toBeGreaterThanOrEqual(1);
    }
    expect((await logRows(ids.support as string, 'staff.sign_out_everywhere')).map((x) => x.result)).toEqual([
      'attempted',
      'done',
    ]);
  });

  it('block: live sessions stop and no new session is made anywhere; unblock lets them in again; both logged', async () => {
    const live = await makeSession(t.db, A.tenantId, staff.inA, now());
    const blocked = await owner.call('POST', at('sign-in-block'), GOOD);
    expect(blocked).toMatchObject({ status: 200, body: { signInBlocked: true } });
    expect(await crmStatus(live)).toBe(401);
    const tryCreate = (tenantId: string) =>
      t.db.withTenant(tenantId, (tx) =>
        createSession(tx, { identityId: staff.identityId, now: now(), correlationId: crypto.randomUUID() }),
      );
    expect(await tryCreate(A.tenantId)).toBeNull();
    expect(await tryCreate(B.tenantId)).toBeNull();
    expect(await auditRows(B.tenantId, 'auth.sign_in_blocked_by_operator')).toHaveLength(1);

    const open = await owner.call('POST', at('sign-in-unblock'), GOOD);
    expect(open).toMatchObject({ status: 200, body: { signInBlocked: false } });
    expect(await tryCreate(A.tenantId)).not.toBeNull();
    expect(await auditRows(A.tenantId, 'auth.sign_in_unblocked_by_operator')).toHaveLength(1);
    for (const action of ['staff.sign_in_block', 'staff.sign_in_unblock'])
      expect((await logRows(ids.owner as string, action)).map((x) => x.result)).toEqual([
        'attempted',
        'done',
      ]);
  });

  it('second-factor reset is the command function: every credential revoked, sessions ended, the notice sent', async () => {
    const cookie = await makeSession(t.db, A.tenantId, staff.inA, now());
    await enrol({ base: api.base, clock }, cookie);
    const r = await support.call('POST', at('second-factor-reset'), GOOD);
    expect(r.status).toBe(200);
    const creds = await credentialsOf(t, staff.identityId);
    expect(creds.length).toBeGreaterThan(0);
    expect(creds.every((c) => c.status === 'revoked' && c.revoked_reason === 'reset_by_operator')).toBe(true);
    expect(await crmStatus(cookie)).toBe(401);
    expect(mailer.secondFactorNotices.at(-1)).toEqual({ to: STAFF, change: 'reset_by_operator' });
    expect(await auditRows(A.tenantId, 'second_factor.reset_by_operator')).toHaveLength(1);
    expect((await logRows(ids.support as string, 'staff.second_factor_reset')).map((x) => x.result)).toEqual([
      'attempted',
      'done',
    ]);
  });

  it('actions are refused for billing (logged) and for an id that is not a staff user (404, logged)', async () => {
    expect((await billing.call('POST', at('sign-in-block'), GOOD)).status).toBe(403);
    const opIdentity = (
      await t.db.withPlatform(({ db }) =>
        db
          .selectFrom('platform.operator')
          .select('identity_id')
          .where('id', '=', ids.owner as string)
          .executeTakeFirstOrThrow(),
      )
    ).identity_id;
    const r = await owner.call('POST', `/staff-users/${opIdentity}/sign-in-block`, GOOD);
    expect(r).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect((await logRows(ids.owner as string, 'staff.sign_in_block')).at(-1)).toMatchObject({
      result: 'refused',
      result_code: 'not_found',
    });
  });
});

describe('the links, the block rule and the lookup limit (M17-15 review)', () => {
  it("a business's first admin (made by provisioning) has a sign-in link, so an action reaches that business", async () => {
    const root = await t.raw('postgres');
    const admin = (
      await root.query(
        `select i.id from iam.identity i join iam.identity_tenant l on l.identity_id = i.id and l.sign_in_tenant = $1
          where i.subject = 'admin-of-People Alpha'`,
        [A.tenantId],
      )
    ).rows[0];
    expect(admin?.id).toBeTruthy();
    const r = await owner.call('POST', `/staff-users/${admin.id}/sign-out-everywhere`, GOOD);
    expect(r).toMatchObject({ status: 200 });
    expect(r.body.businesses.map((x: { businessId: string }) => x.businessId)).toEqual([A.tenantId]);
    const rows = await auditRows(A.tenantId, 'auth.sessions_ended_by_operator');
    expect(rows.some((x: { entity_id: string }) => x.entity_id === admin.id)).toBe(true);
  });

  it('the sign-in block cannot be changed under a business context (42501), only by a platform transaction', async () => {
    const app = await t.raw('crm_app');
    await app.query('begin');
    await app.query(`select set_config('app.tenant_id', $1, true)`, [A.tenantId]);
    const err = await app
      .query('update iam.identity set sign_in_blocked_at = now() where id = $1', [staff.identityId])
      .then(
        () => 'none',
        (e: { code?: string }) => e.code,
      );
    await app.query('rollback');
    expect(err).toBe('42501');
  });

  it('staff lookups are limited per operator: over the limit is 429 rate_limited (logged as refused)', async () => {
    const root = await t.raw('postgres');
    for (let i = 0; i < 30; i++)
      await root.query(
        `insert into platform.operator_action
           (at, operator_id, operator_role, action, reason_code, ticket, result, correlation_id)
         values ($1, $2, 'support', 'staff.read', 'locked_out', 'OPS-4101', 'attempted', $3)`,
        [new Date(now().getTime() - 60_000), ids.support, crypto.randomUUID()],
      );
    const r = await support.call('POST', '/staff-users/lookup', { email: STAFF, ...GOOD });
    expect(r).toMatchObject({ status: 429, body: { code: 'rate_limited' } });
    expect((await logRows(ids.support as string, 'staff.read')).at(-1)).toMatchObject({
      result: 'refused',
      result_code: 'rate_limited',
    });
    // the owner has their own count
    expect((await owner.call('POST', '/staff-users/lookup', { email: STAFF, ...GOOD })).status).toBe(200);
  });
});
