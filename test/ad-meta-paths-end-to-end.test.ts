// M16-15: the three Meta paths end to end, and the privacy check with planted ids, in one run. Everything goes through the REAL
// composed API (`composeApi`) and the REAL worker composition (`composeWorkerRuntime`) on real PostgreSQL 18. Only the two places
// where Meta would be are made up: the Graph API of lead ads (support/meta-graph-fake.ts, behind a router on the global `fetch`) and
// the Conversions API (support/meta-events-fake.ts, behind the adapter's test seam: the composed worker's three ad-result kinds are
// replaced by the same kinds with `metaAdSenders`, as production wires them). Google's path is ad-google-end-to-end.test.ts.
// Synthetic data only; time from the TestClock.
//   * lead form, click to WhatsApp, website click: click -> lead -> stage change -> one event to Meta, once; a person who said no and
//     an erased person send nothing; a stage moved back and entered again sends nothing more (Meta has no correction)
//   * a moved and a restored business send nothing old
//   * planted gclid, fbclid, click-to-WhatsApp id and visitor id are in no logger or console line, database server log, audit row,
//     work item, change feed entry, webhook delivery or API error body

import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { metaAdSenders, registerAdResults } from '../src/app/ad-results.ts';
import { buildPermissionCatalogue, type ComposedApi, composeApi } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import {
  asRestored,
  connectAdPlatform,
  createAdRule,
  endOpenAfterRestore,
  ensureAdResultSenders,
  setAdResultMode,
  setAdResultSwitches,
  switchOffAfterRestore,
} from '../src/modules/adresult/index.ts';
import { ensureInquirySetup, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createHostedForm,
  createWhatsAppConnection,
  storeInboxEntry,
} from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import { createGraphLeadAds } from '../src/platform/leadads/graph.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { setChatLeads } from '../src/platform/messaging/chat-leads.ts';
import { createAccess } from '../src/platform/policy/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore, newSecretRef } from '../src/platform/secrets/index.ts';
import { newWebhookKey } from '../src/platform/webhooks/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { customerId } from './support/ad-connection.ts';
import { say } from './support/ad-sharing.ts';
import { capture, makeSession, withSession } from './support/api.ts';
import { newCode } from './support/chat-join-rig.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PORT } from './support/env.ts';
import { testKeys } from './support/identity.ts';
import {
  DATASETS,
  FAKE_BASE,
  type MetaFake,
  metaFake,
  WABA,
  watchOutput,
} from './support/meta-events-fake.ts';
import { FAKE_APP_ID, FAKE_TOKEN, FAKE_VERSION, MetaGraphFake } from './support/meta-graph-fake.ts';
import { registerClient } from './support/service-client.ts';
import { Receiver } from './support/webhook-rig.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const MIN = 60_000;
const HOUR = 60 * MIN;
const ORIGIN = 'https://shop.example.com';
const PAGE = '1815001';
const FORM = '2815001';
const APP_SECRET = randomBytes(24).toString('hex');
const PHONE_CC = '+97150093';
/** a failing statement at the start of the run, so the server log is known to reach back that far */
let startMarker = '';

/** letters only: never seven digits in a row (the privacy scans read those as a phone number) */
const letters = (n = 12): string =>
  [...randomBytes(n)].map((b) => String.fromCharCode(97 + (b % 26))).join('');
/** every planted value of the run: none of them may be in any channel the last describe reads */
const planted: string[] = [];
const plant = (prefix: string): string => {
  const v = `${prefix}${letters(14)}`;
  planted.push(v);
  return v;
};

const clock = new TestClock('2026-12-26T09:00:00Z');
const logLines: string[] = [];
const errorBodies: string[] = [];
const secrets = new InMemorySecretStore();
const receiver = new Receiver();
const graph = new MetaGraphFake();
let seed: ReturnType<MetaGraphFake['harness']>;
let fake: MetaFake;
let output: ReturnType<typeof watchOutput>;
let t: TestDb;
let pg: Client;
let app: ComposedApi;
let worker: Runtime;
let registry: WorkRegistry;
let base = '';

interface Who {
  membershipId: string;
  cookie: string;
  at: Date;
}
let A: Tenant & { routeId: string };
let boss: Who;
let siteKey = '';
let formKey = '';
let contacted = '';
let firstStage = '';
const ALL = buildPermissionCatalogue()
  .list()
  .map((d) => d.key);

/** a session made now, with a second factor verified now */
async function fresh(who: Who): Promise<void> {
  who.cookie = await makeSession(t.db, A.tenantId, who.membershipId, clock.now(), ALL);
  who.at = clock.now();
  await pg.query(
    `update iam.session set second_factor_verified_at = $3, second_factor_kind = 'totp'
      where tenant_id = $1 and membership_id = $2`,
    [A.tenantId, who.membershipId, clock.now()],
  );
}
async function call(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
  if (clock.now().getTime() - boss.at.getTime() > 5 * MIN) await fresh(boss);
  const res = await fetch(`${base}${path}`, {
    method,
    ...withSession(boss.cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
  const text = await res.text();
  if (res.status >= 400) errorBodies.push(text);
  return { status: res.status, text, json: (text ? JSON.parse(text) : null) as Json };
}
const ok = async (p: ReturnType<typeof call>, status = 200): Promise<Json> => {
  const a = await p;
  expect(a.status, a.text).toBe(status);
  return a.json;
};
let sourceSeq = 0;
async function publicCall(path: string, headers: Record<string, string>, body?: string) {
  const r = await capture(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-forwarded-for': `10.30.0.${++sourceSeq % 250}`, ...headers },
    ...(body === undefined ? {} : { body }),
  });
  if (r.status >= 400) errorBodies.push(r.body);
  return r;
}

/** every pool until nothing is due; time moves a minute between rounds (short waits and retries) */
async function settle(rounds = 4): Promise<void> {
  const catalogue = buildPermissionCatalogue();
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < 80; i++) {
      let ran = 0;
      for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
        ran += (
          await new WorkerPool(t.db, registry, clock, {
            pool,
            workerId: `meta-e2e-${pool}`,
            concurrency: 1,
            inflightCapPerTenant: 8,
            perTenantPerRound: 8,
            random: () => 0,
            holdsPermission: (tx, membershipId, permission, locationId) =>
              createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
                permission,
                locationId ?? undefined,
              ),
          }).runOnce()
        ).length;
      if (ran === 0) break;
    }
    clock.advance(MIN);
  }
}
/** the rules wait an hour; then three hours of the worker, its check waking the sender each hour (worker.ts) */
async function hoursPass(hours = 3): Promise<void> {
  for (let h = 0; h < hours; h++) {
    clock.advance(HOUR);
    await t.db.withTenant(A.tenantId, (tx) => ensureAdResultSenders(tx, registry, clock, uuidv7()));
    await settle(3);
  }
}

// ---- the three clicks -------------------------------------------------------------------------------------------------------
type Path = 'form' | 'whatsapp' | 'website';
const PATHS: Path[] = ['form', 'whatsapp', 'website'];
interface Person {
  leadId: string;
  contactId: string;
  /** what the event of this person holds, and nobody else's */
  marker: string;
}
let n = 0;
const lastLead = async (contactId?: string): Promise<{ id: string; contact_id: string }> =>
  (
    await pg.query(
      `select id, contact_id from inquiry.inquiry where tenant_id = $1 and ($2::uuid is null or contact_id = $2)
        order by created_at desc, id desc limit 1`,
      [A.tenantId, contactId ?? null],
    )
  ).rows[0];
const leadCount = async (): Promise<number> =>
  (await pg.query('select count(*)::int as n from inquiry.inquiry where tenant_id = $1', [A.tenantId]))
    .rows[0].n;

const click: Record<Path, () => Promise<Person>> = {
  // the person sends the lead form on Meta; the signed webhook tells us; the worker reads the lead and makes it
  async form() {
    const leadId = `98150${String(++n).padStart(3, '0')}`;
    const before = await leadCount();
    seed.seedLead({
      leadId,
      formId: FORM,
      createdAt: clock.now(),
      adId: '3815001',
      adsetId: '4815001',
      campaignId: '5815001',
      isOrganic: false,
      answers: [
        { key: 'full_name', values: ['Synthetic Form Person'] },
        { key: 'phone_number', values: [`${PHONE_CC}${1000 + n}`] },
      ],
      consents: [],
    });
    const raw = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: PAGE,
          time: 1,
          changes: [{ field: 'leadgen', value: { leadgen_id: leadId, page_id: PAGE, form_id: FORM } }],
        },
      ],
    });
    const hook = await publicCall(
      '/webhooks/meta',
      {
        'content-type': 'application/json',
        'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`,
      },
      raw,
    );
    expect(hook.status, hook.body).toBe(200);
    await settle();
    expect(await leadCount()).toBe(before + 1);
    const l = await lastLead();
    return { leadId: l.id, contactId: l.contact_id, marker: `"lead_id":${leadId}` };
  },
  // the person taps a click-to-WhatsApp ad and writes; staff make the lead of the chat and link it
  async whatsapp() {
    const ctwa = plant('ARActwa');
    const from = `${PHONE_CC.slice(1)}${1000 + ++n}`;
    const wamid = `wamid.synthetic-meta-${letters(8)}`;
    await t.db.withTenant(A.tenantId, async (tx) => {
      const entry = await storeInboxEntry(tx, {
        routeId: A.routeId,
        system: 'gallabox',
        vendorEventId: wamid,
        eventType: 'message',
        payload: {
          id: wamid,
          accountId: 'acct-synthetic',
          channelId: 'chan-synthetic',
          whatsapp: {
            from,
            time: new Date(clock.now().getTime() - MIN).toISOString(),
            type: 'text',
            text: { body: 'Hello, I saw your ad' },
            referral: { source_type: 'ad', source_id: '3815002', ctwa_clid: ctwa },
          },
          contact: { name: 'Synthetic Chat Person' },
        },
      });
      await enqueueInboxProcessing(tx, app.runtime.registry, clock, entry.id, uuidv7());
    });
    await settle();
    const conv = (
      await pg.query(
        `select c.id, c.contact_id, c.version from inbound.whatsapp_conversation w
           join conversation.conversation c on c.id = w.conversation_id
          where w.tenant_id = $1 and w.contact_wa_id = $2`,
        [A.tenantId, from],
      )
    ).rows[0] as { id: string; contact_id: string; version: number };
    const made = await ok(
      call('POST', '/v1/inquiries', { contact_id: conv.contact_id, location_id: A.locationIds[0] }),
      201,
    );
    await ok(
      call(
        'PATCH',
        `/v1/conversations/${conv.id}`,
        { inquiry_id: made.id },
        { 'if-match': `"${conv.version}"` },
      ),
    );
    await settle();
    return { leadId: made.id, contactId: conv.contact_id, marker: ctwa };
  },
  // the person clicks a Meta ad, reads the website and sends its form, with the visit the script keeps
  async website() {
    const fbclid = plant('IwAR');
    const before = await leadCount();
    const at = new Date(clock.now().getTime() - HOUR).toISOString();
    const page = `${ORIGIN}/offers`;
    const tracked = await publicCall(`/v1/public/websites/${siteKey}/tracking`, {
      origin: ORIGIN,
      referer: page,
    });
    expect(tracked.status, tracked.body).toBe(200);
    const r = await publicCall(
      `/v1/public/forms/${formKey}/submissions`,
      { origin: ORIGIN, 'content-type': 'application/json' },
      JSON.stringify({
        submission_id: `sub_${letters()}`,
        elapsed_ms: 8_200,
        website: '',
        fields: { full_name: 'Synthetic Website Person', phone: `${PHONE_CC}${1000 + ++n}` },
        consents: {},
        visit: visit(fbclid, plant('Cj'), plant('v_'), at, page),
      }),
    );
    expect(r.status, r.body).toBe(202);
    await settle();
    expect(await leadCount()).toBe(before + 1);
    const l = await lastLead();
    return { leadId: l.id, contactId: l.contact_id, marker: fbclid };
  },
};
const visit = (fbclid: string, gclid: string, visitor: string, at: string, page: string) => ({
  visitor_id: visitor,
  first: { at, page, referrer: 'https://search.example.com/', values: {} },
  latest: { at, page, values: {} },
  click_ids: { fbclid, gclid },
  clicked_at: at,
});

const moveTo = async (p: Person, stageId: string) => {
  await ok(call('POST', `/v1/inquiries/${p.leadId}/stage`, { stage_id: stageId }));
  await settle(1);
};
const events = () =>
  fake.calls.filter((c) => c.method === 'POST' && /\/events$/.test(c.url.split('?')[0] ?? ''));
const sentFor = (p: Person) =>
  events().filter((c) => decodeURIComponent((c.body ?? '').replace(/\+/g, ' ')).includes(p.marker));
const resultsOf = async (p: Person): Promise<string[]> =>
  (
    await pg.query(
      'select state, reason from adresult.ad_result where inquiry_id = $1 order by channel, state',
      [p.leadId],
    )
  ).rows.map((r) => (r.reason ? `${r.state}:${r.reason}` : (r.state as string)));

/** what Meta takes: connect, go live, the rules (an hour after the stage "contacted"), website leads on */
async function setUpResults(): Promise<void> {
  const actor = () => ({ actorType: 'system' as const, actorId: null, correlationId: uuidv7() });
  const deps = {
    tenantId: A.tenantId,
    run: <T>(fn: Parameters<typeof t.db.withTenant<T>>[1]) => t.db.withTenant(A.tenantId, fn),
    secrets,
    clock,
    actor: actor(),
    wake: undefined,
  };
  const token = () => `tok${letters(30)}`;
  await connectAdPlatform(
    deps as never,
    { platform: 'meta', purpose: 'results', accountId: DATASETS.results },
    token(),
  );
  await connectAdPlatform(
    deps as never,
    { platform: 'meta', purpose: 'whatsapp', accountId: DATASETS.whatsapp, waAccountId: WABA },
    token(),
  );
  await t.db.withTenant(A.tenantId, async (tx) => {
    const ctx = { tx, clock, actor: actor() };
    await setAdResultMode(ctx, 'meta', 'live');
    await setAdResultSwitches(ctx, 'meta', { sendWebsiteLeads: true });
    for (const channel of ['main', 'whatsapp'] as const)
      await createAdRule(ctx, {
        platform: 'meta',
        channel,
        event: 'stage_entered',
        stageId: contacted,
        target: 'QualifiedLead',
        waitMinutes: 60,
      } as never);
  });
  clock.advance(MIN);
}

beforeAll(async () => {
  output = watchOutput();
  t = await createTestDb({ appPoolSize: 12 });
  pg = await t.raw('postgres');
  startMarker = `start_${letters()}`;
  await expect(pg.query(`select '${startMarker}'::int`)).rejects.toThrow();
  await receiver.start();
  await graph.start();
  seed = graph.harness(
    createGraphLeadAds({
      version: FAKE_VERSION,
      appId: FAKE_APP_ID,
      token: async () => FAKE_TOKEN,
      clock,
      baseUrl: graph.baseUrl,
    }),
  );
  // Meta's two made-up places. Local requests are real; Meta's Graph host is the lead ads fake; anything else is a stray.
  const realFetch = globalThis.fetch;
  fake = metaFake(clock);
  vi.stubGlobal('fetch', (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
    if (url.startsWith('https://graph.facebook.com/'))
      return realFetch(url.replace('https://graph.facebook.com', graph.baseUrl), init);
    fake.strays.push(url);
    throw new Error('a request left the machine');
  }) as typeof fetch);

  const logger = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        logLines.push(line);
        return true;
      },
    } as never,
  });
  const keys = testKeys();
  const config = loadConfig({
    NODE_ENV: 'test',
    CRM_HTTP_PORT: '0',
    CRM_IDENTITY_HMAC_KEY: keys.hmacKey.toString('base64'),
    CRM_IDENTITY_ENCRYPTION_KEY: keys.encryptionKey.toString('base64'),
    CRM_ERASURE_FINGERPRINT_KEY: randomBytes(32).toString('base64'),
    CRM_META_APP_SECRET: APP_SECRET,
    CRM_META_VERIFY_TOKEN: randomBytes(24).toString('hex'),
    CRM_META_APP_ID: FAKE_APP_ID,
    CRM_META_GRAPH_VERSION: FAKE_VERSION,
    CRM_WEBHOOK_LOCAL_RECEIVERS: receiver.origin,
  } as NodeJS.ProcessEnv);
  expect(config.meta?.appId).toBe(FAKE_APP_ID);
  config.http = {
    ...config.http,
    port: 0,
    trustProxyHops: 1,
    rateLimit: { copies: 1, partnerPerMinute: 1e6, clientShare: 1, uiPerMinute: 1e6, preAuthPerMinute: 1e6 },
  };
  app = composeApi({
    db: t.db,
    config,
    log: logger.with({ tenantId: 'platform', correlationId: 'm16-15' }),
    logger,
    clock,
    secrets,
  });
  worker = composeWorkerRuntime({ config, db: t.db, clock, logger, secrets });
  // the composed worker, with the three ad-result kinds registered again with the Meta sender of production
  registry = new WorkRegistry();
  for (const k of worker.registry.all()) if (!k.name.startsWith('ad_results.')) registry.register(k);
  registerAdResults(
    { registry, bus: new EventBus(registry, clock) },
    {
      clock,
      catalogue: buildPermissionCatalogue(),
      keys: config.identity,
      secrets,
      senders: {
        meta: metaAdSenders({
          db: t.db,
          secrets,
          clock,
          testSeams: { fetch: (...a) => fake.fetch(...a), baseUrl: FAKE_BASE },
        }),
      },
    },
  );
  base = `http://127.0.0.1:${await app.server.listen()}`;

  const made = await makeTenant(t.db, 'Meta paths', 'AE');
  // "make leads from new WhatsApp chats" (on by default since M15-S7-4) off: this file is about something else
  await t.db.withTenant(made.tenantId, (tx) => setChatLeads(tx, clock, false, null));
  const routeId = await t.db.withConnector(made.tenantId, (tx) =>
    connectRoute(tx, 'gallabox', `digest-meta-${uuidv7()}`),
  );
  await t.db.withConnector(made.tenantId, (tx) =>
    createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${customerId()}`,
      displayPhone: '+971500000000',
      wabaId: WABA,
    }),
  );
  A = { ...made, routeId };
  await t.db.withTenant(A.tenantId, (tx) =>
    ensureInquirySetup({
      tx,
      clock,
      registry: app.runtime.registry,
      bus: app.runtime.bus,
      actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
      origin: 'user',
    } as unknown as InquiryCtx),
  );
  const identityId = uuidv7();
  await t.db.withPlatform((tx) =>
    tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute(),
  );
  const membershipId = await t.db.withTenant(
    A.tenantId,
    async (tx) =>
      (
        await tx.db
          .insertInto('iam.membership')
          .values({ identity_id: identityId })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  boss = { membershipId, cookie: '', at: clock.now() };
  await fresh(boss);

  // a webhook of a partner on every Contact change, saved by the route, before the first person exists
  const client = await registerClient(
    t.db,
    { ...made, adminMembershipId: made.adminMembershipId },
    { permissions: ['changes.view', 'contacts.view'] },
  );
  // saved as the route saves one (the route itself asks for a second-factor credential: the webhook suites prove it)
  const endpointId = uuidv7();
  const key = newWebhookKey('v2a');
  const ref = newSecretRef('webhook_key');
  await secrets.putAt(A.tenantId, ref, key.signingKey);
  await t.db.withTenant(A.tenantId, async (tx) => {
    await sql`insert into platform.webhook_endpoint
        (id, service_client_id, name, url, host, signature_scheme, state_changed_at, created_at, updated_at)
        values (${endpointId}, ${client.id}, 'n', ${receiver.url}, '127.0.0.1', 'v2a', ${clock.now()}, ${clock.now()},
                ${clock.now()})`.execute(tx.db);
    await sql`insert into platform.webhook_subscription (endpoint_id, resource_type, change_type)
        select ${endpointId}, 'contact', c from unnest(array['created', 'updated', 'erased']) c`.execute(
      tx.db,
    );
    await sql`insert into platform.webhook_key (id, endpoint_id, signature_scheme, secret_ref, public_key, created_at)
        values (${uuidv7()}, ${endpointId}, 'v2a', ${ref}, ${key.publicKey}, ${clock.now()})`.execute(tx.db);
  });
  const site = await ok(
    call('POST', '/v1/tracking/websites', { name: 'Synthetic site', allowed_origins: [ORIGIN] }),
    201,
  );
  siteKey = (await ok(call('GET', `/v1/tracking/websites/${site.id}`))).public_key;
  formKey = randomBytes(24).toString('base64url');
  await t.db.withTenant(A.tenantId, (tx) =>
    createHostedForm(tx, {
      formKey,
      allowedOrigins: [ORIGIN],
      rateLimitPerMinute: 10_000,
      rateLimitPerSourcePerMinute: 10_000,
    }),
  );
  // the Meta Page, connected by the route and finished by the worker
  seed.seedForm({
    pageId: PAGE,
    formId: FORM,
    questions: [
      { key: 'full_name', label: 'Full name', type: 'FULL_NAME' },
      { key: 'phone_number', label: 'Phone number', type: 'PHONE' },
    ],
  });
  const queued = await ok(
    call('POST', '/v1/integrations/lead-ads/pages', {
      page_id: PAGE,
      page_name: 'Synthetic Page',
      access_token: FAKE_TOKEN,
      default_location_id: A.locationIds[0],
    }),
    202,
  );
  await settle(1);
  expect((await ok(call('GET', `/v1/integrations/lead-ads/pages/requests/${queued.id}`))).status).toBe(
    'done',
  );
  const stages = (await ok(call('GET', '/v1/inquiry-stages'))).data as Json[];
  contacted = stages.find((s) => s.key === 'contacted')?.id;
  firstStage = stages.find((s) => s.key === 'new')?.id;
  await setUpResults();
}, 180_000);

afterAll(async () => {
  output?.stop();
  vi.unstubAllGlobals();
  await app?.server.shutdown();
  await graph.stop();
  receiver.stop();
  await t?.dispose();
});

/** three people of one path, each with a waiting result: the one to be sent, one who says no, one who is erased */
async function three(path: Path) {
  const people = { sent: await click[path](), no: await click[path](), erased: await click[path]() };
  for (const p of Object.values(people)) await moveTo(p, contacted);
  await say({ t, clock, registry }, A, people.no.contactId, 'no');
  await ok(call('POST', `/v1/contacts/${people.erased.contactId}/erasure`, {}), 202);
  await settle(2);
  return people;
}
const sentOnce: Person[] = [];

describe.each(PATHS)('%s: click, lead, stage change, result sent once', (path) => {
  it('one event for the person who may be sent; none for a no or an erasure; a stage moved back sends nothing more', async () => {
    const p = await three(path);
    for (const x of Object.values(p))
      expect(sentFor(x), 'nothing leaves before the rule’s hour').toHaveLength(0);
    const before = events().length;
    await hoursPass();

    expect(events().length - before, 'one request for three leads').toBe(1);
    expect(sentFor(p.sent)).toHaveLength(1);
    const body = new URLSearchParams(sentFor(p.sent)[0]?.body ?? '');
    const [event] = JSON.parse(body.get('data') ?? '[]');
    expect(event.event_name).toBe('QualifiedLead');
    expect(sentFor(p.sent)[0]?.url).toContain(path === 'whatsapp' ? DATASETS.whatsapp : DATASETS.results);
    expect(fake.counted('QualifiedLead', event.event_id)).toBe(1);
    expect(await resultsOf(p.sent)).toContain('accepted');
    expect(await resultsOf(p.no)).toContain('not_sent:opted_out');
    expect(await resultsOf(p.erased)).toContain('not_sent:erased');

    // Meta has no correction: back to the first stage and forward again is nothing new
    await moveTo(p.sent, firstStage);
    await moveTo(p.sent, contacted);
    await hoursPass();
    expect(events().length - before).toBe(1);
    sentOnce.push(p.sent);
  });
});

describe('a moved and a restored business send nothing old', () => {
  /** a waiting result on each path, not yet due */
  async function waiting(): Promise<Person[]> {
    const out: Person[] = [];
    for (const path of PATHS) out.push(await click[path]());
    for (const p of out) await moveTo(p, contacted);
    for (const p of out) expect(await resultsOf(p)).toContain('waiting');
    return out;
  }

  it('moved out: nothing leaves; moved back (the control): the same waiting results do', async () => {
    const people = await waiting();
    const to = await makeTenant(t.db, 'Meta paths moved', 'AE');
    const before = events().length;
    await pg.query('update platform.tenant set moved_out_at = $2, moved_to = $3 where id = $1', [
      A.tenantId,
      clock.now(),
      to.tenantId,
    ]);
    await hoursPass();
    expect(events().length).toBe(before);
    await pg.query('update platform.tenant set moved_out_at = null, moved_to = null where id = $1', [
      A.tenantId,
    ]);
    await hoursPass();
    expect(events().length - before, 'so the restore below can fail').toBe(people.length);
    for (const p of people) expect(sentFor(p)).toHaveLength(1);
  });

  it('restored in place: the rows load as the restore loads them and sending is off; nothing leaves', async () => {
    const people = await waiting();
    const snapshot = (
      await pg.query('select row_to_json(x) as j from adresult.ad_result x where tenant_id = $1', [
        A.tenantId,
      ])
    ).rows.map((q) => q.j as Record<string, unknown>);
    const before = events().length;
    clock.advance(MIN);
    const now = clock.now();
    await pg.query('delete from adresult.ad_result where tenant_id = $1', [A.tenantId]);
    for (const row of snapshot)
      await pg.query(
        'insert into adresult.ad_result select * from json_populate_record(null::adresult.ad_result, $1::json)',
        [JSON.stringify(asRestored(row, now))],
      );
    await pg.query('update platform.tenant set last_restore_at = $2 where id = $1', [A.tenantId, now]);
    await t.db.withTenant(A.tenantId, async (tx) => {
      await switchOffAfterRestore(tx, now);
      await endOpenAfterRestore(tx, now);
    });
    await hoursPass();
    expect(events().length).toBe(before);
    for (const p of people) expect(await resultsOf(p)).not.toContain('waiting');
  });
});

describe('the planted click ids and visitor id are in no log, audit, work item, feed, webhook or error', () => {
  const found = (text: string) => planted.filter((v) => text.toLowerCase().includes(v.toLowerCase()));

  it('Meta refuses an event and repeats the ids in its words; wrong requests carry them: no error body holds one', async () => {
    // the business sends again (the restore above switched it off)
    await t.db.withTenant(A.tenantId, (tx) =>
      setAdResultMode(
        { tx, clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
        'meta',
        'live',
      ),
    );
    clock.advance(MIN);
    const p = await click.website();
    await moveTo(p, contacted);
    fake.will({
      kind: 'reply',
      status: 400,
      body: { error: { code: 100, message: planted.join(' '), error_user_msg: planted.join(' ') } },
    });
    await hoursPass();
    expect((await resultsOf(p)).some((s) => s.startsWith('refused'))).toBe(true);

    const [fbclid, gclid, visitor] = [p.marker, plant('Cj'), plant('v_')];
    const at = clock.now().toISOString();
    const bad = visit(fbclid, gclid, visitor, at, `${ORIGIN}/offers`);
    const before = errorBodies.length;
    await publicCall(
      `/v1/public/forms/${formKey}/submissions`,
      { origin: ORIGIN, 'content-type': 'application/json' },
      JSON.stringify({ submission_id: gclid, elapsed_ms: 'no', fields: { full_name: fbclid }, visit: bad }),
    );
    await publicCall(
      `/v1/public/websites/${siteKey}/whatsapp-taps`,
      { origin: ORIGIN, 'content-type': 'text/plain;charset=UTF-8' },
      JSON.stringify({ code: newCode(), visit: { ...bad, visitor_id: 7 }, extra: gclid }),
    );
    await publicCall(
      '/webhooks/meta',
      { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` },
      JSON.stringify({ object: 'page', entry: [], note: planted.join(' ') }),
    );
    await call('POST', `/v1/contacts/${p.contactId}/ad-sharing`, { choice: gclid, note: visitor });
    await call('POST', '/v1/inquiries', { contact_id: gclid, location_id: fbclid, click_id: visitor });
    await call('POST', `/v1/inquiries/${p.leadId}/stage`, { stage_id: fbclid });
    await call('GET', `/v1/ad-results?platform=meta&cursor=${gclid}`);
    expect(errorBodies.length - before, 'the wrong requests are refused').toBeGreaterThanOrEqual(5);
    expect(found(errorBodies.join('\n'))).toEqual([]);
    // the log staff read says what happened and holds no id either
    expect(found((await call('GET', '/v1/ad-results?platform=meta')).text)).toEqual([]);
  });

  it('logger and console lines', () => {
    expect(logLines.length).toBeGreaterThan(0);
    expect(found(logLines.join('\n'))).toEqual([]);
    expect(found(output.text())).toEqual([]);
  });

  it('audit, work items and their errors, change feed, webhook records: the ids are only where the lead and the chat keep them', async () => {
    const tables = (
      await pg.query<{ name: string }>(
        `select format('%I.%I', n.nspname, c.relname) as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema','pg_toast') order by 1`,
      )
    ).rows.map((r) => r.name);
    const holding: string[] = [];
    for (const name of tables) {
      const r = await pg.query(
        `select 1 from ${name} x where exists (select 1 from unnest($1::text[]) v where strpos(lower(x::text), v) > 0) limit 1`,
        [planted.map((v) => v.toLowerCase())],
      );
      if (r.rowCount) holding.push(name);
    }
    // the control: the values are in the database, where they belong
    expect(holding).toContain('inquiry.first_touch_identifier');
    const KEEPS = [
      'inquiry.first_touch_identifier',
      'inquiry.touch',
      'inquiry.touch_value',
      'inbound.inbox',
      'inbound.whatsapp_tap',
      'inbound.whatsapp_conversation',
      'conversation.conversation_identifier',
    ];
    expect(holding.filter((h) => !KEEPS.includes(h))).toEqual([]);
    // each channel has rows, so its absence above says something
    for (const like of ['audit', 'work_item', 'change_entry', 'webhook_delivery']) {
      const name = tables.find((x) => x.split('.')[1]?.startsWith(like)) as string;
      expect(name, like).toBeTruthy();
      const c = await pg.query(`select count(*)::int as n from ${name}`);
      expect(c.rows[0].n, name).toBeGreaterThan(0);
    }
  });

  it('what the webhook receiver was sent', () => {
    expect(receiver.hits.length).toBeGreaterThan(0);
    expect(found(JSON.stringify(receiver.hits))).toEqual([]);
  });

  it('the database server log (as proof A11 reads it: the log of the container on the database port)', async (ctx) => {
    let id = '';
    try {
      id =
        execFileSync('docker', ['ps', '-q', '--filter', `publish=${DB_PORT}`])
          .toString()
          .trim()
          .split('\n')[0] ?? '';
    } catch {
      // no Docker here
    }
    if (!id) return ctx.skip();
    // the control: a failing statement is in the log with its text, so an id in a failing statement would be seen
    const control = `control_${letters()}`;
    await expect(pg.query(`select '${control}'::int`)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 500));
    // the end of the log, never a time window: Docker stops reading a long log at a damaged line and then answers only what is
    // before it. So ask for less until what comes back reaches from this run's first marker to its last.
    let log = '';
    for (const lines of [50_000, 5_000, 1_000]) {
      log = execFileSync('sh', ['-c', `docker logs --tail ${lines} ${id} 2>&1`], {
        maxBuffer: 256 * 1024 * 1024,
      }).toString();
      if (log.includes(startMarker) && log.includes(control)) break;
    }
    expect(log, 'the log reaches back to the start of this run').toContain(startMarker);
    expect(log).toContain(control);
    expect(found(log)).toEqual([]);
  });

  it('nothing went anywhere but the two made-up places', () => {
    fake.assertClean();
  });
});
