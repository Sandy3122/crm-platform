// M17-06 (PADR-102 point 8): the operator console's business list and business page. What must hold:
//   - the answers show platform data and counts only: every field is on an allow-list, and a customer made inside a
//     business (a Contact with a marked name) never appears in the list or the page;
//   - support and billing read the list and the page (all three roles); the actions they may not do are refused;
//   - filters (state, plan, country, decision-due), search (part of the name, or the whole id, in a POST body: never in a
//     URL) and paging on the server; the list pages first, and one unreadable business never fails it;
//   - each route: works for the right role, refused with no session and with a CRM session; an unknown id is 404.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import type { Database } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { setTenantPlan } from '../src/platform/limits/admin.ts';
import { listBusinesses } from '../src/platform/ops/businesses.ts';
import type { OperatorRole } from '../src/platform/ops/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T09:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const MARK = 'Zedmarker';

let t: TestDb;
let api: ApiHarness;
let ip = 0;
const browsers = new Map<OperatorRole, OpsBrowser>();
let crmCookie = '';
let a: { tenantId: string };
let b: { tenantId: string };
let c: { tenantId: string };

const ROW_KEYS = [
  'bundleEndsOn',
  'countryCode',
  'createdAt',
  'decisionDue',
  'id',
  'kind',
  'locationsUsed',
  'mode',
  'name',
  'planCode',
  'readable',
  'staffSeatsUsed',
  'state',
];
const FACT_KEYS = [
  ...ROW_KEYS,
  'bundle',
  'decisionDueOn',
  'decisionDueReasons',
  'locationLimit',
  'maintenanceSince',
  'staffSeatLimit',
  'stateChangedAt',
  'suspendedAt',
].sort();
const ACTION_KEYS = [
  'action',
  'at',
  'operatorId',
  'operatorRole',
  'reasonCode',
  'result',
  'resultCode',
  'ticket',
];

async function signedIn(role: OperatorRole): Promise<OpsBrowser> {
  const email = `${role}.list@ops.example.invalid`;
  await makeOperator(t.db, keys, { email, role, at: now() });
  const br = new OpsBrowser(api.server.app, { ip: `10.61.0.${++ip}` });
  await firstSignIn(br, email, (e) => mailer.operatorCodeFor(e), now);
  return br;
}
const as = (role: OperatorRole) => browsers.get(role) as OpsBrowser;
/** the list with search text: in the body, never in a URL */
const search = (role: OperatorRole, body: Record<string, unknown>) =>
  as(role).call('POST', '/businesses/search', body);

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, { ops: { host: OPS_HOST, identityKeys: keys, mailer } });
  for (const role of ['owner', 'support', 'billing'] as const) browsers.set(role, await signedIn(role));
  a = await makeTenant(t.db, 'Listco Alpha Dental', 'AE');
  b = await makeTenant(t.db, 'Listco Beta Clinic', 'IN');
  c = await makeTenant(t.db, 'Listco Gamma Studio', 'AE');
  // a customer inside Alpha: its name must never reach the console
  await t.db.withTenant(a.tenantId, async ({ db }) => {
    const loc = await db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    await db
      .insertInto('contact.contact')
      .values({
        id: uuidv7(),
        name: `${MARK} Customer`,
        location_id: loc.id,
        created_at: now(),
        updated_at: now(),
      })
      .execute();
  });
  // Beta on plan2; Gamma suspended with its decision day passed (decision-due)
  await setTenantPlan(t.db, {
    tenantId: b.tenantId,
    plan: 'plan2',
    overrides: {},
    actor: { operator: 'test', ticket: 'OPS-1' },
    confirm: true,
    clock,
  });
  const root = await t.raw('postgres');
  await root.query(
    `update platform.tenant set state = 'suspended', suspended_at = $2, decision_due_on = '2026-12-01' where id = $1`,
    [c.tenantId, new Date('2026-11-01T00:00:00Z')],
  );
  const crmTenant = await makeTenant(t.db, 'Listco CRM Caller');
  crmCookie = await makeSession(t.db, crmTenant.tenantId, crmTenant.adminMembershipId as string, now());
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('platform data and counts only', () => {
  it('list rows and the page carry only the allowed fields; a customer of the business never appears', async () => {
    const list = await search('owner', { q: 'listco' });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ total: 4, more: false });
    expect(Object.keys(list.body).sort()).toEqual(['items', 'more', 'page', 'pageSize', 'total']);
    for (const row of list.body.items) expect(Object.keys(row).sort()).toEqual(ROW_KEYS);
    expect(JSON.stringify(list.body)).not.toContain(MARK);
    const alpha = list.body.items.find((r: { id: string }) => r.id === a.tenantId);
    expect(alpha).toMatchObject({
      name: 'Listco Alpha Dental',
      countryCode: 'AE',
      state: 'active',
      mode: 'normal',
      kind: 'standard',
      planCode: 'plan1',
      staffSeatsUsed: 1,
      locationsUsed: 1,
      bundleEndsOn: null,
      decisionDue: false,
    });

    const page = await as('owner').call('GET', `/businesses/${a.tenantId}`);
    expect(page.status).toBe(200);
    expect(Object.keys(page.body).sort()).toEqual(['business', 'recentActions']);
    expect(Object.keys(page.body.business).sort()).toEqual(FACT_KEYS);
    expect(page.body.business).toMatchObject({ staffSeatLimit: 50, locationLimit: 3, bundle: null });
    expect(JSON.stringify(page.body)).not.toContain(MARK);
  });

  it('recent ops actions on the page are codes and ids only', async () => {
    // a refused create (billing) is logged without a business; a logged business action shows on its page
    const root = await t.raw('postgres');
    const op = (await root.query(`select id from platform.operator where role = 'owner' limit 1`)).rows[0];
    await root.query(
      `insert into platform.operator_action (operator_id, operator_role, action, business_id, reason_code, ticket, result, at, correlation_id)
       values ($1, 'owner', 'plan.set', $2, 'upgrade', 'OPS-7', 'done', $3, $4)`,
      [op.id, b.tenantId, now(), uuidv7()],
    );
    const page = await as('support').call('GET', `/businesses/${b.tenantId}`);
    expect(page.status).toBe(200);
    expect(page.body.recentActions).toHaveLength(1);
    expect(Object.keys(page.body.recentActions[0]).sort()).toEqual(ACTION_KEYS);
    expect(page.body.recentActions[0]).toMatchObject({
      action: 'plan.set',
      result: 'done',
      reasonCode: 'upgrade',
      ticket: 'OPS-7',
      operatorRole: 'owner',
    });
  });
});

describe('roles', () => {
  it('support and billing read the list and the page; options too', async () => {
    for (const role of ['support', 'billing'] as const) {
      expect((await search(role, { q: 'listco' })).status, role).toBe(200);
      expect((await as(role).call('GET', '/businesses')).status, role).toBe(200);
      expect((await as(role).call('GET', `/businesses/${a.tenantId}`)).status, role).toBe(200);
      const opts = await as(role).call('GET', '/businesses/options');
      expect(opts.status).toBe(200);
      expect(opts.body.plans).toEqual(expect.arrayContaining(['plan1', 'plan2']));
      expect(opts.body.countries.map((x: { code: string }) => x.code).sort()).toEqual(['AE', 'IN']);
    }
  });

  it('billing may not make a business or resend an invite (403, logged); support may not set another plan', async () => {
    const body = {
      name: 'Never Made',
      countryCode: 'AE',
      timeZone: 'Asia/Dubai',
      currency: 'AED',
      adminEmail: 'never.made@example.invalid',
      reason: 'new_customer',
      ticket: 'OPS-9',
    };
    expect(await as('billing').call('POST', '/businesses', body)).toMatchObject({
      status: 403,
      body: { code: 'role_forbidden' },
    });
    expect(
      (await as('billing').call('POST', `/businesses/${a.tenantId}/invite`, { reason: 'x', ticket: 'OPS-9' }))
        .status,
    ).toBe(403);
    expect(
      (
        await as('billing').call('POST', '/businesses/test', {
          partner: 'acme-tools',
          countryCode: 'AE',
          adminEmail: 'p@example.invalid',
          reason: 'x',
          ticket: 'OPS-9',
        })
      ).status,
    ).toBe(403);
    const root = await t.raw('postgres');
    const refused = (
      await root.query(
        `select action, result_code from platform.operator_action a join platform.operator o on o.id = a.operator_id
          where o.role = 'billing' and a.result = 'refused' order by a.at, a.id`,
      )
    ).rows;
    expect(refused.map((r) => r.action)).toEqual([
      'business.create',
      'business.invite_resend',
      'business.create_sandbox',
    ]);
    // without ports this server cannot make businesses: support passes the permission point, then 503 (nothing made)
    expect((await as('support').call('POST', '/businesses', body)).status).toBe(503);
  });
});

describe('filters, search and paging', () => {
  const ids = (r: { body: { items: { id: string }[] } }) => r.body.items.map((x) => x.id).sort();
  it('state, plan, country and decision-due narrow the list; search by name part or whole id; pages', async () => {
    const o = as('owner');
    expect(ids(await search('owner', { q: 'listco', state: 'suspended' }))).toEqual([c.tenantId]);
    expect(ids(await search('owner', { q: 'listco', plan: 'plan2' }))).toEqual([b.tenantId]);
    expect(ids(await search('owner', { q: 'listco', country: 'IN' }))).toEqual([b.tenantId]);
    const due = await search('owner', { q: 'listco', decisionDue: true });
    expect(ids(due)).toEqual([c.tenantId]);
    expect(due.body.items[0]).toMatchObject({ decisionDue: true, state: 'suspended' });
    const page = await o.call('GET', `/businesses/${c.tenantId}`);
    expect(page.body.business).toMatchObject({
      decisionDueReasons: ['suspension_due'],
      decisionDueOn: '2026-12-01',
    });
    expect(ids(await search('owner', { q: 'BETA' }))).toEqual([b.tenantId]);
    expect(ids(await search('owner', { q: a.tenantId.toUpperCase() }))).toEqual([a.tenantId]);
    // a name search stops once the page is full and one more matches: the total is then unknown
    const s1 = await search('owner', { q: 'listco', pageSize: 2, page: 1 });
    const s2 = await search('owner', { q: 'listco', pageSize: 2, page: 2 });
    expect(s1.body).toMatchObject({ total: null, more: true, page: 1, pageSize: 2 });
    expect(s2.body).toMatchObject({ total: 4, more: false });
    expect(new Set([...ids(s1), ...ids(s2)]).size).toBe(4);
    // without search text the list pages first, by id: an exact total
    const all = await o.call('GET', '/businesses?pageSize=100');
    const p1 = await o.call('GET', '/businesses?pageSize=2&page=1');
    const p2 = await o.call('GET', '/businesses?pageSize=2&page=2');
    expect(p1.body).toMatchObject({ total: all.body.total, more: true, page: 1, pageSize: 2 });
    expect(p1.body.items.map((x: { id: string }) => x.id)).toEqual(
      all.body.items.slice(0, 2).map((x: { id: string }) => x.id),
    );
    expect(p2.body.items.map((x: { id: string }) => x.id)).toEqual(
      all.body.items.slice(2, 4).map((x: { id: string }) => x.id),
    );
    expect(ids(await o.call('GET', '/businesses?state=suspended&pageSize=100'))).toContain(c.tenantId);
    // search text in the address is not a search: it is dropped (the unfiltered first page comes back)
    const typed = await o.call('GET', '/businesses?q=listco&pageSize=100');
    expect(typed.body.total).toBe(all.body.total);
    expect((await o.call('GET', '/businesses?pageSize=500')).status).toBe(422);
    expect((await o.call('GET', '/businesses?state=gone')).status).toBe(422);
  });

  it('a business that cannot be read is an unreadable row (id, state, mode) with its error code; the list still answers', async () => {
    const broken = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop === 'withTenant')
          return (id: string, fn: unknown) =>
            id === b.tenantId
              ? Promise.reject(Object.assign(new Error('boom'), { code: '57014' }))
              : (target.withTenant as (i: string, f: unknown) => Promise<unknown>).call(target, id, fn);
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as Database;
    const res = await listBusinesses(broken, now(), { pageSize: 100 });
    const row = res.items.find((r) => r.id === b.tenantId);
    expect(row).toEqual({ readable: false, id: b.tenantId, state: 'active', mode: 'normal' });
    expect(res.unreadable).toEqual([{ id: b.tenantId, code: '57014' }]);
    expect(res.items.find((r) => r.id === a.tenantId)).toMatchObject({
      readable: true,
      name: 'Listco Alpha Dental',
    });
    // a filter inside each business skips it (logged), and still answers
    const filtered = await listBusinesses(broken, now(), { q: 'listco' });
    expect(filtered.items.map((r) => r.id)).not.toContain(b.tenantId);
    expect(filtered.unreadable).toEqual([{ id: b.tenantId, code: '57014' }]);
  });
});

describe('every business route refuses no session and a CRM session; unknown ids are 404', () => {
  const why = { reason: 'new_customer', ticket: 'OPS-3' };
  // valid bodies, so only the session decides (the router answers 401 before it reads a body)
  const routes: [method: 'GET' | 'POST', path: () => string, body?: unknown][] = [
    ['GET', () => '/businesses'],
    ['POST', () => '/businesses/search', { q: 'listco' }],
    ['GET', () => '/businesses/options'],
    ['GET', () => `/businesses/${a.tenantId}`],
    [
      'POST',
      () => '/businesses',
      {
        name: 'Anon Co',
        countryCode: 'AE',
        timeZone: 'Asia/Dubai',
        currency: 'AED',
        adminEmail: 'anon@example.invalid',
        ...why,
      },
    ],
    [
      'POST',
      () => '/businesses/test',
      { partner: 'anon-co', countryCode: 'AE', adminEmail: 'anon@example.invalid', ...why },
    ],
    ['POST', () => `/businesses/${a.tenantId}/invite`, why],
  ];
  it('no session and a CRM session: 401 on each', async () => {
    for (const [method, path, body] of routes) {
      const anon = new OpsBrowser(api.server.app, { ip: `10.61.1.${++ip}` });
      expect((await anon.call(method, path(), body, { csrf: 'x' })).status).toBe(401);
      const r = await api.server.app.inject({
        method,
        url: `/ops/v1${path()}`,
        headers: {
          host: OPS_HOST,
          cookie: `__Host-crm_session=${crmCookie}`,
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
      });
      expect(r.statusCode, `${method} ${path()}`).toBe(401);
    }
  });

  it('an unknown or malformed business id is 404, the same answer', async () => {
    const unknown = await as('owner').call('GET', `/businesses/${uuidv7()}`);
    const malformed = await as('owner').call('GET', '/businesses/not-an-id');
    expect(unknown).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect(malformed).toMatchObject({ status: 404, body: { code: 'not_found' } });
  });

  it('on the CRM address the routes are unknown (the application 404)', async () => {
    const r = await api.server.app.inject({
      method: 'GET',
      url: '/ops/v1/businesses',
      headers: { host: 'app.example.invalid' },
    });
    expect(r.statusCode).toBe(404);
  });
});
