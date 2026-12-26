// M17-08/09/10 (PADR-031, PADR-097, PADR-098, PADR-102): the business actions of the operator console. What must hold:
//   - each route answers the right role, refuses the wrong role (403 role_forbidden) and a CRM session (401);
//   - plan and limits: set-plan's function; an override outside the bounds is refused by the panel AND by the database;
//     the plan editor refuses a value outside its own bounds, and the database refuses it again (plan_guard);
//   - state: an illegal change is refused exactly as the command refuses it (illegal_transition, clinic_phone_missing);
//     a suspension sets the decision day and on day 30 nothing changes by itself; Needs a decision lists it; the daily
//     mail goes once a day to active owners only, with counts and a link and no business name or id;
//   - close account and moves: owner only and only with a fresh step-up; the steps keep their order, and the business's
//     own confirmation (the checksum) cannot be skipped;
//   - every action is in the activity log ('attempted' then the result; a dry run 'preview').
// Synthetic data only; keys are made at run time.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lifecycleImpactPorts, registerLifecycleNotices } from '../src/app/lifecycle-notices.ts';
import { registerTenantExport } from '../src/app/tenant-export.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { createFiles } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import type { OpsActionPorts } from '../src/platform/ops/action-ports.ts';
import { sendDecisionDueMail } from '../src/platform/ops/decision-due-mail.ts';
import type { OperatorRole } from '../src/platform/ops/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser, signIn } from './support/ops.ts';
import { codeAt } from './support/second-factor.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T10:00:00Z');
const now = () => clock.now();
const opsMailer = new OutboxMailer();
const dir = mkdtempSync(join(tmpdir(), 'crm-ops-actions-'));
const files = createFiles({ dir, encryptionKey: randomBytes(32) });

let t: TestDb;
let api: ApiHarness;
let ip = 0;
let crmCookie = '';
const browsers = new Map<OperatorRole, OpsBrowser>();
const secrets = new Map<OperatorRole, Buffer>();
const as = (role: OperatorRole) => browsers.get(role) as OpsBrowser;
const emailOf = (role: OperatorRole) => `${role}.actions@ops.example.invalid`;
let biz: { tenantId: string; adminMembershipId?: string | undefined };
let closing: { tenantId: string; adminMembershipId?: string | undefined };
let closingAdmin = '';
const why = { reason: 'customer_request', ticket: 'OPS-17' };

const rows = (tenantId: string) =>
  t.db.withPlatform(
    async ({ db }) =>
      (
        await sql<{ action: string; result: string; result_code: string | null }>`
        select action, result, result_code from platform.operator_action where business_id = ${tenantId}
         order by at, id`.execute(db)
      ).rows,
  );
let rootClient: Awaited<ReturnType<TestDb['raw']>> | undefined;
const stateOf = async (tenantId: string) => {
  rootClient ??= await t.raw('postgres');
  const r = await rootClient.query(
    `select state, mode, decision_due_on::text as decision_due_on from platform.tenant where id = $1`,
    [tenantId],
  );
  return r.rows[0] as { state: string; mode: string; decision_due_on: string | null };
};

async function signedIn(role: OperatorRole): Promise<void> {
  await makeOperator(t.db, keys, { email: emailOf(role), role, at: now() });
  const br = new OpsBrowser(api.server.app, { ip: `10.63.0.${++ip}` });
  const { secret } = await firstSignIn(br, emailOf(role), (e) => opsMailer.operatorCodeFor(e), now);
  browsers.set(role, br);
  secrets.set(role, secret);
}
/** a fresh sign-in (after the clock moved past the session's idle time) */
async function again(role: OperatorRole): Promise<void> {
  const br = new OpsBrowser(api.server.app, { ip: `10.63.1.${++ip}` });
  const r = await signIn(
    br,
    emailOf(role),
    (e) => opsMailer.operatorCodeFor(e),
    () => codeAt(secrets.get(role) as Buffer, now()),
  );
  expect(r.status).toBe(200);
  browsers.set(role, br);
}
const stepUp = (role: OperatorRole) =>
  as(role).call('POST', '/auth/step-up', { code: codeAt(secrets.get(role) as Buffer, now()) });

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  const registry = buildRuntime(clock).registry;
  registerLifecycleNotices(registry, { clock });
  registerTenantExport(registry, { db: t.db, clock, files });
  const actions: OpsActionPorts = {
    registry,
    impact: lifecycleImpactPorts,
    permissions: registerConversationPermissions(platformPermissions()),
    files,
    outside: () => [],
  };
  api = await startApi(t.db, clock, {
    registry,
    files,
    ops: { host: OPS_HOST, identityKeys: keys, mailer: opsMailer, actions },
  });
  for (const role of ['owner', 'support', 'billing'] as const) await signedIn(role);
  biz = await makeTenant(t.db, 'Actions Co');
  closing = await makeTenant(t.db, 'Closing Co');
  const admin = await addStaffMember(t.db, keys, {
    tenantId: closing.tenantId,
    email: 'closing.admin@example.invalid',
  });
  await grantPermissions(t.db, closing.tenantId, { kind: 'membership', id: admin.membershipId }, [
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
    'roles.manage',
  ]);
  closingAdmin = admin.membershipId;
  const crm = await makeTenant(t.db, 'Actions CRM Caller');
  crmCookie = await makeSession(t.db, crm.tenantId, crm.adminMembershipId as string, now());
}, 180_000);
afterAll(async () => {
  await rootClient?.end?.();
  await api?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe('who may call each route', () => {
  const routes = (): [
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body: unknown,
    roles: OperatorRole[],
  ][] => [
    ['GET', '/plans', undefined, ['owner', 'support', 'billing']],
    ['GET', `/businesses/${biz.tenantId}/plan`, undefined, ['owner', 'support', 'billing']],
    ['GET', '/decision-due', undefined, ['owner', 'support', 'billing']],
    ['POST', `/businesses/${biz.tenantId}/plan/preview`, { planCode: 'plan2' }, ['owner']],
    ['POST', `/businesses/${biz.tenantId}/state/start_maintenance/preview`, {}, ['owner']],
    ['GET', `/businesses/${biz.tenantId}/close`, undefined, ['owner']],
  ];
  it('the right roles get 200; the others 403 role_forbidden; a CRM session and no session 401', async () => {
    for (const [method, path, body, roles] of routes()) {
      for (const role of ['owner', 'support', 'billing'] as const) {
        const r = await as(role).call(method, path, body);
        if (roles.includes(role))
          expect(r.status, `${role} ${method} ${path} ${JSON.stringify(r.body)}`).toBe(200);
        else
          expect(r, `${role} ${method} ${path}`).toMatchObject({
            status: 403,
            body: { code: 'role_forbidden' },
          });
      }
      const anon = new OpsBrowser(api.server.app, { ip: `10.63.2.${++ip}` });
      expect((await anon.call(method, path, body, { csrf: 'x' })).status).toBe(401);
      const crm = await api.server.app.inject({
        method,
        url: `/ops/v1${path}`,
        headers: {
          host: OPS_HOST,
          cookie: `__Host-crm_session=${crmCookie}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
      });
      expect(crm.statusCode, `${method} ${path}`).toBe(401);
    }
  });

  it('the writes are owner only, refused for support and billing and logged', async () => {
    const writes: [method: 'POST' | 'PUT', path: string, body: unknown][] = [
      ['POST', `/businesses/${biz.tenantId}/plan`, { planCode: 'plan2', ...why }],
      ['PUT', '/plans/plan9', { limits: {}, bounds: {}, reason: 'new_plan' }],
      ['POST', `/businesses/${biz.tenantId}/state/suspend`, why],
      ['POST', `/businesses/${biz.tenantId}/close/request`, why],
      [
        'POST',
        '/moves/cancel_move',
        { fromBusinessId: biz.tenantId, toBusinessId: closing.tenantId, ...why },
      ],
    ];
    for (const [method, path, body] of writes)
      for (const role of ['support', 'billing'] as const)
        expect(await as(role).call(method, path, body), `${role} ${path}`).toMatchObject({
          status: 403,
          body: { code: 'role_forbidden' },
        });
    // the router logs a permission refusal under the action (the business is not read before the permission)
    const refused = await t.db.withPlatform(async ({ db }) =>
      Number(
        (
          await sql<{ n: number }>`select count(*)::int as n from platform.operator_action
            where result = 'refused' and result_code = 'role_forbidden'
              and action in ('plan.set', 'plan.edit', 'business.state_change', 'business.close', 'business.move_connections')`.execute(
            db,
          )
        ).rows[0]?.n,
      ),
    );
    expect(refused).toBeGreaterThanOrEqual(10);
    expect(await stateOf(biz.tenantId)).toMatchObject({ state: 'active' });
  });

  it('an unknown or malformed business id is 404', async () => {
    for (const id of [uuidv7(), 'not-an-id'])
      expect(await as('owner').call('GET', `/businesses/${id}/plan`)).toMatchObject({ status: 404 });
  });
});

describe('plan and limits (M17-08)', () => {
  it('moves a business to plan 2 through set-plan, with a preview and the audit row', async () => {
    const pre = await as('owner').call('POST', `/businesses/${biz.tenantId}/plan/preview`, {
      planCode: 'plan2',
      overrides: { staff: 250 },
    });
    expect(pre).toMatchObject({
      status: 200,
      body: { planCode: 'plan2', limits: { staff: 250, locations: 10 } },
    });
    expect((await as('owner').call('GET', `/businesses/${biz.tenantId}/plan`)).body.planCode).toBe('plan1');

    const r = await as('owner').call('POST', `/businesses/${biz.tenantId}/plan`, {
      planCode: 'plan2',
      overrides: { staff: 250 },
      ...why,
    });
    expect(r).toMatchObject({ status: 200, body: { planCode: 'plan2', overrides: { staff: 250 } } });
    const read = await as('support').call('GET', `/businesses/${biz.tenantId}/plan`);
    expect(read.body).toMatchObject({ planCode: 'plan2', overrides: { staff: 250 }, limits: { staff: 250 } });
    const log = (await rows(biz.tenantId)).filter((x) => x.action === 'plan.set');
    expect(log.map((x) => x.result)).toEqual(expect.arrayContaining(['preview', 'attempted', 'done']));
  });

  it('an override outside the bounds is refused by the panel and by the database', async () => {
    const r = await as('owner').call('POST', `/businesses/${biz.tenantId}/plan`, {
      planCode: 'plan2',
      overrides: { staff: 999_999 },
      ...why,
    });
    expect(r).toMatchObject({
      status: 422,
      body: { code: 'validation_failed', errors: [{ field: 'overrides', code: 'override_out_of_bounds' }] },
    });
    expect(
      (
        await as('owner').call('POST', `/businesses/${biz.tenantId}/plan`, {
          planCode: 'plan2',
          overrides: { ui_per_minute: 10 },
          ...why,
        })
      ).body.errors[0].code,
    ).toBe('not_overridable');
    await expect(
      t.db.withProvisioner(biz.tenantId, ({ db }) =>
        sql`update platform.tenant_plan set overrides = '{"staff": 999999}'::jsonb`.execute(db),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    expect((await as('owner').call('GET', `/businesses/${biz.tenantId}/plan`)).body.overrides).toEqual({
      staff: 250,
    });
  });

  const catalogueOf = async () => (await as('owner').call('GET', '/plans')).body;
  const editOf = (plan: {
    limits: Record<string, number>;
    bounds: Record<string, { min: number; max: number }>;
  }) => ({
    limits: { ...plan.limits },
    bounds: Object.fromEntries(Object.entries(plan.bounds).map(([k, b]) => [k, { min: b.min, max: b.max }])),
  });

  it('the plan editor adds a plan, and refuses a value outside its bounds (panel and database)', async () => {
    const cat = await catalogueOf();
    const plan2 = cat.plans.find((p: { code: string }) => p.code === 'plan2');
    const body = editOf(plan2);
    const pre = await as('owner').call('POST', '/plans/plan3/preview', body);
    expect(pre).toMatchObject({ status: 200, body: { created: true, businessesOnPlan: 0 } });
    const made = await as('owner').call('PUT', '/plans/plan3', { ...body, reason: 'new_plan' });
    expect(made).toMatchObject({ status: 201, body: { code: 'plan3', created: true } });
    expect((await catalogueOf()).plans.map((p: { code: string }) => p.code)).toContain('plan3');
    // the rate limits stay not overridable whatever the editor sends
    const plan3 = (await catalogueOf()).plans.find((p: { code: string }) => p.code === 'plan3');
    expect(plan3.bounds.ui_per_minute.overridable).toBe(false);

    const bad = editOf(plan2);
    bad.limits.staff = (bad.bounds.staff?.max ?? 0) + 1;
    expect(await as('owner').call('PUT', '/plans/plan3', { ...bad, reason: 'new_plan' })).toMatchObject({
      status: 422,
      body: { errors: [{ field: 'staff', code: 'value_outside_bounds' }] },
    });
    const missing = editOf(plan2);
    delete missing.limits.staff;
    expect((await as('owner').call('POST', '/plans/plan3/preview', missing)).body.errors[0].code).toBe(
      'missing_limit',
    );
    // the database refuses it again, as the writing role (the provisioning role; the application role only reads)
    await expect(
      t.db.withProvisioner(uuidv7(), ({ db }) =>
        sql`update platform.plan set limits = limits || '{"staff": 999999999}'::jsonb where code = 'plan3'`.execute(
          db,
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('a change of bounds that would leave a business override outside them is refused', async () => {
    const plan2 = (await catalogueOf()).plans.find((p: { code: string }) => p.code === 'plan2');
    const body = editOf(plan2);
    body.bounds.staff = { min: 0, max: 220 };
    body.limits.staff = 200;
    const pre = await as('owner').call('POST', '/plans/plan2/preview', body);
    expect(pre.body).toMatchObject({ created: false, businessesOnPlan: 1, overridesOutside: 1 });
    expect(
      await as('owner').call('PUT', '/plans/plan2', { ...body, reason: 'tighten_bounds' }),
    ).toMatchObject({
      status: 409,
      body: { errors: [{ code: 'overrides_outside_bounds' }] },
    });
  });
});

describe('state and decision-due (M17-09)', () => {
  it('refuses a suspension without the clinic phone and an illegal change, as the command does', async () => {
    const r = await as('owner').call('POST', `/businesses/${biz.tenantId}/state/suspend`, why);
    expect(r).toMatchObject({
      status: 409,
      body: { code: 'conflict', errors: [{ code: 'clinic_phone_missing' }] },
    });
    const illegal = await as('owner').call('POST', `/businesses/${biz.tenantId}/state/reactivate`, why);
    expect(illegal).toMatchObject({ status: 409, body: { errors: [{ code: 'illegal_transition' }] } });
    const pre = await as('owner').call(
      'POST',
      `/businesses/${biz.tenantId}/state/end_maintenance/preview`,
      {},
    );
    expect(pre).toMatchObject({ status: 409, body: { errors: [{ code: 'illegal_transition' }] } });
    expect(await stateOf(biz.tenantId)).toMatchObject({ state: 'active', mode: 'normal' });
    const log = await rows(biz.tenantId);
    expect(log).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'business.state_change.reactivate',
          result: 'refused',
          result_code: 'illegal_transition',
        }),
      ]),
    );
  });

  it('suspends with the impact preview; on day 30 nothing changes by itself; Needs a decision and the daily mail', async () => {
    const phone = await as('owner').call('POST', `/businesses/${biz.tenantId}/clinic-phone`, {
      phone: '+971500000001',
      ...why,
    });
    expect(phone).toMatchObject({ status: 200, body: { set: true } });
    expect(JSON.stringify(await rows(biz.tenantId))).not.toContain('971500000001');

    const pre = await as('owner').call('POST', `/businesses/${biz.tenantId}/state/suspend/preview`, {});
    expect(pre).toMatchObject({
      status: 200,
      body: { from: 'active', to: 'suspended', impact: { openConversations: 0, queuedSends: 0 } },
    });
    const r = await as('owner').call('POST', `/businesses/${biz.tenantId}/state/suspend`, why);
    expect(r).toMatchObject({
      status: 200,
      body: { from: 'active', to: 'suspended', decisionDueOn: '2027-01-25' },
    });

    // day 31: the decision day has passed; the business is still suspended, nothing ran by itself
    clock.advance(31 * 24 * 3600_000);
    expect(await stateOf(biz.tenantId)).toMatchObject({ state: 'suspended' });
    await again('billing');
    const due = await as('billing').call('GET', '/decision-due');
    expect(due.status).toBe(200);
    expect(due.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          businessId: biz.tenantId,
          name: 'Actions Co',
          state: 'suspended',
          decisionDueOn: '2027-01-25',
        }),
      ]),
    );

    // the daily mail: once a day, to the active owners only, counts and a link only
    await makeOperator(t.db, keys, { email: 'owner2.actions@ops.example.invalid', role: 'owner', at: now() });
    await t.db.withPlatform(({ db }) =>
      sql`update platform.operator set state = 'disabled', disabled_at = now() where role = 'owner' and id = (
            select id from platform.operator where role = 'owner' order by id desc limit 1)`.execute(db),
    );
    const deps = { db: t.db, clock, mailer: opsMailer, keys, consoleOrigin: `https://${OPS_HOST}` };
    // two worker copies at the same moment: one claims the day and sends, the other skips
    const both = await Promise.all([sendDecisionDueMail(deps), sendDecisionDueMail(deps)]);
    expect(both).toEqual(expect.arrayContaining([{ status: 'sent', recipients: 1 }, { status: 'skipped' }]));
    expect(await sendDecisionDueMail(deps)).toEqual({ status: 'skipped' });
    expect(opsMailer.opsDecisionDue).toHaveLength(1);
    const mail = opsMailer.opsDecisionDue[0];
    expect(mail).toMatchObject({ to: emailOf('owner'), suspensionDue: 1, link: `https://${OPS_HOST}/` });
    expect(JSON.stringify(mail)).not.toContain('Actions Co');
    expect(JSON.stringify(mail)).not.toContain(biz.tenantId);
    expect(await stateOf(biz.tenantId)).toMatchObject({ state: 'suspended' });
  });

  it('extends and reactivates (owner), the business back to active', async () => {
    await again('owner');
    const ext = await as('owner').call('POST', `/businesses/${biz.tenantId}/state/extend`, { ...why });
    expect(ext).toMatchObject({ status: 422, body: { errors: [{ field: 'days' }] } });
    expect(
      (await as('owner').call('POST', `/businesses/${biz.tenantId}/state/extend`, { ...why, days: 14 }))
        .status,
    ).toBe(200);
    const r = await as('owner').call('POST', `/businesses/${biz.tenantId}/state/reactivate`, why);
    expect(r).toMatchObject({ status: 200, body: { from: 'suspended', to: 'active' } });
    expect(await stateOf(biz.tenantId)).toMatchObject({ state: 'active', decision_due_on: null });
  });
});

describe('close account and moves (M17-10)', () => {
  it('without a fresh step-up the owner is refused; with it the steps run in order', async () => {
    clock.advance(11 * 60_000);
    await again('owner');
    clock.advance(11 * 60_000);
    const late = await as('owner').call('POST', `/businesses/${closing.tenantId}/close/request`, why);
    expect(late).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
    expect(await stateOf(closing.tenantId)).toMatchObject({ state: 'active' });

    expect((await stepUp('owner')).status).toBe(200);
    const standing = await as('owner').call('GET', `/businesses/${closing.tenantId}/close`);
    expect(standing.body).toMatchObject({ state: 'active', step: null, nextStep: 'request' });
    const outOfOrder = await as('owner').call(
      'POST',
      `/businesses/${closing.tenantId}/close/freeze/preview`,
      {},
    );
    expect(outOfOrder.body).toMatchObject({ inOrder: false });

    expect(
      (await as('owner').call('POST', `/businesses/${closing.tenantId}/close/request`, why)).body,
    ).toMatchObject({
      step: 1,
    });
    // the business admin's confirmation cannot come before the export, nor the deletion before the confirmation
    const early = await as('owner').call('POST', `/businesses/${closing.tenantId}/close/confirm`, {
      ...why,
      sha256: 'a'.repeat(64),
    });
    expect(early).toMatchObject({ status: 409, body: { errors: [{ code: 'out_of_order' }] } });
    const del = await as('owner').call('POST', `/businesses/${closing.tenantId}/close/delete`, why);
    expect(del).toMatchObject({ status: 409, body: { errors: [{ code: 'out_of_order' }] } });

    expect(
      (await as('owner').call('POST', `/businesses/${closing.tenantId}/close/freeze`, why)).body,
    ).toMatchObject({
      step: 2,
    });
    const exp = await as('owner').call('POST', `/businesses/${closing.tenantId}/close/export`, {
      ...why,
      adminMembershipId: closingAdmin,
    });
    expect(exp).toMatchObject({ status: 200, body: { step: 3 } });
    // the export has not run: a checksum now is refused, the step stays at 3
    const notReady = await as('owner').call('POST', `/businesses/${closing.tenantId}/close/confirm`, {
      ...why,
      sha256: 'b'.repeat(64),
    });
    expect(notReady.status).toBe(409);
    expect((await as('owner').call('GET', `/businesses/${closing.tenantId}/close`)).body).toMatchObject({
      state: 'offboarding',
      step: 3,
      receiptConfirmed: false,
    });
    const stepUpRefused = await t.db.withPlatform(async ({ db }) =>
      Number(
        (
          await sql<{ n: number }>`select count(*)::int as n from platform.operator_action
            where action = 'business.close' and result = 'refused' and result_code = 'step_up_required'`.execute(
            db,
          )
        ).rows[0]?.n,
      ),
    );
    expect(stepUpRefused).toBe(1);
    const log = await rows(closing.tenantId);
    expect(log.filter((x) => x.result === 'done').map((x) => x.action)).toEqual([
      'business.close.request',
      'business.close.freeze',
      'business.close.export',
    ]);
    expect(log).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'business.close.confirm',
          result: 'refused',
          result_code: 'out_of_order',
        }),
      ]),
    );
  });

  it('cancel-move answers the command refusal; the dry run writes nothing', async () => {
    const pre = await as('owner').call('POST', '/moves/cancel_move/preview', {
      fromBusinessId: biz.tenantId,
      toBusinessId: closing.tenantId,
    });
    expect(pre.status).toBe(409);
    expect(typeof pre.body.errors[0].code).toBe('string');
    expect(await stateOf(biz.tenantId)).toMatchObject({ state: 'active' });
  });
});
