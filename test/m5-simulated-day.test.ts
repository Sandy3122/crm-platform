// M5-11 exit demo: one simulated month of a lead-ads and website-form clinic, as ONE story on real PostgreSQL 18,
// through the real HTTP app (Meta Page routes, form settings, lead attention, the signed Meta webhook, the public hosted
// form, the service-client form route, the inquiry and contact routes), the real work pools and the real lead path
// (inbox, sweep, question read, lead processing, intake, answers purge). Meta is the local Graph fake
// (test/support/meta-graph-fake.ts): the real Graph client talks to it over local HTTP. Any request to another host
// throws (a guard on fetch for the whole file), so "nothing leaves the machine" is checked, not assumed.
//
// claude/14 M5 exit: "Meta half of A10; a test lead becomes Contact + Inquiry with attribution within minutes; a dropped
// webhook is swept back; unmapped answers listed."
//
// Steps (each asserted):
//   1 an admin connects a Meta Page over HTTP (202, polled to done through GET requests/{id}) with a default Location; the
//     Page is listed with health;
//   2 a signed lead webhook arrives and, after the worker ran (and NOT before it), becomes a Contact and an Inquiry with
//     attribution within minutes of PLATFORM time; the consent box is recorded on its own point only;
//   3 a lead whose webhook was never delivered is brought back by the hourly sweep exactly once; a lead delivered by webhook
//     AND swept makes one Inquiry;
//   4 a form question with no mapping is listed (questions route, unmapped list); its answer is kept apart from the Contact
//     until the admin maps it, after which the next lead follows the map;
//   5 a forged webhook (wrong signature), a signed one for a Page nobody connected, and another tenant's Page store nothing;
//   6 a hosted website form: CORS preflight, a public submission from an allowed Origin, a bad Origin and an over-limit source
//     refused with nothing stored, a server-side submission through a service client and its repeats;
//   7 a lead that cannot be processed shows in lead-attention and is said on the operations log; website answers that never
//     became a Contact are purged after 30 days of platform time, warned from day 23;
//   8 a second tenant sees none of it (404 byte-identical to unknown ids) while its own data is visible and untouched; a Page
//     removed by tenant A is then connected by tenant B as a new route with none of A's maps.
// Synthetic data only (invented names, example.* hosts, phone range 97150000xxxx). Time: the TestClock only (2032, far from
// the database's own now(): an inbox entry's `received_at` is platform time, and lead-attention lists entries older than
// 15 minutes of it).
//
// Not covered (honest list):
//   * the real Meta wire and live Meta (only the local fake: the owner's live demo on a Meta test Page is owner item 3 in docs/status/M5-CLOSE.md);
//   * the composition roots. `composeApi` and `composeWorkerRuntime` are NOT booted: `registerLeadAdsPagePorts` builds the
//     Graph client from the Meta app's config without passing the client's `baseUrl` through, so it can only talk to
//     graph.facebook.com and the fetch guard would (rightly) refuse it. This file wires the same kinds, alerts and ports by
//     hand, line by line as `composeWorkerRuntime` does (src/app/worker.ts), with the Graph client pointed at the fake. A mistake in main.ts / worker.ts wiring is not caught here;
//   * the Meta Pages screen and the Lead forms screen (apps/web has its own Playwright tests);
//   * erasure of a lead's answers (test/erasure*.test.ts, test/form-map-store.test.ts); a lead of an erased person;
//   * existing Contacts and Inquiries are not back-filled when an admin maps a question later (a documented open low);
//   * consent rows, the inbox source and the kept answers are read by SQL, because no read route exists for them;
//   * the webhook-plus-sweep dedupe is sequential here; the same-moment race is test/lead-processing.test.ts and the A10 proofs;
//   * free-text unmapped answers are never shown as samples (by design, only choice answers are): step 4 proves "kept apart"
//     from the database row and the Contact and Inquiry bodies, not from samples;
//
// Two product defects this demo found (2026-11-28) are fixed and asserted here: D1 (the Page's default Location was not
// used by lead processing) and D2 (nothing wrote the Page's health or last-success stamp after the connect).
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { inactivity } from '../src/app/inquiry-config.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { registerCompanyKinds } from '../src/modules/company/index.ts';
import {
  registerContactGuards,
  registerContactKinds,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import { registerInquiryKinds, registerInquiryRoutes } from '../src/modules/inquiry/index.ts';
import {
  registerFormSettingsRoutes,
  registerFormSubmissionRoute,
  registerMetaPageRoutes,
  registerPublicFormRoutes,
} from '../src/modules/integration/index.ts';
import { registerTaskAutomation } from '../src/modules/task/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { RateLimiter } from '../src/platform/http/rate-limit.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { purgeAlert, registerHostedAnswersPurge } from '../src/platform/inbound/hosted-purge.ts';
import { ATTENTION_GRACE_MS, inboxDeadLetterAlert } from '../src/platform/inbound/lead-attention.ts';
import { sweepAlert } from '../src/platform/inbound/sweep.ts';
import { createGraphLeadAds } from '../src/platform/leadads/graph.ts';
import {
  createPageResolver,
  graphLeadAdsFromSecret,
  type Lead,
  type LeadAdsChannel,
  pageAlert,
  pageDefaultLocation,
  questionAlert,
  registerLeadSweep,
  registerPageRequestKinds,
} from '../src/platform/leadads/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createAccess } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { type PermissionAtFence, WorkerPool } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  makeServiceClient,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb, UAE_LOCATION } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { WatchedSecrets } from './support/leadads-page-rig.ts';
import { FAKE_APP_ID, FAKE_TOKEN, FAKE_VERSION, MetaGraphFake } from './support/meta-graph-fake.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const SECONDS = 1000;
const MIN = 60 * SECONDS;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PAGES = '/v1/integrations/lead-ads/pages';
const ROUTES = '/v1/integrations/lead-ads/routes';
const HOSTED = '/v1/integrations/hosted-forms';
const ATTENTION = '/v1/integrations/lead-attention';
const APP_SECRET = 'm5-day-meta-app-secret-not-real';
const VERIFY_TOKEN = 'm5-day-meta-verify-token-not-real';
const ORIGIN = 'https://clinic-a.example.com';
const ORIGIN_B = 'https://clinic-b.example.com';
const EVIL = 'https://evil.example.invalid';

// the Page and its form, tenant A (digits only, as Meta ids are)
const PAGE = '1810001';
const FORM = '2810001';
// tenant B's own Page
const PAGE_B = '1820001';
const FORM_B = '2820001';
const PAGE_NOBODY = '1830001'; // a Page no tenant ever connected
const LEAD1 = '9810001'; // webhook, then also swept
const LEAD2 = '9810002'; // webhook never delivered: swept
const LEAD4 = '9810004'; // after the admin mapped the question
const LEAD5 = '9810005'; // a name only: nothing to identify the person by
const PHONE1 = '+971500009101';
const EMAIL1 = 'lead.one@example.com';
const PHONE2 = '+971500009102';
const PHONE4 = '+971500009104';
const PHONE_CONTROL = '+971500009199';
const ANSWER_TEXT = 'After 5pm';
const NAME_ONLY = 'Synthetic Nameonly Lead';

// 08:00:00 UTC on a whole second (Meta's lead times have second precision)
const clock = new TestClock('2032-03-01T08:00:00Z');
const secrets = new WatchedSecrets();
const metrics = new MetricsRegistry();
const logLines: string[] = [];
const logger = createLogger({
  clock,
  destination: {
    write: (l: string) => {
      logLines.push(l);
      return true;
    },
  } as never,
});

let t: TestDb;
let api: ApiHarness;
let fake: MetaGraphFake;
let seed: ReturnType<MetaGraphFake['harness']>;
let keys: IdentityKeys;
let A: Tenant;
let B: Tenant;
let runtime: ReturnType<typeof buildRuntime>;
let poolA: WorkerPool;
let poolB: WorkerPool;
let realFetch: typeof fetch;
let defaultLocation = ''; // tenant A's Page default Location: NOT the tenant's first Location
let firstLocation = '';
const sessions = { admin: '', viewer: '', adminB: '' };
const refused: string[] = [];
let allowedCalls = 0;

const PERMS = [
  'integrations.view',
  'integrations.manage',
  'locations.view',
  'contacts.view',
  'inquiries.view',
  'custom_fields.manage',
];

const events = (event: string, tenant?: Tenant): Json[] =>
  logLines
    .map((l) => JSON.parse(l) as Json)
    .filter((l) => l.event === event && (tenant === undefined || l.tenant_id === tenant.tenantId));

// ---- staff, HTTP, workers --------------------------------------------------------------------------------------------
const memberships = new Map<string, { m: string; tenant: Tenant }>();
async function staff(tenant: Tenant, label: string, perms: string[]): Promise<string> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `${label}@example.invalid`,
  });
  await makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), perms);
  memberships.set(label, { m: m.membershipId, tenant });
  return label;
}
/** A fresh session at the current platform time (the idle limit is an hour; this story jumps a month). */
const cookie = (label: string) => {
  const who = memberships.get(label);
  if (!who) throw new Error(`no staff ${label}`);
  return makeSession(t.db, who.tenant.tenantId, who.m, clock.now(), []);
};
const call = async (
  as: string,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<Captured> =>
  capture(`${api.base}${path}`, {
    method,
    ...withSession(await cookie(as), {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const ok = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return c.body === '' ? {} : JSON.parse(c.body);
};
const header = (c: Captured, name: string) => c.headers.find(([k]) => k === name)?.[1];

/** Runs both pools until nothing is ready (pool a: Page requests; pool b: inbox, sweeps, purge). */
async function drain(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const n = (await poolA.runOnce()).length + (await poolB.runOnce()).length;
    if (n === 0) return;
  }
}
/** The poll interval of the worker pools: the default in src/platform/work (and no override in the worker process). */
function workerPollMs(): number {
  const read = (f: string) => readFileSync(join(import.meta.dirname, '..', 'src', f), 'utf8');
  const m = /pollMs:\s*(\d+)\s*,/.exec(read('platform/work/index.ts'));
  if (!m) throw new Error('the default poll interval of the work pool was not found');
  expect(read('app/worker.ts')).not.toMatch(/pollMs/);
  return Number(m[1]);
}

// ---- the Meta webhook ------------------------------------------------------------------------------------------------
const signedHook = (body: unknown, secret: string = APP_SECRET, signed = true): Promise<Captured> => {
  const raw = JSON.stringify(body);
  return capture(`${api.base}/webhooks/meta`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(signed
        ? { 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` }
        : {}),
    },
    body: raw,
  });
};
const leadEvent = (pageId: string, formId: string, leadId: string) => ({
  object: 'page',
  entry: [
    {
      id: pageId,
      time: 1,
      changes: [{ field: 'leadgen', value: { leadgen_id: leadId, page_id: pageId, form_id: formId } }],
    },
  ],
});
const metaLead = (id: string, over: Partial<Lead> = {}): Lead => ({
  leadId: id,
  formId: FORM,
  createdAt: clock.now(),
  adId: '3810001',
  adsetId: '4810001',
  campaignId: '5810001',
  isOrganic: false,
  answers: [{ key: 'full_name', values: ['Synthetic Leadone Person'] }],
  consents: [],
  ...over,
});

// ---- reading the product -----------------------------------------------------------------------------------------------
const inquiryList = async (as: string): Promise<Json[]> =>
  ok(await call(as, 'GET', '/v1/inquiries?limit=200'), 200).data;
/** The Inquiries and the Contact of one phone number, through the HTTP routes only. */
async function byPhone(as: string, phone: string): Promise<{ contacts: Json[]; inquiries: Json[] }> {
  const all = await inquiryList(as);
  const contacts: Json[] = [];
  for (const id of new Set(all.map((i) => i.contact_id as string))) {
    const c = ok(await call(as, 'GET', `/v1/contacts/${id}`), 200);
    if ((c.contact_points as Json[]).some((p) => p.value === phone)) contacts.push(c);
  }
  const ids = new Set(contacts.map((c) => c.id));
  return { contacts, inquiries: all.filter((i) => ids.has(i.contact_id)) };
}
const inbox = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.inbox')
      .select(['id', 'system', 'vendor_event_id', 'source', 'processed', 'route_id', 'hosted_form_id'])
      .execute(),
  );
const count = (tenant: Tenant, table: string) =>
  t.db.withTenant(tenant.tenantId, async (tx) =>
    Number(
      (await sql<{ n: string }>`select count(*)::text n from ${sql.raw(table)}`.execute(tx.db)).rows[0]?.n,
    ),
  );
const parkedCount = () =>
  t.db.withRouter(
    async (tx) => (await tx.db.selectFrom('inbound.parked_notification').selectAll().execute()).length,
  );
const leadReads = () => fake.requests.filter((r) => r.method === 'GET' && /\/leads\?/.test(r.url)).length;
const subscribeCalls = (pageId: string) =>
  fake.requests.filter((r) => r.method === 'POST' && r.url.includes(`/${pageId}/subscribed_apps`)).length;
const unsubscribeCalls = (pageId: string) =>
  fake.requests.filter((r) => r.method === 'DELETE' && r.url.includes(`/${pageId}/subscribed_apps`)).length;
/** a 404 with the id taken out, so a known-but-foreign id and an unknown id compare byte for byte */
const asUnknown = (c: Captured, id: string) => ({
  status: c.status,
  body: c.body.replaceAll(id, 'ID'),
  type: header(c, 'content-type'),
});
async function sameAsUnknown(
  as: string,
  method: string,
  path: (id: string) => string,
  realId: string,
  body?: unknown,
) {
  const real = await call(as, method, path(realId), body);
  const fresh = uuidv7();
  const other = await call(as, method, path(fresh), body);
  expect(real.status, `${method} ${path(realId)}: ${real.body}`).toBe(404);
  expect(asUnknown(real, realId)).toEqual(asUnknown(other, fresh));
}

beforeAll(async () => {
  // nothing may leave the machine: every request must go to a loopback address
  realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' || input instanceof URL ? input.toString() : (input as Request).url,
    );
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
      refused.push(url.hostname);
      throw new Error(`m5-simulated-day: a request left the machine: ${url.hostname}`);
    }
    allowedCalls += 1;
    return realFetch(input, init);
  }) as typeof fetch;

  t = await createTestDb({ appPoolSize: 8 });
  keys = testKeys();
  fake = new MetaGraphFake();
  await fake.start();
  const graph = (token: () => Promise<string>): LeadAdsChannel =>
    createGraphLeadAds({
      version: FAKE_VERSION,
      appId: FAKE_APP_ID,
      token,
      clock,
      baseUrl: fake.baseUrl,
    });
  seed = fake.harness(graph(async () => FAKE_TOKEN));

  // the worker runtime, line by line as composeWorkerRuntime (src/app/worker.ts) builds it, with the Graph client on the fake
  runtime = buildRuntime(clock);
  const registry = runtime.registry;
  const permissions = buildPermissionCatalogue();
  runtime.inbound.port = createInboundIdentity({ clock });
  registerContactGuards(runtime.automation);
  registerTaskAutomation(runtime.automation, { clock, registry });
  registerContactKinds(registry, t.db);
  registerCompanyKinds(registry);
  const bound = logger.with({ tenantId: 'platform', correlationId: 'worker-process' });
  registerLeadSweep(registry, {
    clock,
    resolve: (r) => {
      const wiring = runtime.inbound.leads;
      if (!wiring) throw new Error('no lead wiring');
      return wiring.resolve(r);
    },
    alert: sweepAlert(bound, new MetricsRegistry()),
    questionAlert: questionAlert(logger, new MetricsRegistry()),
  });
  registerHostedAnswersPurge(registry, { clock, db: t.db, alert: purgeAlert(logger, new MetricsRegistry()) });
  runtime.inbound.deadLetter = inboxDeadLetterAlert(logger, new MetricsRegistry());
  // the product's own reader of the stored token (src/app/leadads-ports.ts uses it); only the base address is the fake's
  const openChannel = (ref: string): LeadAdsChannel =>
    graphLeadAdsFromSecret(secrets, ref, {
      version: FAKE_VERSION,
      appId: FAKE_APP_ID,
      clock,
      baseUrl: fake.baseUrl,
    });
  registerPageRequestKinds(registry, {
    db: t.db,
    clock,
    registry,
    secrets,
    openChannel,
    alert: pageAlert(logger),
    logger,
  });
  runtime.inbound.leads = {
    // the Page's default Location for its leads (M5-04; M5 exit demo D1)
    defaultLocation: pageDefaultLocation,
    resolve: createPageResolver({ db: t.db, openChannel }),
    intake: createLeadIntake({ clock, permissions, keys: fingerprintKeys(Buffer.alloc(32, 9)) }),
  };
  registerInquiryKinds(registry, { clock, reporting: runtime.reporting, bus: runtime.bus, inactivity });

  const limiter = new RateLimiter(clock, {
    copies: 1,
    partnerPerMinute: 100_000,
    clientShare: 0.5,
    uiPerMinute: 100_000,
    preAuthPerMinute: 100_000,
  });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    webhooks: { appSecret: APP_SECRET, verifyToken: VERIFY_TOKEN },
    trustProxyHops: 1,
    rateLimit: { partnerPerMinute: 100_000, uiPerMinute: 100_000, preAuthPerMinute: 100_000 },
    logSink: (l) => logLines.push(l),
    configure: (s) => {
      registerMetaPageRoutes(s.app, s.pipeline, { clock, registry, secrets, metaReady: true });
      registerFormSettingsRoutes(s.app, s.pipeline, { clock });
      registerFormSubmissionRoute(s.app, s.pipeline, { clock, registry });
      registerPublicFormRoutes(s.app, {
        db: t.db,
        log: logger.with({ tenantId: 'platform', correlationId: 'public-form' }),
        clock,
        registry,
        limiter,
        metrics,
      });
      registerContactRoutes(s.app, s.pipeline, { clock, registry, permissions });
      registerInquiryRoutes(s.app, s.pipeline, {
        clock,
        registry,
        permissions,
        bus: runtime.bus,
        reporting: runtime.reporting,
        inactivity,
      });
    },
  });
  // tenant A has TWO Locations, so a Page's default Location can be told apart from "the first one"
  A = await provisionTenant(t.db, {
    name: 'Day Clinic A',
    countryCode: 'AE',
    locations: [
      { name: 'Day Clinic A Marina', ...UAE_LOCATION },
      { name: 'Day Clinic A Hills', ...UAE_LOCATION },
    ],
    firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: 'admin-of-day-clinic-a' },
  });
  // PADR-093: provisioning starts a tenant on the health free-text default. This file provisions directly (not through
  // makeTenant, which does the same override) and its fields are normal text fields created without a classification,
  // so the row provisioning wrote is UPDATED to 'normal' (as test/support/db.ts does).
  await t.db.withTenant(A.tenantId, async ({ db: tx }) => {
    await sql`update platform.field_settings set free_text_default = 'normal'`.execute(tx);
  });
  // the tenant's "first" Location is the oldest, then the lowest id (as lead intake reads it): the Page's default is the OTHER one
  const ordered = await t.db.withTenant(A.tenantId, (tx) =>
    tx.db.selectFrom('platform.location').select('id').orderBy('created_at').orderBy('id').execute(),
  );
  firstLocation = ordered[0]?.id as string;
  defaultLocation = ordered[1]?.id as string;
  expect(new Set([firstLocation, defaultLocation]).size).toBe(2);
  B = await makeTenant(t.db, 'Day Clinic B', 'AE');
  sessions.admin = await staff(A, 'day-admin-a', PERMS);
  sessions.viewer = await staff(A, 'day-viewer-a', ['integrations.view']);
  sessions.adminB = await staff(B, 'day-admin-b', PERMS);
  await makeServiceClient(t.db, A.tenantId, 'website-a', ['forms.submit']);
  await makeServiceClient(t.db, B.tenantId, 'website-b', ['forms.submit']);
  // The delivery fence re-asks for the kind's permission at the hand-over (M6-02, PADR-074 Decision 3). Wired
  // exactly as src/app/worker.ts wires it, because this file's whole point is to run what production runs.
  const fencePermissions = buildPermissionCatalogue();
  const holdsPermission: PermissionAtFence = (tx, membershipId, permission, locationId) =>
    createAccess({
      tx,
      catalogue: fencePermissions,
      actor: { kind: 'membership', id: membershipId },
      clock,
    }).can(permission, locationId ?? undefined);
  poolA = new WorkerPool(t.db, registry, clock, {
    pool: 'a',
    workerId: 'w-m5-a',
    concurrency: 2,
    holdsPermission,
  });
  poolB = new WorkerPool(t.db, registry, clock, {
    pool: 'b',
    workerId: 'w-m5-b',
    concurrency: 2,
    holdsPermission,
  });

  // what Meta has: Tenant A's Page and form with its questions
  seed.seedForm({
    pageId: PAGE,
    formId: FORM,
    questions: [
      { key: 'full_name', label: 'Full name', type: 'FULL_NAME' },
      { key: 'phone_number', label: 'Phone number', type: 'PHONE' },
      { key: 'email', label: 'Email', type: 'EMAIL' },
      { key: 'whatsapp_optin', label: 'Send me offers on WhatsApp', type: 'CUSTOM' },
      { key: 'preferred_time', label: 'Best time to call', type: 'CUSTOM' },
    ],
  });
}, 120_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  await api?.stop();
  await fake?.stop();
  await t?.dispose();
});

// ---- shared state of the story ---------------------------------------------------------------------------------------
let connectionId = '';
let routeId = '';
let lead1Contact = '';
let lead1Inquiry: Json;
let hostedA: { id: string; form_key: string };
let websiteContacts = 0;

describe('step 1: an admin connects a Meta Page over HTTP', () => {
  it('connect is accepted (202 pending), the worker finishes it (done), the Page is listed with health, the token is only in the secret store', async () => {
    const queued = ok(
      await call(sessions.admin, 'POST', PAGES, {
        page_id: PAGE,
        page_name: 'Day Clinic A Page',
        access_token: FAKE_TOKEN,
        default_location_id: defaultLocation,
      }),
      202,
    );
    expect(queued).toMatchObject({ kind: 'connect', status: 'pending', connection_id: null });
    // not connected until the worker has run
    expect(ok(await call(sessions.admin, 'GET', PAGES), 200).data).toEqual([]);
    expect(subscribeCalls(PAGE)).toBe(0);
    await drain();
    const done = ok(await call(sessions.admin, 'GET', `${PAGES}/requests/${queued.id}`), 200);
    expect(done).toMatchObject({ status: 'done', error_code: null });
    connectionId = done.connection_id;
    expect(connectionId).toMatch(/^[0-9a-f-]{36}$/);

    const list = ok(await call(sessions.admin, 'GET', PAGES), 200).data as Json[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: connectionId,
      page_id: PAGE,
      page_name: 'Day Clinic A Page',
      status: 'active',
      health: 'ok',
      default_location_id: defaultLocation,
    });
    routeId = list[0].route_id;
    expect(list[0].connected_at).toBe(clock.now().toISOString());
    // Meta was asked to send this Page's leads to the platform
    expect(subscribeCalls(PAGE)).toBe(1);

    // the token is kept by the secret store only: nowhere in any table, nor in any log line
    expect(secrets.live.size).toBe(1);
    const pg = await t.raw('postgres');
    const tables = (
      await pg.query<{ name: string }>(
        `select format('%I.%I', n.nspname, c.relname) as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema','pg_toast')`,
      )
    ).rows;
    for (const { name } of tables) {
      const r = await pg.query(`select count(*)::int n from ${name} x where strpos(x::text, $1) > 0`, [
        FAKE_TOKEN,
      ]);
      expect(r.rows[0].n, `the Page token is in ${name}`).toBe(0);
    }
    for (const l of logLines) expect(l).not.toContain(FAKE_TOKEN);
  });
});

describe('step 2: a signed lead webhook becomes a Contact and an Inquiry', () => {
  it('the admin maps the consent box over HTTP (a control: before the map the question is not mapped)', async () => {
    const before = ok(await call(sessions.admin, 'GET', `${ROUTES}/${routeId}/questions`), 200)
      .data as Json[];
    expect(before.find((q) => q.field_key === 'whatsapp_optin')).toMatchObject({
      mapped: false,
      standard: false,
    });
    ok(
      await call(sessions.admin, 'PUT', `${ROUTES}/${routeId}/forms/${FORM}/field-maps/whatsapp_optin`, {
        kind: 'consent',
        target: { channel: 'whatsapp', purpose: 'marketing' },
      }),
      200,
    );
  });

  it('the lead is a Contact and an Inquiry only after the worker ran, within minutes of platform time, with its attribution', async () => {
    clock.advance(2 * MIN);
    // the click: the lead exists at Meta from now on; the webhook reaches us 20 seconds later
    const l1 = metaLead(LEAD1, {
      answers: [
        { key: 'full_name', values: ['Synthetic Leadone Person'] },
        { key: 'phone_number', values: [PHONE1] },
        { key: 'email', values: [EMAIL1] },
        { key: 'preferred_time', values: [ANSWER_TEXT] },
      ],
      consents: [{ key: 'whatsapp_optin', checked: true }],
    });
    seed.seedLead(l1);
    clock.advance(20 * SECONDS);
    const hooked = await signedHook(leadEvent(PAGE, FORM, LEAD1));
    expect(hooked.status, hooked.body).toBe(200);
    // stored, not processed: no Contact and no Inquiry yet (the worker is what makes it visible)
    expect(await inquiryList(sessions.admin)).toEqual([]);
    const stored = (await inbox(A)).filter((e) => e.vendor_event_id === LEAD1);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      system: 'meta_leadgen',
      source: 'webhook',
      processed: false,
      route_id: routeId,
    });
    // the worker's real poll interval, read from the product; an idle worker wakes one interval after the webhook
    const pollMs = workerPollMs();
    expect(pollMs).toBeGreaterThan(0);
    expect(pollMs).toBeLessThan(MIN);
    clock.advance(pollMs);
    await drain();

    // within a few minutes of platform time from the lead's own creation
    expect(clock.now().getTime() - l1.createdAt.getTime()).toBeLessThanOrEqual(5 * MIN);
    const { contacts, inquiries } = await byPhone(sessions.admin, PHONE1);
    expect(contacts).toHaveLength(1);
    expect(inquiries).toHaveLength(1);
    lead1Contact = contacts[0].id;
    lead1Inquiry = inquiries[0];
    expect(contacts[0].contact_points.map((p: Json) => p.kind).sort()).toEqual(['email', 'phone']);
    expect(lead1Inquiry.first_touch).toEqual({
      provenance: 'captured',
      source_category: 'meta_ads',
      source_id: null,
      campaign_id: '5810001',
      adset_id: '4810001',
      ad_id: '3810001',
      form_id: FORM,
      organic: false,
      wa_source_type: null,
      first_touch_at: l1.createdAt.toISOString(),
    });
    expect((await inbox(A)).find((e) => e.vendor_event_id === LEAD1)?.processed).toBe(true);
    // the Page's own health did not change
    expect((ok(await call(sessions.admin, 'GET', `${PAGES}/${connectionId}`), 200) as Json).health).toBe(
      'ok',
    );
  });

  it('the consent box is recorded on the PHONE point only (the e-mail on the same lead gets none)', async () => {
    const consents = await t.db.withTenant(
      A.tenantId,
      async (tx) =>
        (
          await sql<{
            kind: string;
            point_kind: string;
            channel: string;
            purpose: string;
            source: string;
            evidence_ref: string | null;
          }>`
          select c.kind, p.kind as point_kind, c.channel, c.purpose, c.source, c.evidence_ref
            from contact.consent c join contact.contact_point p on p.id = c.contact_point_id
           where c.contact_id = ${lead1Contact}`.execute(tx.db)
        ).rows,
    );
    expect(consents).toEqual([
      {
        kind: 'opt_in',
        point_kind: 'phone',
        channel: 'whatsapp',
        purpose: 'marketing',
        source: 'meta_lead_form',
        evidence_ref: LEAD1,
      },
    ]);
  });

  // The Page's default Location (found by this demo as defect D1, fixed 2026-11-28): the Page is connected with a default
  // Location that is NOT the tenant's first, and its lead lands there (`pageDefaultLocation` wired as
  // `LeadWiring.defaultLocation` in both compositions). With one Location the difference cannot be seen; tenant A has two.
  it('the lead lands in the Page default Location (the second Location), not the first', () => {
    expect(lead1Inquiry.location_id).toBe(defaultLocation);
    expect(lead1Inquiry.location_id).not.toBe(firstLocation);
  });
});

describe('step 3: a dropped webhook is swept back, once', () => {
  let swept: Lead;
  it('a lead whose webhook never arrived is not a record before the hour is up', async () => {
    clock.advance(10 * MIN);
    // an organic lead: no ad, flagged organic; its webhook is never sent
    swept = metaLead(LEAD2, {
      adId: null,
      adsetId: null,
      campaignId: null,
      isOrganic: true,
      answers: [
        { key: 'full_name', values: ['Synthetic Leadtwo Person'] },
        { key: 'phone_number', values: [PHONE2] },
      ],
    });
    seed.seedLead(swept);
    clock.advance(10 * MIN);
    await drain();
    expect((await inbox(A)).some((e) => e.vendor_event_id === LEAD2)).toBe(false);
    expect((await byPhone(sessions.admin, PHONE2)).inquiries).toEqual([]);
  });

  it('the hourly sweep brings it back: stored once as a sweep entry, one Contact, one Inquiry with its attribution', async () => {
    clock.advance(HOUR);
    await drain();
    const entries = (await inbox(A)).filter((e) => e.vendor_event_id === LEAD2);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ source: 'sweep', processed: true, route_id: routeId });
    const { contacts, inquiries } = await byPhone(sessions.admin, PHONE2);
    expect(contacts).toHaveLength(1);
    expect(inquiries).toHaveLength(1);
    // an organic lead: the organic flag is set and the source is organic social, with no ad ids (as the code does)
    expect(inquiries[0].first_touch).toMatchObject({
      source_category: 'organic_social',
      organic: true,
      ad_id: null,
      adset_id: null,
      campaign_id: null,
      form_id: FORM,
      first_touch_at: swept.createdAt.toISOString(),
    });
  });

  it('the next hours find both leads again and make nothing new; the lead delivered by webhook AND swept is one entry and one Inquiry', async () => {
    const readsBefore = leadReads();
    for (let i = 0; i < 3; i++) {
      clock.advance(HOUR);
      await drain();
    }
    const l1 = (await inbox(A)).filter((e) => e.vendor_event_id === LEAD1);
    expect(l1).toHaveLength(1);
    expect(l1[0]?.source).toBe('webhook'); // the first arrival wins; the sweep adds nothing
    expect((await inbox(A)).filter((e) => e.vendor_event_id === LEAD2)).toHaveLength(1);
    expect((await byPhone(sessions.admin, PHONE1)).inquiries).toHaveLength(1);
    expect((await byPhone(sessions.admin, PHONE2)).inquiries).toHaveLength(1);
    // negative control: the sweep really did run again each hour (it read the Page's leads at Meta each time)
    expect(leadReads() - readsBefore).toBeGreaterThanOrEqual(3);
  });

  // The Page's health and last success (found by this demo as defect D2, fixed 2026-11-28; TASKS-M5 M5-04 condition (v)):
  // the sweep writes `last_success_at` and `health` after each successful read, so the Page list shows when it last worked.
  it('after the sweeps succeeded the Page shows the time of its last successful read', async () => {
    const page = ok(await call(sessions.admin, 'GET', `${PAGES}/${connectionId}`), 200);
    expect(page.last_success_at).toBe(clock.now().toISOString());
  });
});

describe('step 4: an unmapped question is listed, its answer is kept apart until mapped', () => {
  it('the question appears (not mapped, not a standard field) in the questions route, a standard one and the mapped box are marked', async () => {
    const qs = ok(await call(sessions.admin, 'GET', `${ROUTES}/${routeId}/questions`), 200).data as Json[];
    const by = new Map<string, Json>(qs.map((q) => [q.field_key, q]));
    expect(by.get('preferred_time')).toMatchObject({
      form_id: FORM,
      label: 'Best time to call',
      type: 'CUSTOM',
      mapped: false,
      standard: false,
    });
    expect(by.get('phone_number')).toMatchObject({ mapped: false, standard: true });
    expect(by.get('whatsapp_optin')).toMatchObject({ mapped: true });
    // the admin was told once, on the tenant's own line, with the route and a count (no answer, no label)
    const said = events('inbound.form_question_unmapped', A);
    expect(said.length).toBeGreaterThanOrEqual(1);
    for (const l of said) expect(JSON.stringify(l)).not.toContain('Best time');
    expect(events('inbound.form_question_unmapped', B)).toEqual([]);
  });

  it('the answer is listed with its label; a viewer with integrations.view only sees the same count and no sample', async () => {
    const list = ok(await call(sessions.admin, 'GET', `${ROUTES}/${routeId}/unmapped-answers`), 200)
      .data as Json[];
    expect(list).toEqual([
      {
        form_id: FORM,
        label: 'Best time to call',
        field_key: 'preferred_time',
        reason: 'no_mapping',
        count: 1,
        last_seen: expect.any(String),
        // free text is never shown as a sample (only choice answers are), also not to a caller who may read every Contact
        samples: [],
      },
    ]);
    const viewer = ok(await call(sessions.viewer, 'GET', `${ROUTES}/${routeId}/unmapped-answers`), 200)
      .data as Json[];
    expect(viewer).toHaveLength(1);
    expect(viewer[0]).toMatchObject({ field_key: 'preferred_time', count: 1, samples: [] });
  });

  it('the answer is not on the Contact or the Inquiry: it is kept apart, with the Contact id so an erasure finds it', async () => {
    const contact = await call(sessions.admin, 'GET', `/v1/contacts/${lead1Contact}`);
    const inquiry = await call(sessions.admin, 'GET', `/v1/inquiries/${lead1Inquiry.id}`);
    expect(contact.body).not.toContain(ANSWER_TEXT);
    expect(inquiry.body).not.toContain(ANSWER_TEXT);
    expect(JSON.parse(inquiry.body).custom_fields).toEqual({});
    const kept = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.unmapped_answer')
        .select(['field_key', 'reason', 'raw_values', 'contact_id'])
        .execute(),
    );
    expect(kept).toEqual([
      {
        field_key: 'preferred_time',
        reason: 'no_mapping',
        raw_values: [ANSWER_TEXT],
        contact_id: lead1Contact,
      },
    ]);
  });

  it('once the admin maps it to an Inquiry field the list clears and the NEXT lead follows the map (existing records are not back-filled)', async () => {
    ok(
      await call(sessions.admin, 'POST', '/v1/custom-field-definitions', {
        entity_type: 'inquiry',
        key: 'call_time',
        label: 'Best time to call',
        field_type: 'text',
      }),
      201,
    );
    ok(
      await call(sessions.admin, 'PUT', `${ROUTES}/${routeId}/forms/${FORM}/field-maps/preferred_time`, {
        kind: 'inquiry_field',
        target: { field_key: 'call_time' },
      }),
      200,
    );
    expect(ok(await call(sessions.admin, 'GET', `${ROUTES}/${routeId}/unmapped-answers`), 200).data).toEqual(
      [],
    );
    const q = (
      ok(await call(sessions.admin, 'GET', `${ROUTES}/${routeId}/questions`), 200).data as Json[]
    ).find((x) => x.field_key === 'preferred_time');
    expect(q).toMatchObject({ mapped: true });

    clock.advance(10 * MIN);
    seed.seedLead(
      metaLead(LEAD4, {
        answers: [
          { key: 'full_name', values: ['Synthetic Leadfour Person'] },
          { key: 'phone_number', values: [PHONE4] },
          { key: 'preferred_time', values: ['Mornings'] },
        ],
      }),
    );
    clock.advance(20 * SECONDS);
    expect((await signedHook(leadEvent(PAGE, FORM, LEAD4))).status).toBe(200);
    clock.advance(workerPollMs());
    await drain();
    const { inquiries } = await byPhone(sessions.admin, PHONE4);
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0].custom_fields).toEqual({ call_time: 'Mornings' });
    expect(ok(await call(sessions.admin, 'GET', `${ROUTES}/${routeId}/unmapped-answers`), 200).data).toEqual(
      [],
    );
    // the earlier Inquiry was not rewritten
    expect(
      JSON.parse((await call(sessions.admin, 'GET', `/v1/inquiries/${lead1Inquiry.id}`)).body).custom_fields,
    ).toEqual({});
  });
});

describe('step 5: forged webhooks and another tenant Page store nothing', () => {
  it('a wrong or missing signature is refused 401 and stores nothing; the same body with the right signature is stored (control)', async () => {
    const snapshot = async () => [
      await inbox(A),
      await inbox(B),
      await parkedCount(),
      await count(A, 'platform.work_item'),
    ];
    const before = await snapshot();
    seed.seedLead(
      metaLead('9810099', {
        answers: [
          { key: 'full_name', values: ['Synthetic Control Person'] },
          { key: 'phone_number', values: [PHONE_CONTROL] },
        ],
      }),
    );
    const body = leadEvent(PAGE, FORM, '9810099');
    expect((await signedHook(body, 'a-wrong-secret-of-the-right-length-0001')).status).toBe(401);
    expect((await signedHook(body, APP_SECRET, false)).status).toBe(401);
    expect(await snapshot()).toEqual(before);
    // the control: signed with the app secret, the same body is accepted and stored in tenant A only
    expect((await signedHook(body)).status).toBe(200);
    const after = await inbox(A);
    expect(after.filter((e) => e.vendor_event_id === '9810099')).toHaveLength(1);
    expect((await inbox(B)).some((e) => e.vendor_event_id === '9810099')).toBe(false);
    // processed like any other lead (and it is the one lead of the story that came by a signed control webhook)
    clock.advance(workerPollMs());
    await drain();
    expect((await byPhone(sessions.admin, PHONE_CONTROL)).inquiries).toHaveLength(1);
  });

  it('a validly signed event for a Page nobody connected is parked (ids only) and stored in no tenant', async () => {
    const [inboxA, inboxB, parked] = [(await inbox(A)).length, (await inbox(B)).length, await parkedCount()];
    expect((await signedHook(leadEvent(PAGE_NOBODY, '2830001', '9830001'))).status).toBe(200);
    await drain();
    expect(await parkedCount()).toBe(parked + 1);
    expect([(await inbox(A)).length, (await inbox(B)).length]).toEqual([inboxA, inboxB]);
  });

  it("tenant B asking to connect A's Page ends like asking for a Page nobody has: failed page_unavailable, nothing stored, no subscription", async () => {
    const subscribes = subscribeCalls(PAGE);
    const secretsBefore = secrets.live.size;
    const connect = async (pageId: string) => {
      const q = ok(
        await call(sessions.adminB, 'POST', PAGES, {
          page_id: pageId,
          page_name: 'Not Theirs Page',
          access_token: FAKE_TOKEN,
        }),
        202,
      );
      await drain();
      return ok(await call(sessions.adminB, 'GET', `${PAGES}/requests/${q.id}`), 200);
    };
    const theirs = await connect(PAGE);
    const unknown = await connect('1830009');
    for (const r of [theirs, unknown])
      expect(r).toMatchObject({
        kind: 'connect',
        status: 'failed',
        error_code: 'page_unavailable',
        connection_id: null,
      });
    expect(ok(await call(sessions.adminB, 'GET', PAGES), 200).data).toEqual([]);
    expect(await count(B, 'inbound.route')).toBe(0);
    expect(await count(B, 'inbound.inbox')).toBe(0);
    expect(subscribeCalls(PAGE)).toBe(subscribes);
    expect(secrets.live.size).toBe(secretsBefore); // B's token was deleted again
    // A's Page is untouched (control)
    expect(ok(await call(sessions.admin, 'GET', `${PAGES}/${connectionId}`), 200)).toMatchObject({
      status: 'active',
      route_id: routeId,
    });
  });
});

describe('step 6: a hosted website form and a server-side form', () => {
  const body = (submission: string, phone: string, over: Json = {}) => ({
    submission_id: submission,
    elapsed_ms: 8_200,
    website: '',
    fields: { full_name: 'Synthetic Website Person', phone },
    consents: {},
    ...over,
  });
  const publicPost = (key: string, payload: Json, origin: string | undefined, ip: string) =>
    capture(`${api.base}/v1/public/forms/${encodeURIComponent(key)}/submissions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(origin ? { origin } : {}),
        'x-forwarded-for': ip,
      },
      body: JSON.stringify(payload),
    });
  const preflight = (key: string, origin: string) =>
    capture(`${api.base}/v1/public/forms/${encodeURIComponent(key)}/submissions`, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
  const corsOf = (c: Captured) => c.headers.filter(([k]) => k.startsWith('access-control-'));
  let ip1Submissions = 0;

  it('the admin creates the form over HTTP (the server makes the key); the CORS preflight echoes the allowed Origin only', async () => {
    hostedA = ok(
      await call(sessions.admin, 'POST', HOSTED, {
        allowed_origins: [ORIGIN],
        rate_limit_per_minute: 60,
        rate_limit_per_source_per_minute: 2,
      }),
      201,
    );
    expect(hostedA.form_key.length).toBeGreaterThanOrEqual(24);
    const pre = await preflight(hostedA.form_key, ORIGIN);
    expect(pre.status).toBe(204);
    expect(header(pre, 'access-control-allow-origin')).toBe(ORIGIN);
    expect(header(pre, 'access-control-allow-methods')).toBe('POST');
    expect((header(pre, 'vary') ?? '').toLowerCase()).toContain('origin');
    // a bad Origin gets the same refusal as an unknown key, and no CORS headers at all
    const bad = await preflight(hostedA.form_key, EVIL);
    const unknown = await preflight(`unknown-${uuidv7()}`, ORIGIN);
    expect(bad.status).toBe(404);
    expect(corsOf(bad)).toEqual([]);
    expect(stable(bad)).toEqual(stable(unknown));
  });

  it('a public submission from the allowed Origin is a Contact and an Inquiry with source website, only after the worker ran', async () => {
    const phone = '+971500009201';
    const before = (await inbox(A)).length;
    const r = await publicPost(hostedA.form_key, body('sub_day_000001', phone), ORIGIN, '203.0.113.7');
    ip1Submissions += 1;
    expect(r.status, r.body).toBe(202);
    expect(header(r, 'access-control-allow-origin')).toBe(ORIGIN);
    expect((await inbox(A)).length).toBe(before + 1);
    expect((await byPhone(sessions.admin, phone)).inquiries).toEqual([]); // stored, not processed
    clock.advance(workerPollMs());
    await drain();
    const { contacts, inquiries } = await byPhone(sessions.admin, phone);
    expect(contacts).toHaveLength(1);
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0].first_touch).toMatchObject({
      source_category: 'website',
      organic: false,
      ad_id: null,
      form_id: null,
      provenance: 'captured',
    });
    websiteContacts += 1;
    // the separate copy of the answers is gone once they became records
    expect(await count(A, 'inbound.hosted_submission')).toBe(0);
  });

  it('a bad Origin and an over-limit source are refused and store nothing; another source is not limited', async () => {
    const snapshot = async () => [
      (await inbox(A)).length,
      await count(A, 'inbound.hosted_submission'),
      await count(A, 'platform.work_item'),
    ];
    const before = await snapshot();
    const evil = await publicPost(
      hostedA.form_key,
      body('sub_day_000002', '+971500009202'),
      EVIL,
      '203.0.113.7',
    );
    const unknownKey = await publicPost(
      `unknown-${uuidv7()}`,
      body('sub_day_000002', '+971500009202'),
      ORIGIN,
      '203.0.113.7',
    );
    expect(evil.status).toBe(404);
    expect(corsOf(evil)).toEqual([]);
    expect(stable(evil)).toEqual(stable(unknownKey));
    expect(await snapshot()).toEqual(before);

    // the limit is 2 a minute per source: the second is the last one let through, the third is refused
    const second = await publicPost(
      hostedA.form_key,
      body('sub_day_000003', '+971500009203'),
      ORIGIN,
      '203.0.113.7',
    );
    ip1Submissions += 1;
    expect(second.status, second.body).toBe(202);
    const afterSecond = await snapshot();
    const third = await publicPost(
      hostedA.form_key,
      body('sub_day_000004', '+971500009204'),
      ORIGIN,
      '203.0.113.7',
    );
    expect(third.status).toBe(429);
    expect(Number(header(third, 'retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await snapshot()).toEqual(afterSecond);
    expect(ip1Submissions).toBe(2);
    // control: another source is not limited by it
    const other = await publicPost(
      hostedA.form_key,
      body('sub_day_000005', '+971500009205'),
      ORIGIN,
      '203.0.113.8',
    );
    expect(other.status, other.body).toBe(202);
    clock.advance(workerPollMs());
    await drain();
    for (const p of ['+971500009203', '+971500009205']) {
      expect((await byPhone(sessions.admin, p)).inquiries).toHaveLength(1);
      websiteContacts += 1;
    }
    // the refused ones made nothing
    for (const p of ['+971500009202', '+971500009204'])
      expect((await byPhone(sessions.admin, p)).inquiries).toEqual([]);
  });

  it('a server-side submission through a service client is the same, a repeat (same key, or another key and the same submission id) creates nothing', async () => {
    const phone = '+971500009206';
    // a service client's token lives 15 minutes: signed when it is used (the platform clock has moved on since setup)
    const submit = async (client: 'website-a' | 'website-b', payload: Json, key: string) =>
      capture(`${api.base}/v1/form-submissions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await api.token({ tenantId: (client === 'website-a' ? A : B).tenantId, clientId: client })}`,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(payload),
      });
    const payload = {
      form_key: hostedA.form_key,
      submission_id: 'sub_server_000001',
      fields: { full_name: 'Synthetic Server Person', phone },
      consents: {},
    };
    const key = uuidv7();
    const first = await submit('website-a', payload, key);
    expect(first.status, first.body).toBe(202);
    expect(JSON.parse(first.body)).toEqual({ submission_id: 'sub_server_000001', status: 'accepted' });
    const replay = await submit('website-a', payload, key);
    expect(replay.status).toBe(202);
    expect(header(replay, 'idempotent-replayed')).toBe('true');
    const again = await submit('website-a', payload, uuidv7());
    expect(again.status).toBe(202);
    const inboxRows = (await inbox(A)).filter((e) => e.vendor_event_id.endsWith(':sub_server_000001'));
    expect(inboxRows).toHaveLength(1);
    // the same key with another body is refused
    const other = await submit('website-a', { ...payload, submission_id: 'sub_server_000002' }, key);
    expect(other.status).toBe(422);
    expect((await inbox(A)).some((e) => e.vendor_event_id.endsWith(':sub_server_000002'))).toBe(false);
    clock.advance(workerPollMs());
    await drain();
    const { inquiries } = await byPhone(sessions.admin, phone);
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0].first_touch).toMatchObject({ source_category: 'website' });
    websiteContacts += 1;
    // the other tenant's client cannot write through A's key: it answers like an unknown key
    const viaB = await submit('website-b', { ...payload, submission_id: 'sub_server_000003' }, uuidv7());
    const unknown = await submit(
      'website-b',
      { ...payload, submission_id: 'sub_server_000003', form_key: `unknown-${uuidv7()}` },
      uuidv7(),
    );
    expect(viaB.status).toBe(404);
    expect(stable(viaB)).toEqual(stable(unknown));
    expect(await count(B, 'inbound.inbox')).toBe(0);
    expect(websiteContacts).toBe(4);
  });
});

describe('step 7: a lead that cannot be processed is shown and said; unprocessed website answers are purged after 30 days', () => {
  let metaDead = '';
  let hostedDead = '';
  let hostedDeadForm: { id: string; form_key: string };
  let storedAt: Date;

  it('a Meta lead with a name only goes to the dead letters: listed as needs_action with its code, said once on the tenant log line', async () => {
    seed.seedLead(metaLead(LEAD5, { answers: [{ key: 'full_name', values: [NAME_ONLY] }] }));
    expect((await signedHook(leadEvent(PAGE, FORM, LEAD5))).status).toBe(200);
    clock.advance(workerPollMs());
    await drain();
    const entry = (await inbox(A)).find((e) => e.vendor_event_id === LEAD5);
    expect(entry).toMatchObject({ processed: false, source: 'webhook' });
    metaDead = entry?.id as string;
    expect((await inbox(A)).filter((e) => e.vendor_event_id === LEAD5)).toHaveLength(1);
  });

  it('a website submission identified by its map whose map was removed before processing goes the same way and keeps its answers', async () => {
    hostedDeadForm = ok(await call(sessions.admin, 'POST', HOSTED, { allowed_origins: [ORIGIN] }), 201);
    const map = `${HOSTED}/${hostedDeadForm.id}/field-maps/mobile`;
    ok(await call(sessions.admin, 'PUT', map, { kind: 'contact', target: { field: 'phone' } }), 200);
    clock.advance(MIN);
    storedAt = clock.now();
    const r = await capture(`${api.base}/v1/public/forms/${hostedDeadForm.form_key}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': '203.0.113.20' },
      body: JSON.stringify({
        submission_id: 'sub_day_dead01',
        elapsed_ms: 9_000,
        website: '',
        fields: { full_name: 'Synthetic Deadmap Person', mobile: '+971500009301' },
        consents: {},
      }),
    });
    expect(r.status, r.body).toBe(202);
    expect(await count(A, 'inbound.hosted_submission')).toBe(1);
    // the admin removes the map before the worker has run
    expect((await call(sessions.admin, 'DELETE', map)).status).toBe(204);
    clock.advance(workerPollMs());
    await drain();
    const entry = (await inbox(A)).find((e) => e.hosted_form_id === hostedDeadForm.id);
    expect(entry).toMatchObject({ processed: false, system: 'hosted_form' });
    hostedDead = entry?.id as string;
    expect((await byPhone(sessions.admin, '+971500009301')).inquiries).toEqual([]);
    // the answers are still held, apart from any Contact
    expect(await count(A, 'inbound.hosted_submission')).toBe(1);
  });

  it('lead-attention lists both (dead first, with the code and ids only); it is said on the tenant log line, never for B', async () => {
    const forbidden = await call(await staff(A, 'day-nobody-a', ['locations.view']), 'GET', ATTENTION);
    expect(forbidden.status).toBe(403);
    // both arrived minutes ago by the platform clock: not listed before the 15 minutes are over
    expect(ok(await call(sessions.admin, 'GET', ATTENTION), 200).total).toBe(0);
    clock.advance(ATTENTION_GRACE_MS);
    const r = await call(sessions.admin, 'GET', ATTENTION);
    expect(header(r, 'cache-control')).toBe('no-store');
    const body = JSON.parse(r.body) as Json;
    expect(body.total).toBe(2);
    expect(body.data.map((d: Json) => [d.inbox_id, d.system, d.status, d.reason]).sort()).toEqual(
      [
        [metaDead, 'meta_leadgen', 'needs_action', 'lead_not_identified'],
        [hostedDead, 'hosted_form', 'needs_action', 'lead_not_identified'],
      ].sort(),
    );
    expect(body.data.find((d: Json) => d.inbox_id === metaDead)).toMatchObject({
      route_id: routeId,
      external_id: LEAD5,
      arrived_by: 'webhook',
    });
    expect(body.data.find((d: Json) => d.inbox_id === hostedDead)).toMatchObject({
      hosted_form_id: hostedDeadForm.id,
      external_id: 'sub_day_dead01',
      arrived_by: 'hosted_form',
    });
    for (const text of ['Synthetic', '+97150', NAME_ONLY, 'example.invalid'])
      expect(r.body).not.toContain(text);
    // said on the operations log: on A's line, with a code and the work item id, never an answer
    const said = events('inbound.inbox_dead_lettered', A);
    expect(said).toHaveLength(2);
    for (const l of said) expect(l.reason_code).toBe('lead_not_identified');
    expect(events('inbound.inbox_dead_lettered', B)).toEqual([]);
    for (const l of logLines) expect(l).not.toContain(NAME_ONLY);
  });

  it('the answers are purged only after 30 days of PLATFORM time, warned from day 23, and a Contact made from a submission is never touched', async () => {
    const answersLeft = () => count(A, 'inbound.hosted_submission');
    const warned = () => events('inbound.hosted_answers_expiring', A).length;
    const purged = () => events('inbound.hosted_answers_purged', A);
    const firstWarning: number[] = [];
    let purgedAtAge = Number.NaN;
    for (let day = 1; day <= 33; day++) {
      clock.advance(DAY);
      await drain();
      const age = (clock.now().getTime() - storedAt.getTime()) / DAY; // days since the answers were stored
      if (warned() > 0 && firstWarning.length === 0) firstWarning.push(age);
      if (age < 23) expect(warned(), `no warning before day 23 (age ${age})`).toBe(0);
      if (age <= 30) {
        expect(await answersLeft(), `kept until day 30 (age ${age})`).toBe(1);
        expect(purged()).toEqual([]);
      }
      if (purged().length > 0 && Number.isNaN(purgedAtAge)) purgedAtAge = age;
    }
    // the warning came with the first daily run at or after day 23, and the delete with the first after day 30
    expect(firstWarning).toHaveLength(1);
    expect(firstWarning[0]).toBeGreaterThanOrEqual(23);
    expect(firstWarning[0]).toBeLessThan(24);
    expect(purgedAtAge).toBeGreaterThan(30);
    expect(purgedAtAge).toBeLessThan(31);
    expect(purged()).toHaveLength(1);
    expect(purged()[0]).toMatchObject({ count: 1, reason_code: 'answers_retention' });
    expect(await answersLeft()).toBe(0);
    expect(events('inbound.hosted_answers_purged', B)).toEqual([]);
    // the people who DID become Contacts are untouched (control): their Inquiries are still readable
    for (const p of [PHONE1, PHONE2, PHONE4, '+971500009201', '+971500009206'])
      expect((await byPhone(sessions.admin, p)).inquiries, p).toHaveLength(1);
    expect(websiteContacts).toBe(4);
    // the dead entry itself is still listed for staff (its answers are gone, the entry is not)
    expect(ok(await call(sessions.admin, 'GET', ATTENTION), 200).total).toBe(2);
  }, 180_000);
});

describe('step 8: a second tenant sees none of it; a removed Page can be connected by another tenant as a new route', () => {
  let pageBConnection = '';
  let ownInquiry = '';
  let ownContact = '';
  let ownHosted: { id: string; form_key: string };
  let aInquiries: Json[];
  let aMaps: Json;

  it('tenant B has data of its own first: a Page, a lead, a hosted form and a submission', async () => {
    seed.seedForm({
      pageId: PAGE_B,
      formId: FORM_B,
      questions: [{ key: 'full_name', label: 'Full name', type: 'FULL_NAME' }],
    });
    const q = ok(
      await call(sessions.adminB, 'POST', PAGES, {
        page_id: PAGE_B,
        page_name: 'Day Clinic B Page',
        access_token: FAKE_TOKEN,
        default_location_id: B.locationIds[0],
      }),
      202,
    );
    await drain();
    pageBConnection = ok(await call(sessions.adminB, 'GET', `${PAGES}/requests/${q.id}`), 200).connection_id;
    expect(pageBConnection).toMatch(/^[0-9a-f-]{36}$/);
    seed.seedLead(
      metaLead('9820001', {
        formId: FORM_B,
        answers: [
          { key: 'full_name', values: ['Synthetic Betalead Person'] },
          { key: 'phone_number', values: ['+971500009401'] },
        ],
      }),
    );
    expect((await signedHook(leadEvent(PAGE_B, FORM_B, '9820001'))).status).toBe(200);
    ownHosted = ok(await call(sessions.adminB, 'POST', HOSTED, { allowed_origins: [ORIGIN_B] }), 201);
    const sub = await capture(`${api.base}/v1/public/forms/${ownHosted.form_key}/submissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN_B, 'x-forwarded-for': '203.0.113.30' },
      body: JSON.stringify({
        submission_id: 'sub_day_b00001',
        elapsed_ms: 9_000,
        website: '',
        fields: { full_name: 'Synthetic Betaweb Person', phone: '+971500009402' },
        consents: {},
      }),
    });
    expect(sub.status, sub.body).toBe(202);
    clock.advance(workerPollMs());
    await drain();
    const own = await inquiryList(sessions.adminB);
    expect(own).toHaveLength(2);
    expect(own.map((i) => i.first_touch.source_category).sort()).toEqual(['meta_ads', 'website']);
    ownInquiry = own[0].id;
    ownContact = own[0].contact_id;
    expect(ok(await call(sessions.adminB, 'GET', PAGES), 200).data.map((p: Json) => p.page_id)).toEqual([
      PAGE_B,
    ]);
    expect(ok(await call(sessions.adminB, 'GET', HOSTED), 200).data.map((h: Json) => h.id)).toEqual([
      ownHosted.id,
    ]);
    expect(ok(await call(sessions.adminB, 'GET', ATTENTION), 200).total).toBe(0);
  });

  it("B's lists hold none of A's records (A has plenty); B's reads of A's ids answer the same 404 as an unknown id", async () => {
    aInquiries = await inquiryList(sessions.admin);
    expect(aInquiries.length).toBe(8); // A: four leads (webhook, swept, mapped, control) and four website submissions
    const bIds = new Set((await inquiryList(sessions.adminB)).map((i) => i.id));
    for (const i of aInquiries) expect(bIds.has(i.id)).toBe(false);
    expect(ok(await call(sessions.admin, 'GET', ATTENTION), 200).total).toBe(2); // A has things to see; B sees none (above)

    await sameAsUnknown(sessions.adminB, 'GET', (id) => `${PAGES}/${id}`, connectionId);
    await sameAsUnknown(sessions.adminB, 'POST', (id) => `${PAGES}/${id}/pause`, connectionId);
    await sameAsUnknown(sessions.adminB, 'POST', (id) => `${PAGES}/${id}/remove`, connectionId);
    await sameAsUnknown(sessions.adminB, 'GET', (id) => `${ROUTES}/${id}/questions`, routeId);
    await sameAsUnknown(sessions.adminB, 'GET', (id) => `${ROUTES}/${id}/unmapped-answers`, routeId);
    await sameAsUnknown(sessions.adminB, 'GET', (id) => `${ROUTES}/${id}/forms/${FORM}/field-maps`, routeId);
    await sameAsUnknown(
      sessions.adminB,
      'PUT',
      (id) => `${ROUTES}/${id}/forms/${FORM}/field-maps/preferred_time`,
      routeId,
      { kind: 'ignore' },
    );
    await sameAsUnknown(sessions.adminB, 'GET', (id) => `${HOSTED}/${id}`, hostedA.id);
    await sameAsUnknown(sessions.adminB, 'GET', (id) => `${HOSTED}/${id}/field-maps`, hostedA.id);
    await sameAsUnknown(sessions.adminB, 'GET', (id) => `${HOSTED}/${id}/unmapped-answers`, hostedA.id);
    await sameAsUnknown(sessions.adminB, 'GET', (id) => `/v1/inquiries/${id}`, lead1Inquiry.id);
    await sameAsUnknown(sessions.adminB, 'GET', (id) => `/v1/contacts/${id}`, lead1Contact);
    // B's own ids work for B (control: the 404s above are not B being unable to read)
    expect(ok(await call(sessions.adminB, 'GET', `/v1/inquiries/${ownInquiry}`), 200).id).toBe(ownInquiry);
    expect(ok(await call(sessions.adminB, 'GET', `/v1/contacts/${ownContact}`), 200).id).toBe(ownContact);
    expect(ok(await call(sessions.adminB, 'GET', `${PAGES}/${pageBConnection}`), 200).page_id).toBe(PAGE_B);

    // A's data is untouched by B's attempts
    expect(ok(await call(sessions.admin, 'GET', `${PAGES}/${connectionId}`), 200)).toMatchObject({
      status: 'active',
    });
    expect((await inquiryList(sessions.admin)).length).toBe(aInquiries.length);
    aMaps = ok(await call(sessions.admin, 'GET', `${ROUTES}/${routeId}/forms/${FORM}/field-maps`), 200).data;
    expect(aMaps.map((m: Json) => m.field_key).sort()).toEqual(['preferred_time', 'whatsapp_optin']);
  });

  it("A removes its Page; B then connects the same Page as a NEW route that has none of A's maps", async () => {
    const unsubscribes = unsubscribeCalls(PAGE);
    const q = ok(await call(sessions.admin, 'POST', `${PAGES}/${connectionId}/remove`), 202);
    expect(q).toMatchObject({ kind: 'remove', status: 'pending' });
    await drain();
    expect(ok(await call(sessions.admin, 'GET', `${PAGES}/requests/${q.id}`), 200)).toMatchObject({
      status: 'done',
    });
    expect(ok(await call(sessions.admin, 'GET', `${PAGES}/${connectionId}`), 200).status).toBe('removed');
    expect(unsubscribeCalls(PAGE)).toBe(unsubscribes + 1);
    expect(secrets.live.size).toBe(1); // only tenant B's own Page token is left

    const subscribes = subscribeCalls(PAGE);
    const connect = ok(
      await call(sessions.adminB, 'POST', PAGES, {
        page_id: PAGE,
        page_name: 'Day Clinic B Second Page',
        access_token: FAKE_TOKEN,
      }),
      202,
    );
    await drain();
    const done = ok(await call(sessions.adminB, 'GET', `${PAGES}/requests/${connect.id}`), 200);
    expect(done).toMatchObject({ status: 'done', error_code: null });
    expect(subscribeCalls(PAGE)).toBe(subscribes + 1);
    const pages = ok(await call(sessions.adminB, 'GET', PAGES), 200).data as Json[];
    const mine = pages.find((p) => p.page_id === PAGE) as Json;
    expect(mine).toMatchObject({ status: 'active', health: 'ok' });
    // a new route, never A's, and none of A's field maps or answers
    expect(mine.route_id).not.toBe(routeId);
    expect(
      ok(await call(sessions.adminB, 'GET', `${ROUTES}/${mine.route_id}/forms/${FORM}/field-maps`), 200).data,
    ).toEqual([]);
    expect(
      ok(await call(sessions.adminB, 'GET', `${ROUTES}/${mine.route_id}/unmapped-answers`), 200).data,
    ).toEqual([]);
    // A's route and maps are still A's; A's old leads (older than the 48 hours a sweep reads) did not move to B
    expect(
      ok(await call(sessions.admin, 'GET', `${ROUTES}/${routeId}/forms/${FORM}/field-maps`), 200).data,
    ).toEqual(aMaps);
    expect((await inbox(B)).filter((e) => e.route_id === mine.route_id)).toEqual([]);
    expect((await inquiryList(sessions.adminB)).length).toBe(2);
    expect((await inquiryList(sessions.admin)).length).toBe(aInquiries.length);
    // and A's answer on the old route stays kept for A: B sees nothing of it
    await sameAsUnknown(sessions.adminB, 'GET', (id) => `${ROUTES}/${id}/questions`, routeId);
  });

  it('nothing left the machine, and no personal data or token reached the logs', () => {
    expect(refused).toEqual([]);
    expect(allowedCalls).toBeGreaterThan(0);
    expect(fake.requests.length).toBeGreaterThan(0);
    for (const l of logLines)
      for (const text of [FAKE_TOKEN, PHONE1, PHONE2, EMAIL1, ANSWER_TEXT, 'Synthetic', '+9715000'])
        expect(l).not.toContain(text);
  });
});
