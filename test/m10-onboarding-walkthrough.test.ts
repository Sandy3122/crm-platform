// M10-13a (review HIGH-1; claude/14 section 8 steps 10 and 20): a new tenant, made the way the create-tenant tool makes it, has
// an admin who signs in with an e-mailed code, invites staff with a role and a scope, and approves and revokes operator access,
// all on the REAL composition (composeApi as main.ts wires it: the e-mail-code provider and one mailer), over real HTTP. Written
// from the approved plan (.orchestration/M10-13/03-plan.md, "Tests" and "Tenant-isolation cases") BEFORE the code exists.
// The contract these tests assume (a name that must change is changed here with a reason in the builder's note):
//   provisionTenantForEmailAdmin(db, keys, { tenant: { name, countryCode, locations }, adminEmail }, clock)
//     from src/app/provision.ts -> { tenantId, locationIds, adminMembershipId }. The tenant is made with no first-admin
//     issuer/subject; the admin is added by e-mail (addStaffMember) and holds "Tenant admin" plus the six role templates exist.
//   composeApi({ db, config, log, logger, clock, identity, mailer }) with config.identity (CRM_IDENTITY_*) and a mailer mounts
//     POST /v1/memberships/invites and POST /v1/auth/invite (today both answer 404). The invite link's origin is the configured
//     CRM_WEBAUTHN_ORIGIN (one resolver, `passkeySite`), so the mailed link is `${origin}/invite#i1.<tenant>.<secret>`.
//   A failed invite mail leaves the 202 as it is and logs the event code `invite.mail_failed` only (never the address).
// Roles are set through the existing PATCH /v1/members/{id} (one escalation point), not through the invite body.
// Not covered here: the web page of the link (M10-13b), the SMTP sender (test/mail-smtp.test.ts), the create-tenant command
// itself (test/ops-create-tenant.test.ts), the production refusals (test/config-invite-production.test.ts).
// Step 20 needs the admin's second factor: it is enrolled and verified through the real routes on the SAME session (a stamp is
// never written by SQL). The operator identity is made by the existing createOperatorIdentity (M10-14); no operator signs in.
// Synthetic data only (example.com, .invalid).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { provisionTenantForEmailAdmin } from '../src/app/provision.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { DEV_OPERATOR_ISSUER, loadConfig } from '../src/platform/config/index.ts';
import {
  createEmailCodeProvider,
  createOperatorIdentity,
  type IdentityKeys,
  requestOperatorAccess,
} from '../src/platform/identity/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { ROLE_TEMPLATES } from '../src/platform/policy/role-templates.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { cookieFrom, OutboxMailer, post } from './support/identity.ts';
import { enrol, freshFactor, sessionStamp, sfCall } from './support/second-factor.ts';
import { recordLog } from './support/telemetry-capture.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const ORIGIN = 'https://app.example.invalid';
const EMAIL = {
  ownerA: 'owner.a@example.com',
  ownerB: 'owner.b@example.com',
  frontDesk: 'frontdesk.a@example.com',
  doctor: 'doctor.a@example.com',
  newcomer: 'newcomer.a@example.com',
  unsent: 'unsent.a@example.com',
  shared: 'shared.person@example.com',
};
const SESSION = '__Host-crm_session=';
const NEVER = '0194c1de-0000-7000-8000-000000000000';

/** a mailer whose invite delivery can be made to fail with an error that holds the address (as a real server's might) */
class ToggleMailer extends OutboxMailer {
  failInvites = false;
  override async sendInvite(mail: { to: string; link: string }): Promise<void> {
    if (this.failInvites) throw new Error(`550 cannot deliver to ${mail.to}`);
    await super.sendInvite(mail);
  }
}

const clock = new TestClock('2026-12-21T08:00:00Z');
const keys: IdentityKeys = { hmacKey: randomBytes(32), encryptionKey: randomBytes(32) };
const mail = new ToggleMailer();
const logs: string[] = [];
let t: TestDb;
let base: string;
let stop: () => Promise<void>;
let A: Awaited<ReturnType<typeof provisionTenantForEmailAdmin>>;
let B: Awaited<ReturnType<typeof provisionTenantForEmailAdmin>>;
let rootClient: ReturnType<TestDb['raw']> | undefined;
const sql = async (text: string, params: unknown[] = []) => {
  rootClient ??= t.raw('postgres');
  return ((await (await rootClient).query(text, params)).rows ?? []) as Record<string, unknown>[];
};
const api = () => ({ base, clock });

beforeAll(async () => {
  t = await createTestDb();
  const config = loadConfig({
    ...process.env,
    NODE_ENV: 'test',
    CRM_HTTP_PORT: '0',
    CRM_IDENTITY_HMAC_KEY: keys.hmacKey.toString('base64'),
    CRM_IDENTITY_ENCRYPTION_KEY: keys.encryptionKey.toString('base64'),
    CRM_WEBAUTHN_ORIGIN: ORIGIN,
  } as NodeJS.ProcessEnv);
  const logger = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        recordLog(line); // every HTTP test feeds the privacy scan (S17-36)
        logs.push(line);
        return true;
      },
    } as never,
  });
  const log = logger.with({ tenantId: 'platform', correlationId: 'walkthrough' });
  // as main.ts wires them: the e-mail-code provider over the one mailer, and the same mailer given to the composition
  const identity = createEmailCodeProvider({ db: t.db, clock, keys, mailer: mail });
  const composed = composeApi({ db: t.db, config, log, logger, clock, identity, mailer: mail });
  base = `http://127.0.0.1:${await composed.server.listen()}`;
  stop = () => composed.server.shutdown();
  const place = (name: string, countryCode: string) => ({ name, countryCode });
  A = await provisionTenantForEmailAdmin(
    t.db,
    keys,
    {
      tenant: {
        name: 'Walkthrough Clinic A',
        countryCode: 'AE',
        locations: [place('Marina', 'AE'), place('Downtown', 'AE')],
      },
      adminEmail: EMAIL.ownerA,
    },
    clock,
  );
  B = await provisionTenantForEmailAdmin(
    t.db,
    keys,
    {
      tenant: { name: 'Walkthrough Clinic B', countryCode: 'IN', locations: [place('Banjara', 'IN')] },
      adminEmail: EMAIL.ownerB,
    },
    clock,
  );
}, 120_000);
afterAll(async () => {
  await stop?.();
  await t?.dispose();
});

// ---------- helpers ----------

/** e-mail + code sign-in through the real routes; the bare session value ("s1.<tenant>.<secret>") */
async function signIn(email: string): Promise<string> {
  const asked = await post(base, '/v1/auth/code', { email });
  expect(asked.status, 'code requested').toBe(202);
  const res = await post(base, '/v1/auth/session', { email, code: mail.codeFor(email) });
  expect(res.status, 'signed in').toBe(201);
  return cookieFrom(res).slice(SESSION.length);
}
const call = (
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => sfCall(api(), cookie, method, path, body, headers);
const invite = (cookie: string, email: string) => call(cookie, 'POST', '/v1/memberships/invites', { email });
const tokenOf = (to: string): string => {
  const m = [...mail.invites].reverse().find((x) => x.to === to);
  if (!m) throw new Error('no invite was mailed to that address');
  return m.link.split('#')[1] as string;
};
const redeem = (token: string) => post(base, '/v1/auth/invite', { token });
async function member(cookie: string, membershipId: string): Promise<Json> {
  const res = await call(cookie, 'GET', '/v1/members?limit=200');
  expect(res.status).toBe(200);
  return ((await res.json()) as Json).data.find((m: Json) => m.id === membershipId);
}
async function roleIds(cookie: string): Promise<Record<string, string>> {
  const res = await call(cookie, 'GET', '/v1/roles');
  expect(res.status).toBe(200);
  return Object.fromEntries(((await res.json()) as Json).data.map((r: Json) => [r.name, r.id]));
}
async function setRoles(cookie: string, membershipId: string, assignments: unknown[]) {
  const current = await member(cookie, membershipId);
  return call(
    cookie,
    'PATCH',
    `/v1/members/${membershipId}`,
    { role_assignments: assignments },
    {
      'if-match': `"${current.etag}"`,
    },
  );
}
const auditActions = async (tenantId: string) =>
  (
    await t.db.withTenant(tenantId, (tx) => tx.db.selectFrom('platform.audit_log').select('action').execute())
  ).map((r) => r.action);

// shared across the ordered steps below (one story, in order)
let ownerA: string;
let ownerB: string;
let roles: Record<string, string>;
let frontDeskId: string;
let doctorId: string;
let frontDesk: string;
let doctor: string;
let requestId: string;
let adminTotp: Buffer;

describe('M10-13a walkthrough on the real composition', () => {
  it('step 10: the tool-made tenant has Tenant admin and the six role templates, and its admin signs in with the e-mailed code', async () => {
    ownerA = await signIn(EMAIL.ownerA);
    roles = await roleIds(ownerA);
    expect(Object.keys(roles).sort()).toEqual(['Tenant admin', ...ROLE_TEMPLATES.map((r) => r.name)].sort());
    expect(ROLE_TEMPLATES).toHaveLength(6);
    // the sign-in mail went to the address, once, and the session belongs to tenant A
    const me = await call(ownerA, 'GET', '/v1/auth/session');
    expect(((await me.json()) as Json).tenant_id).toBe(A.tenantId);
  });

  it('step 10: the admin adjusts one role field visibility (Front desk may read sensitive data)', async () => {
    const before = (await (await call(ownerA, 'GET', '/v1/roles')).json()) as Json;
    const hasIt = (body: Json) =>
      body.data
        .find((r: Json) => r.name === 'Front desk')
        .permissions.some((p: Json) => p.key === 'sensitive_data.view');
    expect(hasIt(before)).toBe(false);
    const res = await call(ownerA, 'POST', `/v1/roles/${roles['Front desk']}/field-visibility`, {
      permission: 'sensitive_data.view',
      granted: true,
    });
    expect(res.status).toBe(200);
    expect(hasIt((await (await call(ownerA, 'GET', '/v1/roles')).json()) as Json)).toBe(true);
  });

  it('the invite route refuses the wrong caller: no session is 401, a member without members.manage is 403, nothing is mailed or stored', async () => {
    const sentBefore = mail.invites.length;
    const anonymous = await post(base, '/v1/memberships/invites', { email: EMAIL.newcomer });
    expect(anonymous.status).toBe(401);
    // a member with no roles at all (invited, link redeemed, roles not set yet): holds nothing, fails closed
    const plain = await invite(ownerA, EMAIL.newcomer);
    expect(plain.status, 'control: the admin can invite').toBe(202);
    const newcomer = await redeem(tokenOf(EMAIL.newcomer));
    expect(newcomer.status).toBe(201);
    const newcomerCookie = cookieFrom(newcomer).slice(SESSION.length);
    const refused = await invite(newcomerCookie, 'someone.else@example.com');
    expect(refused.status).toBe(403);
    expect(mail.invites.map((m) => m.to)).not.toContain('someone.else@example.com');
    expect(mail.invites.length).toBe(sentBefore + 1);
  });

  it('step 10: the admin invites Front desk (Location A) and Doctor (patients they treat); the links carry the configured origin and the roles are set by PATCH', async () => {
    const f = await invite(ownerA, EMAIL.frontDesk);
    expect(f.status).toBe(202);
    frontDeskId = ((await f.json()) as Json).membership_id;
    const d = await invite(ownerA, EMAIL.doctor);
    expect(d.status).toBe(202);
    doctorId = ((await d.json()) as Json).membership_id;
    for (const to of [EMAIL.frontDesk, EMAIL.doctor]) {
      const link = [...mail.invites].reverse().find((m) => m.to === to)?.link as string;
      expect(link.startsWith(`${ORIGIN}/invite#i1.${A.tenantId}.`), 'origin and tenant part').toBe(true);
    }
    // before roles are set an invited member holds nothing
    expect((await member(ownerA, frontDeskId)).role_assignments).toEqual([]);
    const marina = A.locationIds[0] as string;
    expect(
      (
        await setRoles(ownerA, frontDeskId, [
          { role_id: roles['Front desk'], scope_type: 'location', location_id: marina },
        ])
      ).status,
    ).toBe(200);
    expect(
      (await setRoles(ownerA, doctorId, [{ role_id: roles.Doctor, scope_type: 'treating_doctor' }])).status,
    ).toBe(200);
  });

  it('A link made for tenant A with its tenant part swapped to B is 401 identical to an unknown link, and it does not spend the real link', async () => {
    const token = tokenOf(EMAIL.frontDesk);
    const secret = token.split('.')[2];
    const swapped = await redeem(`i1.${B.tenantId}.${secret}`);
    const unknown = await redeem(`i1.${B.tenantId}.${randomBytes(32).toString('base64url')}`);
    expect(swapped.status).toBe(401);
    expect(unknown.status).toBe(401);
    const a = (await swapped.json()) as Json;
    const b = (await unknown.json()) as Json;
    expect({ code: a.code, title: a.title }).toEqual({ code: b.code, title: b.title });
  });

  it('step 10: the invitees redeem the mailed links once; each holds exactly that role (Front desk reads Location A only, nobody manages members)', async () => {
    const f = await redeem(tokenOf(EMAIL.frontDesk));
    expect(f.status).toBe(201);
    frontDesk = cookieFrom(f).slice(SESSION.length);
    const d = await redeem(tokenOf(EMAIL.doctor));
    expect(d.status).toBe(201);
    doctor = cookieFrom(d).slice(SESSION.length);
    // a link works once
    expect((await redeem(tokenOf(EMAIL.frontDesk))).status).toBe(401);

    expect((await member(ownerA, frontDeskId)).role_assignments).toEqual([
      {
        role_id: roles['Front desk'],
        role_name: 'Front desk',
        scope_type: 'location',
        location_id: A.locationIds[0],
      },
    ]);
    expect((await member(ownerA, doctorId)).role_assignments).toEqual([
      { role_id: roles.Doctor, role_name: 'Doctor', scope_type: 'treating_doctor', location_id: null },
    ]);
    // nobody but the admin manages members (403 forbidden, not a second-factor refusal)
    for (const cookie of [frontDesk, doctor]) {
      const res = await call(cookie, 'GET', '/v1/members');
      expect(res.status).toBe(403);
      expect(((await res.json()) as Json).code).toBe('forbidden');
    }
    // the scope: Front desk reads bookings at Marina; Downtown answers like an unknown Location
    const day = `from=${encodeURIComponent('2026-12-21T00:00:00+04:00')}&to=${encodeURIComponent('2026-12-22T00:00:00+04:00')}`;
    expect((await call(frontDesk, 'GET', `/v1/bookings?${day}&location_id=${A.locationIds[0]}`)).status).toBe(
      200,
    );
    expect((await call(frontDesk, 'GET', `/v1/bookings?${day}&location_id=${A.locationIds[1]}`)).status).toBe(
      404,
    );
  });

  it('step 20: the admin enrols a second factor through the real routes and verifies on the SAME session; approving before that is refused', async () => {
    adminTotp = (await enrol(api(), ownerA)).secret;
    const operator = await createOperatorIdentity(t.db, {
      issuer: DEV_OPERATOR_ISSUER,
      handle: 'ops-walkthrough',
      ticketCode: 'OPS-1301',
      reasonCode: 'support_ticket',
      issuers: [DEV_OPERATOR_ISSUER],
    });
    const asked = await requestOperatorAccess(t.db, {
      tenantId: A.tenantId,
      identityId: operator.id,
      reasonCode: 'support_ticket',
      ticketCode: 'OPS-1301',
      operatorIssuers: [DEV_OPERATOR_ISSUER],
    });
    requestId = asked.id;
    const listed = (await (await call(ownerA, 'GET', '/v1/operator-access-requests')).json()) as Json;
    expect(listed.data.map((r: Json) => [r.id, r.status])).toEqual([[requestId, 'pending']]);
    // enrolled but not yet verified on this session: refused, and the request stays pending
    const early = await call(ownerA, 'POST', `/v1/operator-access-requests/${requestId}/approve`, {});
    expect(early.status).toBe(403);
    expect(((await early.json()) as Json).code).toBe('second_factor_required');
    expect(await sessionStamp(t, ownerA)).toMatchObject({ second_factor_verified_at: null });

    const verified = await freshFactor(api(), ownerA, adminTotp);
    expect(verified.status).toBe(200);
    expect((await sessionStamp(t, ownerA))?.second_factor_kind).toBe('totp');
  });

  it('step 20: the admin approves the operator request, then revokes it; both are audited in the tenant', async () => {
    const approved = await call(ownerA, 'POST', `/v1/operator-access-requests/${requestId}/approve`, {});
    expect(approved.status).toBe(200);
    expect(((await approved.json()) as Json).status).toBe('approved');
    const revoked = await call(ownerA, 'POST', `/v1/operator-access-requests/${requestId}/revoke`, {});
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as Json).status).toBe('revoked');
    const actions = await auditActions(A.tenantId);
    for (const a of [
      'membership.invited',
      'membership.invite_accepted',
      'membership.roles_changed',
      'operator_access.approved',
      'operator_access.revoked',
    ])
      expect(actions, a).toContain(a);
  });

  it('sign-in gate: with the policy at totp, an invitee later given an admin-tier role is 403 second_factor_required on every route but the second-factor routes, the session check and logout; an ordinary member is not held', async () => {
    const policy = await call(ownerA, 'PUT', '/v1/sign-in-policy', { required_methods: ['totp'] });
    expect(policy.status, 'the admin session holds the verified factor').toBe(200);
    expect((await call(ownerA, 'GET', '/v1/members')).status, 'control: the verified admin still works').toBe(
      200,
    );

    // the Front desk invitee is given the tenant-wide Tenant admin role as well
    const promoted = await setRoles(ownerA, frontDeskId, [
      { role_id: roles['Front desk'], scope_type: 'location', location_id: A.locationIds[0] },
      { role_id: roles['Tenant admin'], scope_type: 'tenant' },
    ]);
    expect(promoted.status).toBe(200);
    for (const path of ['/v1/members', '/v1/roles', '/v1/sign-in-policy', '/v1/operator-access-requests']) {
      const res = await call(frontDesk, 'GET', path);
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as Json).code, path).toBe('second_factor_required');
    }
    // the way out is open: the session check and enrolling a factor
    expect((await call(frontDesk, 'GET', '/v1/auth/session')).status).toBe(200);
    const enrolling = await call(frontDesk, 'POST', '/v1/me/second-factor/totp/enroll', {});
    expect(enrolling.status).not.toBe(403);
    // a Doctor (no admin-tier permission) is not held by the policy: its refusals are plain permission refusals
    const plain = await call(doctor, 'GET', '/v1/members');
    expect(plain.status).toBe(403);
    expect(((await plain.json()) as Json).code).toBe('forbidden');
  });

  // ---------- tenant isolation ----------

  it("isolation: tenant B sees only its own members, and tenant A's member id answers B like an unknown id (404), for the PATCH too", async () => {
    ownerB = await signIn(EMAIL.ownerB);
    const list = (await (await call(ownerB, 'GET', '/v1/members?limit=200')).json()) as Json;
    expect(
      list.data.map((m: Json) => m.id),
      'B sees its own admin',
    ).toEqual([B.adminMembershipId]);
    expect(list.data.map((m: Json) => m.email)).toEqual([EMAIL.ownerB]);
    const aIds = [frontDeskId, doctorId];
    expect(list.data.some((m: Json) => aIds.includes(m.id))).toBe(false);

    const patch = (id: string) =>
      call(ownerB, 'PATCH', `/v1/members/${id}`, { status: 'removed' }, { 'if-match': '"x"' });
    const foreign = await patch(frontDeskId);
    const unknown = await patch(NEVER);
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    const f = (await foreign.json()) as Json;
    const u = (await unknown.json()) as Json;
    expect({ code: f.code, title: f.title, detail: f.detail }).toEqual({
      code: u.code,
      title: u.title,
      detail: u.detail,
    });
    // and nothing of A changed
    expect((await member(ownerA, frontDeskId)).status).toBe('active');
  });

  it("isolation: tenant B cannot approve or see tenant A's operator request (404 like an unknown id), and sees its own", async () => {
    const operator = await createOperatorIdentity(t.db, {
      issuer: DEV_OPERATOR_ISSUER,
      handle: 'ops-walkthrough-b',
      ticketCode: 'OPS-1302',
      reasonCode: 'support_ticket',
      issuers: [DEV_OPERATOR_ISSUER],
    });
    const own = await requestOperatorAccess(t.db, {
      tenantId: B.tenantId,
      identityId: operator.id,
      reasonCode: 'support_ticket',
      ticketCode: 'OPS-1302',
      operatorIssuers: [DEV_OPERATOR_ISSUER],
    });
    const listed = (await (await call(ownerB, 'GET', '/v1/operator-access-requests')).json()) as Json;
    expect(
      listed.data.map((r: Json) => r.id),
      'B sees its own request and not A',
    ).toEqual([own.id]);
    const foreign = await call(ownerB, 'POST', `/v1/operator-access-requests/${requestId}/approve`, {});
    const unknown = await call(ownerB, 'POST', `/v1/operator-access-requests/${NEVER}/approve`, {});
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(((await foreign.json()) as Json).code).toBe(((await unknown.json()) as Json).code);
  });

  it('isolation: the same address invited by A and by B answers the same 202 shape, and an invite touches only the inviting tenant (identity_tenant)', async () => {
    const tenantRows = async (tenantId: string) =>
      Number(
        (
          await sql('select count(*)::int as n from iam.identity_tenant where sign_in_tenant = $1', [
            tenantId,
          ])
        )[0]?.n,
      );
    const bBefore = await tenantRows(B.tenantId);
    const aBefore = await tenantRows(A.tenantId);
    const fromA = await invite(ownerA, EMAIL.shared);
    expect(fromA.status).toBe(202);
    expect(await tenantRows(A.tenantId)).toBe(aBefore + 1);
    expect(await tenantRows(B.tenantId), 'A inviting changed nothing of B').toBe(bBefore);
    const fromB = await invite(ownerB, EMAIL.shared);
    expect(fromB.status).toBe(202);
    const a = (await fromA.json()) as Json;
    const b = (await fromB.json()) as Json;
    expect(Object.keys(a)).toEqual(Object.keys(b));
    expect(a.membership_id).not.toBe(b.membership_id);
    expect(await tenantRows(B.tenantId)).toBe(bBefore + 1);
    // each tenant's link opens only that tenant
    const linkB = tokenOf(EMAIL.shared);
    expect(linkB.split('.')[1]).toBe(B.tenantId);
  });

  it('a mail that fails to send leaves the 202 as it is and logs only the event code invite.mail_failed, never the address', async () => {
    mail.failInvites = true;
    try {
      const res = await invite(ownerA, EMAIL.unsent);
      expect(res.status).toBe(202);
      const deadline = Date.now() + 5_000;
      while (!logs.some((l) => l.includes('invite.mail_failed')) && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 25));
      expect(logs.some((l) => l.includes('invite.mail_failed'))).toBe(true);
    } finally {
      mail.failInvites = false;
    }
  });

  it('privacy: no e-mail address and no invite secret appears in any log line of the whole walkthrough', () => {
    expect(logs.length).toBeGreaterThan(0);
    const text = logs.join('\n');
    for (const address of Object.values(EMAIL)) expect(text, address).not.toContain(address);
    for (const m of mail.invites) expect(text, 'invite secret').not.toContain(m.link.split('#')[1] as string);
  });

  it('the walkthrough tenants are untouched by a tenant made with makeTenant (a third tenant sees none of it)', async () => {
    const other = await makeTenant(t.db, 'Walkthrough bystander', 'AE');
    const rows = await t.db.withTenant(other.tenantId, (tx) =>
      tx.db.selectFrom('iam.membership_invite').select('id').execute(),
    );
    expect(rows).toEqual([]);
    expect((await auditActions(other.tenantId)).filter((a) => a.startsWith('membership.invite'))).toEqual([]);
  });
});
