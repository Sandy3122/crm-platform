// M17-03 (PADR-102 points 4-5, section 50 of 05f): the operator console's sign-in. E-mail code, then the authenticator
// code, every time; the authenticator is enrolled at the first sign-in. What must hold (the criteria of M17-03):
//   - no session without the authenticator code; a disabled operator cannot sign in, and their sessions end;
//   - an ops session is refused on /v1, a CRM session is refused on /ops/v1, ops routes do not exist on another address;
//   - brute force is limited per address and per internet address (codes and authenticator codes);
// plus CSRF, the cookie attributes, the idle and overall ends, the unknown address answering the same, the sign-in e-mail.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { resetSecondFactor } from '../src/platform/identity/second-factor.ts';
import { changeOperatorRole, disableOperator, OPS_SESSION_IDLE_MS } from '../src/platform/ops/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser, signIn } from './support/ops.ts';
import { codeAt, secretOf, wrongCode } from './support/second-factor.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T10:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const codeOf = (email: string) => mailer.operatorCodeFor(email);
const STEP = 30_000;

let t: TestDb;
let api: ApiHarness;
// every browser its own internet address unless a test chooses one (the per-address limits stay per test)
let nextIp = 0;
const browser = (ip?: string) =>
  new OpsBrowser(api.server.app, { ip: ip ?? `10.17.${Math.floor(++nextIp / 250)}.${nextIp % 250}` });
const actions = async (operatorId: string) => {
  const root = await t.raw('postgres');
  return (
    await root.query(
      'select action, result, result_code from platform.operator_action where operator_id = $1 order by at, id',
      [operatorId],
    )
  ).rows;
};
const sessionEnd = async (operatorId: string) => {
  const root = await t.raw('postgres');
  return (
    await root.query(
      'select end_reason from platform.operator_session where operator_id = $1 order by created_at',
      [operatorId],
    )
  ).rows.map((r) => r.end_reason);
};

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, { ops: { host: OPS_HOST, identityKeys: keys, mailer } });
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('first and later sign-in', () => {
  it('first sign-in: e-mail code, forced enrolment, then a session with strict cookies; no address in any answer', async () => {
    const email = 'first.signin@ops.example.invalid';
    const { operatorId } = await makeOperator(t.db, keys, {
      email,
      role: 'owner',
      state: 'invited',
      at: now(),
    });
    const b = browser();
    const start = await b.start();
    expect(start.status).toBe(200);
    const req = await b.codeRequest(email);
    expect(req).toMatchObject({ status: 202, body: {} });
    expect(mailer.operatorCodes.filter((m) => m.to === email)).toHaveLength(1);
    expect(mailer.sent).toHaveLength(0); // never through the staff template
    const v = await b.codeVerify(email, codeOf(email));
    expect(v.status).toBe(200);
    expect(v.body).toEqual({ next: 'totp_enrol', csrfToken: expect.any(String) });
    expect(v.setCookies[0]).toMatch(
      /^__Host-crm_ops_pre=p1\.[^;]+; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=600$/,
    );
    // the pre-auth cookie is not a session
    expect((await b.me()).status).toBe(401);
    const e = await b.call('POST', '/auth/totp/enrol/start');
    expect(e.status).toBe(200);
    expect(Object.keys(e.body).sort()).toEqual(['manualKey', 'otpauthUri']);
    const res = await b.call('POST', '/auth/totp/enrol/confirm', { code: codeAt(secretOf(e.body), now()) });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      operatorId,
      role: 'owner',
      sessionExpiresAt: new Date(now().getTime() + 8 * 3_600_000).toISOString(),
      idleExpiresAt: new Date(now().getTime() + 30 * 60_000).toISOString(),
      stepUpValidUntil: new Date(now().getTime() + 10 * 60_000).toISOString(),
      csrfToken: expect.any(String),
    });
    expect(res.setCookies[0]).toMatch(
      /^__Host-crm_ops_session=o1\.[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800$/,
    );
    expect(res.setCookies[1]).toMatch(/^__Host-crm_ops_pre=; .*Max-Age=0$/);
    const me = await b.me();
    expect(me.status).toBe(200);
    expect(me.headers).toMatchObject({
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
    });
    expect(JSON.stringify(me.body)).not.toContain('example.invalid');
    // the invited operator is active now; the new sign-in was mailed (time only) and logged
    const root = await t.raw('postgres');
    expect(
      (await root.query('select state from platform.operator where id = $1', [operatorId])).rows[0].state,
    ).toBe('active');
    expect(mailer.operatorSignIns.filter((m) => m.to === email)).toEqual([{ to: email, at: now() }]);
    expect(await actions(operatorId)).toEqual([
      { action: 'operator.second_factor_enrolled', result: 'done', result_code: null },
      { action: 'session.signed_in', result: 'done', result_code: null },
    ]);
  });

  it('every later sign-in needs the authenticator code: no session without it, a second authenticator cannot be added', async () => {
    const email = 'later.signin@ops.example.invalid';
    await makeOperator(t.db, keys, { email, role: 'support', at: now() });
    const { secret } = await firstSignIn(browser(), email, codeOf, now);
    clock.advance(STEP);

    const b = browser();
    await b.start();
    await b.codeRequest(email);
    const v = await b.codeVerify(email, codeOf(email));
    expect(v.body.next).toBe('totp');
    // enrolling again with only the e-mail code is refused
    expect((await b.call('POST', '/auth/totp/enrol/start')).status).toBe(409);
    expect((await b.call('POST', '/auth/totp/enrol/confirm', { code: codeAt(secret, now()) })).status).toBe(
      400,
    );
    // a wrong authenticator code: no session
    const wrong = await b.call('POST', '/auth/totp/verify', { code: wrongCode(secret, now()) });
    expect(wrong).toMatchObject({ status: 400, body: { code: 'totp_invalid' } });
    expect(b.jar.has('__Host-crm_ops_session')).toBe(false);
    expect((await b.me()).status).toBe(401);
    // the right one: a session
    const ok = await b.call('POST', '/auth/totp/verify', { code: codeAt(secret, now()) });
    expect(ok.status).toBe(200);
    expect((await b.me()).body.role).toBe('support');
    // a wrong step-up code: refused, and like the wrong sign-in code it is in the activity log
    clock.advance(STEP);
    expect((await b.call('POST', '/auth/step-up', { code: wrongCode(secret, now()) })).status).toBe(400);
    const refused = (await actions(ok.body.operatorId)).filter((a) => a.result === 'refused');
    expect(refused).toEqual([
      { action: 'session.sign_in', result: 'refused', result_code: 'totp_invalid' },
      { action: 'session.step_up', result: 'refused', result_code: 'totp_invalid' },
    ]);
  });

  it('starting the enrolment again voids the earlier secret; only the newest can be confirmed', async () => {
    const email = 'enrol.twice@ops.example.invalid';
    await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const b = browser();
    await b.start();
    await b.codeRequest(email);
    await b.codeVerify(email, codeOf(email));
    const first = secretOf((await b.call('POST', '/auth/totp/enrol/start')).body);
    const second = secretOf((await b.call('POST', '/auth/totp/enrol/start')).body);
    expect((await b.call('POST', '/auth/totp/enrol/confirm', { code: codeAt(first, now()) })).status).toBe(
      400,
    );
    expect((await b.call('POST', '/auth/totp/enrol/confirm', { code: codeAt(second, now()) })).status).toBe(
      200,
    );
  });

  it('a pre-auth cookie makes at most one session, and a code is accepted once', async () => {
    const email = 'single.use@ops.example.invalid';
    await makeOperator(t.db, keys, { email, role: 'billing', at: now() });
    const { secret } = await firstSignIn(browser(), email, codeOf, now);
    clock.advance(STEP);
    const b = browser();
    await b.start();
    await b.codeRequest(email);
    await b.codeVerify(email, codeOf(email));
    const pre = new Map(b.jar);
    const csrf = b.csrf;
    expect((await b.call('POST', '/auth/totp/verify', { code: codeAt(secret, now()) })).status).toBe(200);
    // the same pre-auth cookie again (another tab, a thief): spent
    const again = browser();
    for (const [k, v] of pre) again.jar.set(k, v);
    again.csrf = csrf;
    clock.advance(STEP);
    const r = await again.call('POST', '/auth/totp/verify', { code: codeAt(secret, now()) });
    expect(r).toMatchObject({ status: 401, body: { code: 'session_required' } });
    // the e-mail code was used up by the first verify
    const c = browser();
    await c.start();
    expect((await c.codeVerify(email, codeOf(email))).body.code).toBe('code_invalid');
  });

  it('an unknown address answers exactly like a known one and gets no mail; its code never works', async () => {
    const known = 'known.same@ops.example.invalid';
    await makeOperator(t.db, keys, { email: known, role: 'owner', at: now() });
    const unknown = 'nobody.here@ops.example.invalid';
    const b = browser('198.51.100.20');
    await b.start();
    const a = await b.codeRequest(known);
    const u = await b.codeRequest(unknown);
    expect({ status: u.status, body: u.body }).toEqual({ status: a.status, body: a.body });
    expect(mailer.operatorCodes.some((m) => m.to === unknown)).toBe(false);
    expect((await b.codeVerify(unknown, '123456')).body.code).toBe('code_invalid');
  });

  it('a staff (crm-local) address is not an operator: no code, no way in', async () => {
    const tenant = await makeTenant(t.db, 'Ops Staff Probe');
    const staff = 'staff.person@clinic.example.invalid';
    await addStaffMember(t.db, keys, { tenantId: tenant.tenantId, email: staff });
    const b = browser('198.51.100.21');
    await b.start();
    expect((await b.codeRequest(staff)).status).toBe(202);
    expect(mailer.operatorCodes.some((m) => m.to === staff)).toBe(false);
  });
});

describe('disabled operators and ended sessions', () => {
  it('a disabled operator gets no code, cannot finish a sign-in begun before, and their sessions end at once', async () => {
    const email = 'to.disable@ops.example.invalid';
    const { operatorId } = await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const signedIn = browser();
    const { secret } = await firstSignIn(signedIn, email, codeOf, now);
    clock.advance(STEP);
    const half = browser();
    await half.start();
    await half.codeRequest(email);
    await half.codeVerify(email, codeOf(email));

    expect(await t.db.withPlatform((tx) => disableOperator(tx, operatorId, now()))).toBe(true);
    expect(await sessionEnd(operatorId)).toEqual(['disabled']);
    expect((await signedIn.me()).body.code).toBe('session_required');
    const finish = await half.call('POST', '/auth/totp/verify', { code: codeAt(secret, now()) });
    expect(finish).toMatchObject({ status: 401, body: { code: 'session_required' } });
    const before = mailer.operatorCodes.length;
    const again = browser('198.51.100.30');
    await again.start();
    expect((await again.codeRequest(email)).status).toBe(202);
    expect(mailer.operatorCodes.length).toBe(before);
  });

  it('a role change ends the sessions too', async () => {
    const email = 'role.change@ops.example.invalid';
    const { operatorId } = await makeOperator(t.db, keys, { email, role: 'support', at: now() });
    const b = browser();
    await firstSignIn(b, email, codeOf, now);
    await t.db.withPlatform((tx) => changeOperatorRole(tx, operatorId, 'billing', now()));
    expect((await b.me()).status).toBe(401);
    expect(await sessionEnd(operatorId)).toEqual(['role_changed']);
  });

  it('an authenticator reset (ops:reset-second-factor) ends the sessions, and the next sign-in enrols again', async () => {
    const email = 'factor.reset@ops.example.invalid';
    const { operatorId, identityId } = await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const b = browser();
    await firstSignIn(b, email, codeOf, now);
    const root = await t.raw('postgres');
    const resetter = '0193f1a0-0000-7000-8000-00000000abcd';
    await root.query(
      'insert into iam.identity (id, issuer, subject) values ($1, $2, $3) on conflict do nothing',
      [resetter, 'https://id.ops.test.invalid', 'resetter'],
    );
    await resetSecondFactor(t.db, {
      targetIdentityId: identityId,
      operatorIdentityId: resetter,
      ticketCode: 'OPS-1234',
      reasonCode: 'lost_phone',
      now: now(),
      operatorIssuers: ['https://id.ops.test.invalid'],
    });
    expect((await b.me()).status).toBe(401);
    expect(await sessionEnd(operatorId)).toEqual(['factor_reset']);
    const c = browser();
    await c.start();
    await c.codeRequest(email);
    expect((await c.codeVerify(email, codeOf(email))).body.next).toBe('totp_enrol');
  });

  it('30 minutes without a request ends a session; requests keep it alive until 8 hours', async () => {
    const email = 'idle.end@ops.example.invalid';
    const { operatorId } = await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const b = browser();
    const { secret } = await firstSignIn(b, email, codeOf, now);
    // keep it busy: a request every 20 minutes for 7 h 40 min
    for (let i = 0; i < 23; i++) {
      clock.advance(20 * 60_000);
      expect((await b.me()).status, `request ${i}`).toBe(200);
    }
    clock.advance(20 * 60_000 + 1); // past 8 hours
    expect((await b.me()).status).toBe(401);
    const c = browser();
    await signIn(c, email, codeOf, () => codeAt(secret, now()));
    clock.advance(OPS_SESSION_IDLE_MS + 60_001);
    expect((await c.me()).status).toBe(401);
    expect(await sessionEnd(operatorId)).toEqual(['overall', 'idle']);
  });

  it('sign-out ends the session and clears the cookies', async () => {
    const email = 'sign.out@ops.example.invalid';
    const { operatorId } = await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const b = browser();
    await firstSignIn(b, email, codeOf, now);
    const out = await b.call('POST', '/auth/sign-out');
    expect(out.status).toBe(204);
    expect(out.setCookies.every((c) => /Max-Age=0/.test(c))).toBe(true);
    expect((await b.me()).status).toBe(401);
    expect(await sessionEnd(operatorId)).toEqual(['logout']);
  });
});

describe('session isolation both ways', () => {
  it('an ops session is refused on /v1, a CRM session is refused on /ops/v1', async () => {
    const email = 'isolation.both@ops.example.invalid';
    await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const b = browser();
    const { res } = await firstSignIn(b, email, codeOf, now);
    expect(res.status).toBe(200);
    const opsCookie = b.cookieHeader() as string;
    // the ops session on a CRM route of the CRM address: the same 401 as no session
    const crmAddr = await api.server.app.inject({
      method: 'GET',
      url: '/v1/locations',
      headers: { host: '127.0.0.1', cookie: opsCookie },
    });
    expect(crmAddr.statusCode).toBe(401);
    expect(JSON.parse(crmAddr.body).code).toBe('unauthenticated');
    // on the ops address /v1 does not exist at all (defence in depth): the plain unknown-route 404
    const unknown = await api.server.app.inject({
      method: 'GET',
      url: '/no/such/route',
      headers: { host: OPS_HOST },
    });
    for (const url of [
      '/v1/locations',
      '/v1/auth/session',
      '/v1',
      '/%761/locations',
      '/%76%31/auth/session',
    ]) {
      const r = await api.server.app.inject({
        method: 'GET',
        url,
        headers: { host: OPS_HOST, cookie: opsCookie },
      });
      expect(r.statusCode, url).toBe(404);
      expect(r.body).toBe(unknown.body);
    }
    // a CRM session on an ops route
    const tenant = await makeTenant(t.db, 'Ops Isolation');
    const crm = await makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, now());
    const r = await api.server.app.inject({
      method: 'GET',
      url: '/ops/v1/me',
      headers: { host: OPS_HOST, cookie: `__Host-crm_session=${crm}` },
    });
    expect(r.statusCode).toBe(401);
    expect(JSON.parse(r.body).code).toBe('session_required');
    // the CRM session value pasted into the ops cookie is not an ops session either
    const pasted = await api.server.app.inject({
      method: 'GET',
      url: '/ops/v1/me',
      headers: { host: OPS_HOST, cookie: `__Host-crm_ops_session=${crm}` },
    });
    expect(pasted.statusCode).toBe(401);
  });

  it('on any other address the ops routes answer exactly like an unknown route', async () => {
    const unknown = await api.server.app.inject({
      method: 'GET',
      url: '/no/such/route',
      headers: { host: 'crm.test' },
    });
    for (const host of ['crm.test', 'ops.console.test', 'OPS.console.test:8444']) {
      for (const [method, url] of [
        ['GET', '/ops/v1/auth/start'],
        ['GET', '/ops/v1/me'],
        ['POST', '/ops/v1/auth/code-request'],
        ['GET', '/ops/v1/nothing'],
      ] as const) {
        const r = await api.server.app.inject({
          method,
          url,
          headers: { host, 'x-forwarded-host': OPS_HOST },
        });
        expect(r.statusCode, `${host} ${url}`).toBe(404);
        expect(r.body).toBe(unknown.body);
      }
    }
  });
});

describe('brute force and CSRF', () => {
  it('code requests: 5 per address, 20 per internet address in 15 minutes, the same for unknown addresses', async () => {
    const b = browser('203.0.113.50');
    await b.start();
    for (let i = 0; i < 5; i++)
      expect((await b.codeRequest('limit.one@ops.example.invalid')).status).toBe(202);
    const sixth = await b.codeRequest('limit.one@ops.example.invalid');
    expect(sixth.status).toBe(429);
    expect(sixth.body).toMatchObject({ code: 'rate_limited', retryAfterSeconds: expect.any(Number) });
    expect(sixth.headers['retry-after']).toBeDefined();
    // the same internet address, other addresses: 15 more (the refused one was not counted), then refused
    for (let i = 0; i < 15; i++)
      expect((await b.codeRequest(`limit.${i}.x@ops.example.invalid`)).status).toBe(202);
    expect((await b.codeRequest('limit.last@ops.example.invalid')).status).toBe(429);
    // another internet address is not affected
    const other = browser('203.0.113.51');
    await other.start();
    expect((await other.codeRequest('limit.last@ops.example.invalid')).status).toBe(202);
    clock.advance(15 * 60_000 + 1_000);
  });

  it('another internet address is not locked out by one that hit the address limit; blocked requests keep the newest code', async () => {
    const email = 'pair.limit@ops.example.invalid';
    await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const a = browser('203.0.113.90');
    await a.start();
    for (let i = 0; i < 5; i++) expect((await a.codeRequest(email)).status).toBe(202);
    const newest = codeOf(email);
    for (let i = 0; i < 3; i++) expect((await a.codeRequest(email)).status).toBe(429);
    expect(codeOf(email)).toBe(newest); // no new code was made while blocked
    const elsewhere = browser('203.0.113.91');
    await elsewhere.start();
    expect((await elsewhere.codeRequest(email)).status).toBe(202);
    expect(codeOf(email)).not.toBe(newest);
    // the newest code works from the other address
    expect((await elsewhere.codeVerify(email, codeOf(email))).status).toBe(200);
    clock.advance(15 * 60_000 + 1_000);
  });

  it('the address ceiling: 50 requests in 15 minutes from many internet addresses, then refused everywhere', async () => {
    const email = 'ceiling.limit@ops.example.invalid';
    for (let ip = 0; ip < 10; ip++) {
      const b = browser(`198.18.0.${ip + 1}`);
      await b.start();
      for (let i = 0; i < 5; i++) expect((await b.codeRequest(email)).status, `${ip}/${i}`).toBe(202);
    }
    const late = browser('198.18.0.99');
    await late.start();
    expect((await late.codeRequest(email)).status).toBe(429);
    clock.advance(15 * 60_000 + 1_000);
  });

  it('a browser the operator signed in from is not held by the address ceiling (the known-device cookie)', async () => {
    const email = 'known.device@ops.example.invalid';
    await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const mine = browser('198.19.0.200');
    const { res } = await firstSignIn(mine, email, codeOf, now);
    expect(
      res.setCookies.some((c) =>
        /^__Host-crm_ops_known=k1\.[^;]+; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000$/.test(
          c,
        ),
      ),
    ).toBe(true);
    expect(mine.jar.has('__Host-crm_ops_known')).toBe(true);
    for (let ip = 0; ip < 10; ip++) {
      const b = browser(`198.19.0.${ip + 1}`);
      await b.start();
      for (let i = 0; i < 5; i++) await b.codeRequest(email);
    }
    const stranger = browser('198.19.0.150');
    await stranger.start();
    expect((await stranger.codeRequest(email)).status).toBe(429);
    // the operator's own browser, now from yet another internet address: still served
    const travelling = browser('198.19.0.151');
    travelling.jar.set('__Host-crm_ops_known', mine.jar.get('__Host-crm_ops_known') as string);
    await travelling.start();
    expect((await travelling.codeRequest(email)).status).toBe(202);
    expect((await travelling.codeVerify(email, codeOf(email))).status).toBe(200);
    clock.advance(15 * 60_000 + 1_000);
  });

  it('wrong e-mail codes: 10 per address, then even the right code is refused; 30 per internet address', async () => {
    const email = 'guess.code@ops.example.invalid';
    await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const b = browser('203.0.113.60');
    await b.start();
    await b.codeRequest(email);
    const right = codeOf(email);
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 10; i++) expect((await b.codeVerify(email, wrong)).status).toBe(400);
    expect((await b.codeVerify(email, right)).status).toBe(429);
    // per internet address: 30 wrong codes across addresses
    const c = browser('203.0.113.61');
    await c.start();
    for (let i = 0; i < 30; i++) await c.codeVerify(`spray.${i}@ops.example.invalid`, '000000');
    expect((await c.codeVerify('spray.last@ops.example.invalid', '000000')).status).toBe(429);
    clock.advance(15 * 60_000 + 1_000);
  });

  it('wrong authenticator codes: 10 per operator, then even the right one is refused; 30 per internet address', async () => {
    const email = 'guess.totp@ops.example.invalid';
    const { operatorId: guessed } = await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const { secret } = await firstSignIn(browser(), email, codeOf, now);
    clock.advance(STEP);
    const b = browser('203.0.113.70');
    await b.start();
    await b.codeRequest(email);
    await b.codeVerify(email, codeOf(email));
    for (let i = 0; i < 10; i++)
      expect((await b.call('POST', '/auth/totp/verify', { code: wrongCode(secret, now()) })).status).toBe(
        400,
      );
    const blocked = await b.call('POST', '/auth/totp/verify', { code: codeAt(secret, now()) });
    expect(blocked).toMatchObject({ status: 429, body: { code: 'rate_limited' } });
    for (let i = 0; i < 3; i++) await b.call('POST', '/auth/totp/verify', { code: codeAt(secret, now()) });
    // retries while blocked: one rate_limited row in the window, not one per try
    expect((await actions(guessed)).filter((a) => a.result_code === 'rate_limited')).toHaveLength(1);
    clock.advance(15 * 60_000 + 1_000);

    // per internet address: three operators' wrong codes from one address add up to 30; a fourth operator's RIGHT code
    // from that address is then refused, although that operator has no wrong code of its own
    const ip = '203.0.113.71';
    const operators: { email: string; secret: Buffer }[] = [];
    for (let n = 0; n < 4; n++) {
      const e = `spray.totp.${n}@ops.example.invalid`;
      await makeOperator(t.db, keys, { email: e, role: 'owner', at: now() });
      operators.push({ email: e, secret: (await firstSignIn(browser(), e, codeOf, now)).secret });
    }
    clock.advance(STEP);
    const tryFrom = async (o: { email: string }) => {
      const x = browser(ip);
      await x.start();
      await x.codeRequest(o.email);
      await x.codeVerify(o.email, codeOf(o.email));
      return x;
    };
    for (const o of operators.slice(0, 3)) {
      const x = await tryFrom(o);
      for (let i = 0; i < 10; i++)
        await x.call('POST', '/auth/totp/verify', { code: wrongCode(o.secret, now()) });
    }
    const last = operators[3] as { email: string; secret: Buffer };
    const y = await tryFrom(last);
    expect((await y.call('POST', '/auth/totp/verify', { code: codeAt(last.secret, now()) })).status).toBe(
      429,
    );
    expect((await browser().call('GET', '/auth/start')).status).toBe(200);
    clock.advance(15 * 60_000 + 1_000);
  });

  it('CSRF: the code routes need the start token, the authenticator routes the pre-auth token, the rest the session token', async () => {
    const email = 'csrf.check@ops.example.invalid';
    await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const b = browser('203.0.113.80');
    expect((await b.codeRequest(email)).body.code).toBe('csrf_failed'); // no start token yet
    expect((await b.call('POST', '/auth/code-request', { email }, { csrf: 'forged.token' })).body.code).toBe(
      'csrf_failed',
    );
    const start = (await b.start()).body.csrfToken as string;
    // a form post (not JSON) is refused before anything
    const form = await b.call('POST', '/auth/code-request', undefined, {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(form.status).toBe(422);
    await b.codeRequest(email);
    await b.codeVerify(email, codeOf(email));
    // the start token is not the pre-auth token
    expect((await b.call('POST', '/auth/totp/enrol/start', undefined, { csrf: start })).body.code).toBe(
      'csrf_failed',
    );
    expect((await b.call('POST', '/auth/totp/enrol/start', undefined, { csrf: null })).body.code).toBe(
      'csrf_failed',
    );
    const e = await b.call('POST', '/auth/totp/enrol/start');
    const secret = secretOf(e.body);
    await b.call('POST', '/auth/totp/enrol/confirm', { code: codeAt(secret, now()) });
    clock.advance(STEP);
    // after sign-in: the session's token; the start token or none is refused, GET needs none
    expect(
      (await b.call('POST', '/auth/step-up', { code: codeAt(secret, now()) }, { csrf: start })).body.code,
    ).toBe('csrf_failed');
    expect((await b.call('POST', '/auth/sign-out', undefined, { csrf: null })).body.code).toBe('csrf_failed');
    expect((await b.me()).status).toBe(200);
    const up = await b.call('POST', '/auth/step-up', { code: codeAt(secret, now()) });
    expect(up.status).toBe(200);
    expect(up.body.stepUpValidUntil).toBe(new Date(now().getTime() + 10 * 60_000).toISOString());
  });
});
