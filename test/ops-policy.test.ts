// M17-04 (PADR-102 point 6): the one ops permission point. What must hold (the criteria of M17-04):
//   - every /ops/v1 route is in the policy table (a route without an action, or with an action the table lacks, fails
//     here, and so the build); the routes, their actions and api/ops-openapi.yaml agree both ways;
//   - a sensitive action without a recent authenticator code is refused (403 step_up_required), and goes through after
//     the step-up; a role that may not is refused (403 role_forbidden); every refusal is in the activity log;
//   - the role table says what PADR-102 point 6 says (owner everything; support no money, plans, state or our team;
//     billing money and the decision-due list only).
// Synthetic data only.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { opsPlatformRoutes } from '../src/app/ops-platform-routes.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { OpsRoutes } from '../src/platform/http/ops/router.ts';
import { decideOps, OPS_ACTIONS, runPlatformAction } from '../src/platform/ops/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';
import { codeAt } from './support/second-factor.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T12:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const codeOf = (email: string) => mailer.operatorCodeFor(email);

// a sensitive route the way a later task adds one: through the router, with a step-up action, logging through the helper
let closed = 0;
const probe: OpsRoutes = (r) =>
  r.route<{ reason: string }>(
    'POST',
    '/probe/businesses/:id/close',
    'business.close',
    {
      schema: {
        body: {
          type: 'object',
          required: ['reason'],
          properties: { reason: { type: 'string' }, ticket: { type: 'string' } },
        },
      },
    },
    async (_req, reply, ctx) => {
      await runPlatformAction(
        r.deps.db,
        r.deps.clock,
        ctx.actor,
        { action: 'business.close', reasonCode: ctx.reason },
        async () => {
          closed++;
        },
      );
      return reply.code(200).send({ done: true });
    },
  );

let t: TestDb;
let api: ApiHarness;
let probeApi: ApiHarness;
let ip = 0;
const browser = (h: ApiHarness) => new OpsBrowser(h.server.app, { ip: `10.40.0.${++ip}` });

beforeAll(async () => {
  t = await createTestDb();
  // the routes the composition root adds (the contract check below covers them too)
  const platform = opsPlatformRoutes({
    catalogue: buildPermissionCatalogue(),
    signupDailyCap: 200,
    keyInDeployment: () => false,
    configView: () => [],
    sender: null,
  });
  api = await startApi(t.db, clock, {
    ops: { host: OPS_HOST, identityKeys: keys, mailer, routes: [platform] },
  });
  probeApi = await startApi(t.db, clock, {
    ops: { host: OPS_HOST, identityKeys: keys, mailer, routes: [probe] },
  });
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await probeApi?.stop();
  await t?.dispose();
});

describe('every ops route is in the policy table and in api/ops-openapi.yaml', () => {
  // the ONLY routes without the permission point, pinned here as well as in the router
  const PUBLIC = [
    'GET /ops/v1/auth/start',
    'POST /ops/v1/auth/code-request',
    'POST /ops/v1/auth/code-verify',
    'POST /ops/v1/auth/totp/enrol/start',
    'POST /ops/v1/auth/totp/enrol/confirm',
    'POST /ops/v1/auth/totp/verify',
    'POST /ops/v1/auth/sign-out',
  ].sort();

  it('every route went through the permission point except the pinned public ones, and the contract lists exactly these', async () => {
    for (const h of [api, probeApi]) {
      await h.server.app.ready();
      const routes = h.server.opsRoutes;
      expect(routes.length).toBeGreaterThanOrEqual(9);
      // the marker is set only inside router.route(): a route registered any other way has none and fails here
      expect(
        routes
          .filter((r) => !r.policy)
          .map((r) => `${r.method} ${r.url}`)
          .sort(),
      ).toEqual(PUBLIC);
      const unknown = routes.filter((r) => r.policy && !(r.action && Object.hasOwn(OPS_ACTIONS, r.action)));
      expect(unknown).toEqual([]);
    }

    // biome-ignore lint/suspicious/noExplicitAny: loose YAML
    const doc = yaml.load(readFileSync('api/ops-openapi.yaml', 'utf8')) as any;
    const inContract = Object.entries(doc.paths as Record<string, Record<string, Record<string, unknown>>>)
      .flatMap(([path, ops]) =>
        Object.entries(ops).map(([method, op]) => ({
          key: `${method.toUpperCase()} /ops/v1${path.replace(/\{(\w+)\}/g, ':$1')}`,
          action: (op['x-ops-action'] as string | undefined) ?? null,
          policy: op['x-ops-public'] !== true,
        })),
      )
      .sort((a, b) => a.key.localeCompare(b.key));
    const inCode = api.server.opsRoutes
      .map((r) => ({ key: `${r.method} ${r.url}`, action: r.action, policy: r.policy }))
      .sort((a, b) => a.key.localeCompare(b.key));
    expect(inCode).toEqual(inContract);
  });

  it('a route with an action the table lacks, or a public route outside the pinned list, is refused when registered', async () => {
    const bad: OpsRoutes = (r) => r.route('GET', '/bad', 'not.in_table', {}, async () => ({}));
    const h = await startApi(t.db, clock, {
      ops: { host: OPS_HOST, identityKeys: keys, mailer, routes: [bad] },
    }).catch((e: Error) => e);
    expect(h).toBeInstanceOf(Error);
    expect(String(h)).toMatch(/not in the policy table/);
    const sneaky: OpsRoutes = (r) => r.publicRoute('GET', '/businesses', {}, async () => ({}));
    const h2 = await startApi(t.db, clock, {
      ops: { host: OPS_HOST, identityKeys: keys, mailer, routes: [sneaky] },
    }).catch((e: Error) => e);
    expect(h2).toBeInstanceOf(Error);
    expect(String(h2)).toMatch(/not one of the pinned public ops routes/);
  });
});

describe('the role table (PADR-102 point 6)', () => {
  const fresh = { stepUpAt: new Date('2026-12-26T12:00:00Z') };
  const at = new Date('2026-12-26T12:01:00Z');
  const decide = (action: string, role: 'owner' | 'support' | 'billing', input = {}, stepUp = fresh) =>
    decideOps(action, { role, ...stepUp }, input, at);

  it('owner may do every action; support and billing only theirs; an unknown action is refused for all', () => {
    for (const action of Object.keys(OPS_ACTIONS))
      expect(decide(action, 'owner', { reason: 'ticket_request', ticket: 'OPS-1' }).allowed, action).toBe(
        true,
      );
    const supportMayNot = [
      'plan.set',
      'business.state_change',
      'business.close',
      'business.restore',
      'bundle.record',
      'payment.record',
      'provider.keys_set',
      'operator.invite',
      'operator.read',
      'activity.read',
      'settings.change',
    ];
    for (const a of supportMayNot)
      expect(decide(a, 'support', { reason: 'x', ticket: 'OPS-1' }), a).toEqual({
        allowed: false,
        code: 'role_forbidden',
      });
    const billingMayNot = [
      'business.create',
      'business.state_change',
      'staff.second_factor_reset',
      'support_access.request',
      'provider.keys_set',
      'operator.invite',
      'settings.change',
      'founder_look.start',
    ];
    for (const a of billingMayNot)
      expect(decide(a, 'billing', { reason: 'x', ticket: 'OPS-1' }), a).toEqual({
        allowed: false,
        code: 'role_forbidden',
      });
    for (const a of ['bundle.record', 'payment.record', 'payment_link.create', 'decision_due.read'])
      expect(decide(a, 'billing', { reason: 'renewal' }).allowed, a).toBe(true);
    for (const a of ['business.create', 'staff.second_factor_reset', 'decision_due.read'])
      expect(decide(a, 'support', { reason: 'help', ticket: 'OPS-12' }).allowed, a).toBe(true);
    expect(decide('everything.at_once', 'owner')).toEqual({ allowed: false, code: 'role_forbidden' });
  });

  it('reason and ticket are checked before the step-up; the step-up holds 10 minutes', () => {
    expect(decide('business.close', 'owner', {})).toMatchObject({
      allowed: false,
      code: 'validation_failed',
      errors: [{ field: 'reason', code: 'required' }],
    });
    expect(decide('staff.second_factor_reset', 'owner', { reason: 'Free Text!' })).toMatchObject({
      code: 'validation_failed',
      errors: [
        { field: 'reason', code: 'format' },
        { field: 'ticket', code: 'required' },
      ],
    });
    expect(decide('business.close', 'owner', { reason: 'closing' }, { stepUpAt: null as never })).toEqual({
      allowed: false,
      code: 'step_up_required',
    });
    const old = { stepUpAt: new Date(at.getTime() - 10 * 60_000 - 1) };
    expect(decide('business.close', 'owner', { reason: 'closing' }, old).allowed).toBe(false);
    const recent = { stepUpAt: new Date(at.getTime() - 10 * 60_000 + 1000) };
    expect(decide('business.close', 'owner', { reason: 'closing' }, recent)).toEqual({
      allowed: true,
      reason: 'closing',
      ticket: null,
    });
  });
});

describe('a sensitive action over HTTP', () => {
  it('without a recent authenticator code: 403 step_up_required (logged); after the step-up it runs, once', async () => {
    const email = 'owner.stepup@ops.example.invalid';
    const { operatorId } = await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    const b = browser(probeApi);
    const { secret } = await firstSignIn(b, email, codeOf, now);
    clock.advance(11 * 60_000); // the sign-in's code is no longer fresh
    const path = '/probe/businesses/0193f1a0-0000-7000-8000-000000000001/close';
    const refused = await b.call('POST', path, { reason: 'customer_left' });
    expect(refused).toMatchObject({ status: 403, body: { code: 'step_up_required', stepUpRequired: true } });
    expect(closed).toBe(0);
    expect((await b.call('POST', '/auth/step-up', { code: codeAt(secret, now()) })).status).toBe(200);
    const ok = await b.call('POST', path, { reason: 'customer_left' });
    expect(ok).toMatchObject({ status: 200, body: { done: true } });
    expect(closed).toBe(1);
    const root = await t.raw('postgres');
    const rows = (
      await root.query(
        `select action, result, result_code, reason_code from platform.operator_action
          where operator_id = $1 and action = 'business.close' order by at, id`,
        [operatorId],
      )
    ).rows;
    expect(rows).toEqual([
      {
        action: 'business.close',
        result: 'refused',
        result_code: 'step_up_required',
        reason_code: 'customer_left',
      },
      { action: 'business.close', result: 'done', result_code: null, reason_code: 'customer_left' },
    ]);
  });

  it('the wrong role is refused (logged) even with a fresh code; no session and a CRM session are 401', async () => {
    const email = 'support.close@ops.example.invalid';
    const { operatorId } = await makeOperator(t.db, keys, { email, role: 'support', at: now() });
    const b = browser(probeApi);
    await firstSignIn(b, email, codeOf, now);
    const path = '/probe/businesses/0193f1a0-0000-7000-8000-000000000002/close';
    expect(await b.call('POST', path, { reason: 'customer_left' })).toMatchObject({
      status: 403,
      body: { code: 'role_forbidden' },
    });
    const root = await t.raw('postgres');
    expect(
      (
        await root.query(
          `select result_code from platform.operator_action where operator_id = $1 and action = 'business.close'`,
          [operatorId],
        )
      ).rows,
    ).toEqual([{ result_code: 'role_forbidden' }]);
    expect((await browser(probeApi).call('POST', path, { reason: 'x' }, { csrf: 'x' })).status).toBe(401);
    // no session and a body the schema refuses: still 401 (the session is checked before the body)
    expect((await browser(probeApi).call('POST', path, { nothing: true }, { csrf: 'x' })).status).toBe(401);
    const tenant = await makeTenant(t.db, 'Ops Policy CRM');
    const crm = await makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, now());
    const r = await probeApi.server.app.inject({
      method: 'POST',
      url: `/ops/v1${path}`,
      headers: { host: OPS_HOST, cookie: `__Host-crm_session=${crm}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ reason: 'x' }),
    });
    expect(r.statusCode).toBe(401);
    expect(closed).toBe(1);
  });
});
