// M17-19 (PADR-102 point 8): the operator console's system health. What must hold:
//   - counts and ages only: every field of both answers is on an allow-list, every string is an id, a time, a code or the
//     business's own name; texts planted inside a business (a customer's name, a page name, a connection's name, a phone
//     number, a delivery's error code) never appear;
//   - each signal is counted with the age of its oldest (work queue: dead, outcome unknown, expired, stuck lease; failing
//     webhook endpoints and dead deliveries; broken WhatsApp, Meta page, Unite, Meta and Google ad connections; held
//     messages); a business with nothing in trouble is not listed; totals add up;
//   - isolation: one business's numbers never include another's;
//   - each route works for owner and support, is refused for billing (403, logged), with no session and with a CRM session
//     (401); an unknown or deleted business is 404; reads write no activity-log row;
//   - past the limit the answer says it is not complete, and the businesses with work in trouble are read first.
// Synthetic data only.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adResultHealthSource } from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { HEALTH_CODES, type OperatorRole, systemHealth } from '../src/platform/ops/index.ts';
import { insertConnection } from './support/ad-connection.ts';
import { type ApiHarness, makeServiceClient, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T12:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const ago = (ms: number) => new Date(now().getTime() - ms);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MARK = 'zedmarker';
const PHONE = '+971501234567';

let t: TestDb;
let api: ApiHarness;
let root: Client;
let ip = 0;
const browsers = new Map<OperatorRole, OpsBrowser>();
let crmCookie = '';
let alpha: { tenantId: string };
let beta: { tenantId: string };
let calm: { tenantId: string };
const NAMES = new Set(['Healthco Alpha', 'Healthco Beta', 'Healthco Calm', 'Healthco CRM Caller']);

async function signedIn(role: OperatorRole): Promise<OpsBrowser> {
  const email = `${role}.health@ops.example.invalid`;
  await makeOperator(t.db, keys, { email, role, at: now() });
  const br = new OpsBrowser(api.server.app, { ip: `10.62.0.${++ip}` });
  await firstSignIn(br, email, (e) => mailer.operatorCodeFor(e), now);
  return br;
}
const as = (role: OperatorRole) => browsers.get(role) as OpsBrowser;

/** one work item, written as the queue would leave it */
async function workItem(
  tenantId: string,
  o: { state: string; claimedAt?: Date; leaseUntil?: Date; dropAfter?: Date; notBefore?: Date },
) {
  await root.query(
    `insert into platform.work_item (tenant_id, kind, pool, priority, not_before, drop_after, state, attempt, claimed_at,
                                     lease_until, correlation_id, last_error_code, finished_at)
     values ($1, 'messaging.send', 'b', 1, $2, $3, $4, 1, $5, $6, $7, $8, $9)`,
    [
      tenantId,
      o.notBefore ?? ago(6 * HOUR),
      o.dropAfter ?? null,
      o.state,
      o.claimedAt ?? null,
      o.leaseUntil ?? null,
      uuidv7(),
      o.state === 'dead' ? `${MARK}_error` : null,
      ['dead', 'done'].includes(o.state) ? (o.claimedAt ?? now()) : null,
    ],
  );
}

/** a webhook endpoint of a new service client; answers its id */
async function endpoint(tenantId: string, o: { state: string; failingSince?: Date }): Promise<string> {
  const clientId = `health-client-${uuidv7()}`;
  await makeServiceClient(t.db, tenantId, clientId);
  const sc = (await root.query(`select id from iam.service_client where client_id = $1`, [clientId])).rows[0];
  const id = uuidv7();
  await root.query(
    `insert into platform.webhook_endpoint (tenant_id, id, service_client_id, name, url, host, signature_scheme, state,
                                            state_changed_at, failing_since, created_at, updated_at)
     values ($1, $2, $3, $4, 'https://hooks.example.invalid/in', 'hooks.example.invalid', 'v2a', $5, $6, $6, $7, $7)`,
    [tenantId, id, sc.id, `${MARK} endpoint`, o.state, o.failingSince ?? ago(DAY), ago(10 * DAY)],
  );
  return id;
}

async function deadDelivery(tenantId: string, endpointId: string, finishedAt: Date) {
  await root.query(
    `insert into platform.webhook_delivery (tenant_id, endpoint_id, kind, state, attempts, next_attempt_at, last_error,
                                            created_at, finished_at)
     values ($1, $2, 'ping', 'dead', 8, $3, $4, $3, $3)`,
    [tenantId, endpointId, finishedAt, `${MARK}_refused`],
  );
}

/** a WhatsApp connection with its health row; answers its id */
async function whatsapp(tenantId: string, o: { unhealthy: boolean; lastEventAt: Date }): Promise<string> {
  const route = uuidv7();
  await root.query(
    `insert into inbound.route (tenant_id, id, system, external_id) values ($1, $2, 'gallabox', $3)`,
    [tenantId, route, `health-${route}`],
  );
  const id = uuidv7();
  await root.query(
    `insert into inbound.whatsapp_connection (tenant_id, id, route_id, phone_number_id, display_phone, waba_id, last_event_at)
     values ($1, $2, $3, $4, $5, 'health-waba', $6)`,
    [tenantId, id, route, `pn-${id}`, PHONE, o.lastEventAt],
  );
  await root.query(
    `insert into inbound.connection_health (tenant_id, connection_id, unhealthy, error_streak, updated_at)
     values ($1, $2, $3, $4, $5)`,
    [tenantId, id, o.unhealthy, o.unhealthy ? 5 : 0, now()],
  );
  return id;
}

async function metaPage(tenantId: string, health: 'ok' | 'token_rejected', lastSuccessAt: Date) {
  const route = uuidv7();
  await root.query(
    `insert into inbound.route (tenant_id, id, system, external_id) values ($1, $2, 'meta_leadgen', $3)`,
    [tenantId, route, `page-${route}`],
  );
  await root.query(
    `insert into inbound.meta_page_connection (tenant_id, route_id, page_id, page_name, secret_ref, health, last_success_at,
                                               connected_at)
     values ($1, $2, $7, $3, 'sec_meta_page_ref', $4, $5, $6)`,
    [
      tenantId,
      route,
      `${MARK} Page`,
      health,
      lastSuccessAt,
      ago(30 * DAY),
      String(Date.now() + Math.floor(Math.random() * 1e6)),
    ],
  );
}

async function unite(tenantId: string, health: 'healthy' | 'unhealthy', lastSuccessAt: Date) {
  await root.query(
    `insert into platform.unite_connection (tenant_id, name, credential_ref, health, last_success_at, created_at)
     values ($1, $2, 'sec_unite_ref', $3, $4, $5)`,
    [tenantId, `${MARK} Unite ${uuidv7()}`, health, lastSuccessAt, ago(30 * DAY)],
  );
}

async function send(tenantId: string, connectionId: string, status: string, createdAt: Date) {
  await root.query(
    `insert into inbound.message_attempt (tenant_id, id, connection_id, category, status, recipient_hash, created_at,
                                          updated_at)
     values ($1, $2, $3, 'transactional', $4, $5, $6, $6)`,
    [tenantId, uuidv7(), connectionId, status, 'ab'.repeat(16), createdAt],
  );
}

/** Alpha: one of every signal, each with a known oldest age, and things that must NOT count next to them */
async function seedAlpha(id: string) {
  await workItem(id, { state: 'dead', claimedAt: ago(3 * HOUR) });
  await workItem(id, { state: 'dead', claimedAt: ago(1 * HOUR) });
  await workItem(id, { state: 'outcome_unknown', claimedAt: ago(30 * MIN) });
  await workItem(id, { state: 'ready', dropAfter: ago(2 * HOUR) });
  await workItem(id, { state: 'claimed', claimedAt: ago(20 * MIN), leaseUntil: ago(10 * MIN) });
  // not in trouble: due, in its lease, not expired, finished
  await workItem(id, { state: 'ready', notBefore: ago(MIN), dropAfter: new Date(now().getTime() + HOUR) });
  await workItem(id, { state: 'claimed', claimedAt: ago(MIN), leaseUntil: new Date(now().getTime() + MIN) });
  await workItem(id, { state: 'done', claimedAt: ago(HOUR) });
  const failing = await endpoint(id, { state: 'failing', failingSince: ago(4 * HOUR) });
  await endpoint(id, { state: 'healthy' });
  await deadDelivery(id, failing, ago(2 * HOUR));
  const broken = await whatsapp(id, { unhealthy: true, lastEventAt: ago(6 * HOUR) });
  await whatsapp(id, { unhealthy: false, lastEventAt: ago(MIN) });
  await metaPage(id, 'token_rejected', ago(DAY));
  await metaPage(id, 'ok', ago(MIN));
  await unite(id, 'unhealthy', ago(2 * DAY));
  await send(id, broken, 'queued', ago(3 * HOUR)); // held
  await send(id, broken, 'queued', ago(10 * MIN)); // just asked for: not held
  await send(id, broken, 'sent', ago(5 * HOUR));
  await insertConnection(root, id, {
    platform: 'google',
    status: 'needs_token',
    secretRef: null,
    createdAt: ago(5 * HOUR),
  });
  await insertConnection(root, id, {
    platform: 'meta',
    status: 'active',
    health: 'blocked',
    createdAt: ago(HOUR),
  });
  await insertConnection(root, id, { platform: 'meta', purpose: 'test', status: 'active', health: 'ok' });
  // a customer inside Alpha: its name must never reach the console
  await t.db.withTenant(id, async ({ db }) => {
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
}

/** Beta: many more of the same, so any leak into Alpha's numbers shows */
async function seedBeta(id: string) {
  for (let i = 0; i < 5; i++) await workItem(id, { state: 'dead', claimedAt: ago(9 * DAY) });
  for (let i = 0; i < 3; i++)
    await workItem(id, { state: 'claimed', claimedAt: ago(DAY), leaseUntil: ago(DAY) });
  const e = await endpoint(id, { state: 'disabled', failingSince: ago(8 * DAY) });
  for (let i = 0; i < 4; i++) await deadDelivery(id, e, ago(8 * DAY));
  const w = await whatsapp(id, { unhealthy: true, lastEventAt: ago(9 * DAY) });
  for (let i = 0; i < 6; i++) await send(id, w, 'queued', ago(7 * DAY));
  await unite(id, 'unhealthy', ago(9 * DAY));
  await insertConnection(root, id, { platform: 'google', status: 'active', health: 'access_expired' });
}

const ALPHA_EXPECTED = {
  work_dead: { count: 2, oldestSeconds: 3 * 3600 },
  work_outcome_unknown: { count: 1, oldestSeconds: 30 * 60 },
  work_expired: { count: 1, oldestSeconds: 2 * 3600 },
  work_stuck_lease: { count: 1, oldestSeconds: 10 * 60 },
  webhook_endpoint_failing: { count: 1, oldestSeconds: 4 * 3600 },
  webhook_delivery_dead: { count: 1, oldestSeconds: 2 * 3600 },
  whatsapp_broken: { count: 1, oldestSeconds: 6 * 3600 },
  meta_page_broken: { count: 1, oldestSeconds: 24 * 3600 },
  meta_ads_broken: { count: 1, oldestSeconds: 3600 },
  google_ads_broken: { count: 1, oldestSeconds: 5 * 3600 },
  unite_broken: { count: 1, oldestSeconds: 48 * 3600 },
  messages_held: { count: 1, oldestSeconds: 3 * 3600 },
} as const;

const byCode = (signals: { code: string; count: number; oldestSeconds: number | null }[]) =>
  Object.fromEntries(signals.map((s) => [s.code, { count: s.count, oldestSeconds: s.oldestSeconds }]));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const STRING_RULES: Record<string, (v: string) => boolean> = {
  checkedAt: (v) => ISO.test(v),
  id: (v) => UUID.test(v),
  businessId: (v) => UUID.test(v),
  code: (v) => (HEALTH_CODES as readonly string[]).includes(v),
  state: (v) => ['provisioning', 'active', 'suspended', 'offboarding', 'deleted'].includes(v),
  mode: (v) => ['normal', 'maintenance'].includes(v),
  // the business's own name, as the Businesses list shows it: one of the names this test gave
  name: (v) => NAMES.has(v),
};
const ALLOWED_KEYS = new Set([
  ...Object.keys(STRING_RULES),
  'totals',
  'businesses',
  'opened',
  'notOpened',
  'unreadable',
  'complete',
  'signals',
  'count',
  'oldestSeconds',
]);

/** Every key on the allow-list; every string an id, a time, a code or a business name; everything else a number or a flag. */
function assertCountsOnly(value: unknown, key = ''): void {
  if (Array.isArray(value)) {
    for (const v of value) assertCountsOnly(v, key);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      expect(ALLOWED_KEYS.has(k), `key ${k}`).toBe(true);
      assertCountsOnly(v, k);
    }
    return;
  }
  if (typeof value === 'string') {
    const rule = STRING_RULES[key];
    expect(rule && rule(value), `${key}: a string that is not an id, a time, a code or a business name`).toBe(
      true,
    );
    return;
  }
  expect(value === null || typeof value === 'number' || typeof value === 'boolean', key).toBe(true);
}

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  api = await startApi(t.db, clock, {
    ops: { host: OPS_HOST, identityKeys: keys, mailer, health: { sources: [adResultHealthSource] } },
  });
  for (const role of ['owner', 'support', 'billing'] as const) browsers.set(role, await signedIn(role));
  alpha = await makeTenant(t.db, 'Healthco Alpha', 'AE');
  beta = await makeTenant(t.db, 'Healthco Beta', 'IN');
  calm = await makeTenant(t.db, 'Healthco Calm', 'AE');
  await seedAlpha(alpha.tenantId);
  await seedBeta(beta.tenantId);
  const crmTenant = await makeTenant(t.db, 'Healthco CRM Caller');
  crmCookie = await makeSession(t.db, crmTenant.tenantId, crmTenant.adminMembershipId as string, now());
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('counts and ages only', () => {
  it('both answers carry only allowed fields and strings; nothing planted inside a business appears', async () => {
    const all = await as('owner').call('GET', '/health');
    expect(all.status).toBe(200);
    expect(Object.keys(all.body).sort()).toEqual(
      ['businesses', 'checkedAt', 'complete', 'notOpened', 'opened', 'totals', 'unreadable'].sort(),
    );
    assertCountsOnly(all.body);
    const one = await as('owner').call('GET', `/businesses/${alpha.tenantId}/health`);
    expect(one.status).toBe(200);
    expect(Object.keys(one.body).sort()).toEqual(['businessId', 'checkedAt', 'signals']);
    assertCountsOnly(one.body);
    for (const text of [JSON.stringify(all.body), JSON.stringify(one.body)]) {
      expect(text.toLowerCase()).not.toContain(MARK);
      expect(text).not.toContain(PHONE);
      expect(text).not.toContain('hooks.example.invalid');
      expect(text).not.toContain('sec_');
    }
  });
});

describe('each signal and its oldest age', () => {
  it("a business's page: every code, its count and the age of its oldest", async () => {
    const one = await as('support').call('GET', `/businesses/${alpha.tenantId}/health`);
    expect(one.body.checkedAt).toBe(now().toISOString());
    expect(one.body.signals.map((s: { code: string }) => s.code)).toEqual([...HEALTH_CODES]);
    expect(byCode(one.body.signals)).toEqual(ALPHA_EXPECTED);
  });

  it('the system page lists the businesses in trouble (worst first), not the calm one; totals add up', async () => {
    const all = await as('owner').call('GET', '/health');
    const ids = all.body.businesses.map((b: { id: string }) => b.id);
    expect(ids).toEqual([beta.tenantId, alpha.tenantId]);
    expect(ids).not.toContain(calm.tenantId);
    expect(all.body).toMatchObject({ complete: true, notOpened: 0, unreadable: 0, opened: 4 });
    const a = all.body.businesses[1];
    expect(a).toMatchObject({ id: alpha.tenantId, name: 'Healthco Alpha', state: 'active', mode: 'normal' });
    expect(byCode(a.signals)).toEqual(ALPHA_EXPECTED);
    const totals = byCode(all.body.totals);
    expect(Object.keys(totals)).toEqual([...HEALTH_CODES]);
    expect(totals.work_dead).toEqual({ count: 7, oldestSeconds: 9 * 24 * 3600 });
    expect(totals.work_stuck_lease).toEqual({ count: 4, oldestSeconds: 24 * 3600 });
    expect(totals.webhook_endpoint_failing).toEqual({ count: 2, oldestSeconds: 8 * 24 * 3600 });
    expect(totals.webhook_delivery_dead?.count).toBe(5);
    expect(totals.messages_held).toEqual({ count: 7, oldestSeconds: 7 * 24 * 3600 });
    expect(totals.google_ads_broken?.count).toBe(2);
    expect(totals.meta_page_broken?.count).toBe(1);
  });
});

describe('isolation: one business never sees another', () => {
  it("Beta's page counts only Beta's; Calm's page is all zeros", async () => {
    const b = await as('owner').call('GET', `/businesses/${beta.tenantId}/health`);
    const counts = byCode(b.body.signals);
    expect(counts.work_dead).toEqual({ count: 5, oldestSeconds: 9 * 24 * 3600 });
    expect(counts.work_outcome_unknown).toEqual({ count: 0, oldestSeconds: null });
    expect(counts.work_stuck_lease?.count).toBe(3);
    expect(counts.webhook_delivery_dead?.count).toBe(4);
    expect(counts.messages_held?.count).toBe(6);
    expect(counts.meta_page_broken?.count).toBe(0);
    expect(counts.meta_ads_broken?.count).toBe(0);
    expect(counts.google_ads_broken?.count).toBe(1);
    const c = await as('owner').call('GET', `/businesses/${calm.tenantId}/health`);
    for (const s of c.body.signals) expect(s, s.code).toMatchObject({ count: 0, oldestSeconds: null });
  });

  it('past the limit the answer is not complete, and the businesses with work in trouble are read first', async () => {
    const h = await systemHealth(t.db, now(), [adResultHealthSource], 2);
    expect(h).toMatchObject({ opened: 2, notOpened: 2, complete: false });
    expect(h.businesses.map((b) => b.id).sort()).toEqual([alpha.tenantId, beta.tenantId].sort());
  });
});

describe('roles and sessions', () => {
  it('owner and support read both; reads write no activity-log row', async () => {
    const count = async () =>
      Number((await root.query(`select count(*) from platform.operator_action`)).rows[0].count);
    const before = await count();
    for (const role of ['owner', 'support'] as const) {
      expect((await as(role).call('GET', '/health')).status, role).toBe(200);
      expect((await as(role).call('GET', `/businesses/${alpha.tenantId}/health`)).status, role).toBe(200);
    }
    expect(await count()).toBe(before);
  });

  it('billing is refused (403 role_forbidden, logged as refused)', async () => {
    for (const path of ['/health', `/businesses/${alpha.tenantId}/health`]) {
      const r = await as('billing').call('GET', path);
      expect(r, path).toMatchObject({ status: 403, body: { code: 'role_forbidden' } });
    }
    const logged = await root.query(
      `select count(*) from platform.operator_action where action = 'health.read' and result = 'refused' and operator_role = 'billing'`,
    );
    expect(Number(logged.rows[0].count)).toBe(2);
  });

  it('no session and a CRM session: 401; an unknown, malformed or deleted business: 404', async () => {
    for (const path of ['/health', `/businesses/${alpha.tenantId}/health`]) {
      const anon = new OpsBrowser(api.server.app, { ip: `10.62.1.${++ip}` });
      expect((await anon.call('GET', path)).status, path).toBe(401);
      const r = await api.server.app.inject({
        method: 'GET',
        url: `/ops/v1${path}`,
        headers: { host: OPS_HOST, cookie: `__Host-crm_session=${crmCookie}` },
      });
      expect(r.statusCode, path).toBe(401);
    }
    expect((await as('owner').call('GET', `/businesses/${uuidv7()}/health`)).status).toBe(404);
    expect((await as('owner').call('GET', '/businesses/not-a-business/health')).status).toBe(404);
    const gone = await makeTenant(t.db, 'Healthco Gone', 'AE');
    await root.query(`update platform.tenant set state = 'deleted' where id = $1`, [gone.tenantId]);
    expect((await as('owner').call('GET', `/businesses/${gone.tenantId}/health`)).status).toBe(404);
  });
});
