// M5-03: the Meta subscription handshake, the real lead lister over LeadAdsChannel, and the hourly sweep on real
// PostgreSQL with that lister (A10 (d) and (e) on product code: a lost webhook comes back once, a duplicate creates
// nothing, a form created between runs is swept). Synthetic data only.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { Database } from '../src/platform/db/index.ts';
import { META_WEBHOOK_PATH, verifyTokenMatches } from '../src/platform/http/routes/webhooks.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, disconnectRoute } from '../src/platform/inbound/index.ts';
import {
  INBOUND_SWEEP_KIND,
  SWEEP_VENDOR_BUDGET_MS,
  scheduleSweep,
  type VendorLeadLister,
} from '../src/platform/inbound/sweep.ts';
import {
  createLeadLister,
  createSimulatedLeadAds,
  type LeadAdsChannel,
  LeadAdsError,
  notConnectedResolver,
  registerLeadSweep,
} from '../src/platform/leadads/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool, type WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { lead } from './support/leadads-contract.ts';

const APP_SECRET = 'test-meta-app-secret-not-real-0001';
const VERIFY = 'test-meta-verify-token-not-real-0002';
const clock = new TestClock('2026-11-23T09:00:00Z');
const minutesAgo = (m: number) => new Date(clock.now().getTime() - m * 60_000);

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let api: ApiHarness;
let registry: WorkRegistry;
let pool: WorkerPool;
const sim = createSimulatedLeadAds({ clock });
// tenant + route -> channel, as M5-04 must key it (never the Page id alone); every resolution is recorded
const channels = new Map<string, LeadAdsChannel>();
const resolutions: { tenantId: string; routeId: string; pageExternalId: string }[] = [];
const skippedAlerts: { count: number; routeId: string }[] = [];

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Clinic Sweep A', 'AE');
  B = await makeTenant(t.db, 'Clinic Sweep B', 'IN');
  // the platform kinds (inbox processing, idempotency clean-up, ...) as the API has them, plus the sweep
  registry = buildRuntime(clock).registry;
  registerLeadSweep(registry, {
    clock,
    alert: { failing: () => undefined, skipped: (i) => skippedAlerts.push(i) },
    resolve: async (r) => {
      resolutions.push(r);
      const c = channels.get(`${r.tenantId}:${r.routeId}`);
      if (!c) throw new LeadAdsError('auth_failed');
      return c;
    },
  });
  pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'm5-03', concurrency: 1 });
  api = await startApi(t.db, clock, { webhooks: { appSecret: APP_SECRET, verifyToken: VERIFY }, registry });
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const drain = async () => {
  let n = 0;
  for (;;) {
    const got = (await pool.runOnce()).length;
    if (got === 0) return n;
    n += got;
  }
};
const connect = async (tenant: typeof A, page: string, channel: LeadAdsChannel = sim.channel) => {
  const routeId = await t.db.withConnector(tenant.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', page));
  channels.set(`${tenant.tenantId}:${routeId}`, channel);
  await t.db.withTenant(tenant.tenantId, (tx) => scheduleSweep(tx, registry, clock, routeId, uuidv7()));
  return routeId;
};
const inbox = (tenant: typeof A) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.inbox')
      .select(['vendor_event_id', 'source', 'payload'])
      .where('system', '=', 'meta_leadgen')
      .orderBy('vendor_event_id')
      .execute(),
  );
const signedPost = (body: unknown) => {
  const raw = JSON.stringify(body);
  const sig = createHmac('sha256', APP_SECRET).update(raw).digest('hex');
  return fetch(`${api.base}${META_WEBHOOK_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${sig}` },
    body: raw,
  });
};
const handshake = (q: Record<string, string>) =>
  fetch(`${api.base}${META_WEBHOOK_PATH}?${new URLSearchParams(q).toString()}`);

describe('the subscription handshake (GET /webhooks/meta)', () => {
  it('echoes the challenge as plain text when the mode and the verify token are right', async () => {
    const res = await handshake({
      'hub.mode': 'subscribe',
      'hub.verify_token': VERIFY,
      'hub.challenge': '1158201444',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await res.text()).toBe('1158201444');
  });

  it('refuses a wrong token, a wrong mode or a challenge that is not an integer, and echoes nothing', async () => {
    const refused: Record<string, string>[] = [
      { 'hub.mode': 'subscribe', 'hub.verify_token': `${VERIFY}x`, 'hub.challenge': '1' },
      { 'hub.mode': 'subscribe', 'hub.challenge': '1' },
      { 'hub.mode': 'unsubscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '1' },
      { 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '<script>1</script>' },
    ];
    for (const q of refused) {
      const res = await handshake(q);
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain('script');
    }
  });

  it('is not served without a verify token', async () => {
    // its own Database on the same test database (as test/http-health.test.ts does): stopping a server closes its
    // Database, and closing the shared one would end every later query of this file
    const other = await startApi(new Database(t.config), clock, {
      webhooks: { appSecret: APP_SECRET },
      registry,
    });
    try {
      const res = await fetch(`${other.base}${META_WEBHOOK_PATH}?hub.mode=subscribe&hub.challenge=1`);
      expect(res.status).toBe(404);
    } finally {
      await other.stop();
    }
  });

  it('compares the token in constant time over hashes (any length, any type)', () => {
    expect(verifyTokenMatches(VERIFY, VERIFY)).toBe(true);
    expect(verifyTokenMatches(VERIFY, VERIFY.slice(0, -1))).toBe(false);
    expect(verifyTokenMatches(VERIFY, ['x'])).toBe(false);
    expect(verifyTokenMatches(VERIFY, '')).toBe(false);
  });
});

describe('Meta app configuration', () => {
  const base = { NODE_ENV: 'test' };
  it('is absent unless both secrets are given; the version defaults to v27.0', () => {
    expect(loadConfig(base).meta).toBeUndefined();
    expect(
      loadConfig({
        ...base,
        CRM_META_APP_SECRET: APP_SECRET,
        CRM_META_VERIFY_TOKEN: VERIFY,
        CRM_META_APP_ID: '7770001',
      }).meta,
    ).toEqual({ appSecret: APP_SECRET, verifyToken: VERIFY, appId: '7770001', graphVersion: 'v27.0' });
  });
  it('refuses one without the other, short values, a bad app id or a bad version', () => {
    expect(() => loadConfig({ ...base, CRM_META_APP_SECRET: APP_SECRET })).toThrow(/together/);
    expect(() =>
      loadConfig({ ...base, CRM_META_APP_SECRET: 'short', CRM_META_VERIFY_TOKEN: VERIFY }),
    ).toThrow(/16/);
    const both = { ...base, CRM_META_APP_SECRET: APP_SECRET, CRM_META_VERIFY_TOKEN: VERIFY };
    expect(() => loadConfig({ ...both, CRM_META_APP_ID: 'abc' })).toThrow(/digits/);
    expect(() => loadConfig({ ...both, CRM_META_GRAPH_VERSION: '27' })).toThrow(/v27.0/);
  });
});

const listArgs = (over: Partial<Parameters<VendorLeadLister['listLeads']>[0]> = {}) => ({
  tenantId: 'tenant-x',
  routeId: 'route-x',
  pageExternalId: '1210001',
  since: minutesAgo(60 * 48),
  deadline: new Date(clock.now().getTime() + 60_000),
  ...over,
});

describe('the lead lister over LeadAdsChannel', () => {
  it('hands the sweep a pointer only (no answers, no consents), for every form of the Page', async () => {
    const s = createSimulatedLeadAds({ clock });
    s.controls.addForm({ pageId: '1210001', formId: '2210001' });
    s.controls.addForm({ pageId: '1210001', formId: '2210002', status: 'archived' });
    s.controls.addLead({ ...lead('9210001', '2210001', 0), createdAt: minutesAgo(30) });
    s.controls.addLead({ ...lead('9210002', '2210002', 0), createdAt: minutesAgo(20), adId: null });
    s.controls.addLead({ ...lead('9210003', '2210001', 0), createdAt: minutesAgo(60 * 49) }); // outside 48 h
    const out = await createLeadLister(async () => s.channel, clock).listLeads(listArgs());
    expect(out.map((l) => l.leadId).sort()).toEqual(['9210001', '9210002']);
    const text = JSON.stringify(out);
    expect(text).not.toContain('Synthetic Person');
    expect(text).not.toContain('+971500000001');
    expect(text).not.toContain('marketing_optin');
    expect(out.find((l) => l.leadId === '9210002')?.payload).toEqual({
      leadgen_id: '9210002',
      page_id: '1210001',
      form_id: '2210002',
      created_time: Math.floor(minutesAgo(20).getTime() / 1000),
    });
  });

  it('the resolver is given the tenant and the route, not only the Page', async () => {
    const seen: unknown[] = [];
    const s = createSimulatedLeadAds({ clock });
    s.controls.addPage('1210009');
    await createLeadLister(async (r) => {
      seen.push(r);
      return s.channel;
    }, clock).listLeads(listArgs({ pageExternalId: '1210009' }));
    expect(seen).toEqual([{ tenantId: 'tenant-x', routeId: 'route-x', pageExternalId: '1210009' }]);
  });

  it('an incomplete list is an error, never a short answer', async () => {
    const s = createSimulatedLeadAds({ clock, maxLeadsPerList: 1 });
    s.controls.addForm({ pageId: '1220001', formId: '2220101' });
    s.controls.addLead({ ...lead('9220001', '2220101', 0), createdAt: minutesAgo(5) });
    s.controls.addLead({ ...lead('9220002', '2220101', 0), createdAt: minutesAgo(4) });
    await expect(
      createLeadLister(async () => s.channel, clock).listLeads(listArgs({ pageExternalId: '1220001' })),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('past its deadline the lister stops before the next call', async () => {
    const s = createSimulatedLeadAds({ clock });
    s.controls.addForm({ pageId: '1210001', formId: '2210001' });
    await expect(
      createLeadLister(async () => s.channel, clock).listLeads(listArgs({ deadline: clock.now() })),
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect(s.controls.calls()).toBe(0);
  });

  it('without a connection (until M5-04) every Page answers "not connected"', async () => {
    await expect(createLeadLister(notConnectedResolver, clock).listLeads(listArgs())).rejects.toMatchObject({
      code: 'auth_failed',
    });
  });
});

describe('the hourly sweep with the real lister (A10 d, e)', () => {
  it('a lead whose webhook was lost comes back once; a lead from webhook and sweep is stored once', async () => {
    sim.controls.addForm({ pageId: '1230001', formId: '2230001' });
    await connect(A, '1230001');
    sim.controls.addLead({ ...lead('9230001', '2230001', 0), createdAt: minutesAgo(50) }); // webhook lost
    sim.controls.addLead({ ...lead('9230002', '2230001', 0), createdAt: minutesAgo(40) }); // webhook delivered
    const res = await signedPost({
      object: 'page',
      entry: [
        {
          id: '1230001',
          time: 1,
          changes: [
            { field: 'leadgen', value: { leadgen_id: '9230002', page_id: '1230001', form_id: '2230001' } },
          ],
        },
      ],
    });
    expect(res.status).toBe(200);
    await drain();
    expect((await inbox(A)).map((r) => [r.vendor_event_id, r.source])).toEqual([
      ['9230001', 'sweep'],
      ['9230002', 'webhook'],
    ]);
    // the next hour's run finds both again and stores nothing new
    clock.advance(60 * 60_000);
    await drain();
    expect((await inbox(A)).length).toBe(2);
    // the inbox holds the pointer, never the answers
    expect(JSON.stringify(await inbox(A))).not.toContain('Synthetic Person');
  });

  it('a form created between two runs is swept on the next run', async () => {
    sim.controls.addForm({ pageId: '1240001', formId: '2240001' });
    await connect(B, '1240001');
    await drain();
    sim.controls.addForm({ pageId: '1240001', formId: '2240002' });
    sim.controls.addLead({ ...lead('9240001', '2240002', 0), createdAt: minutesAgo(5) });
    clock.advance(60 * 60_000);
    await drain();
    expect((await inbox(B)).map((r) => r.vendor_event_id)).toEqual(['9240001']);
  });

  it("each tenant's sweep uses only its own route's channel, resolved with its own tenant", async () => {
    const simA = createSimulatedLeadAds({ clock });
    const simB = createSimulatedLeadAds({ clock });
    simA.controls.addForm({ pageId: '1250001', formId: '2250001' });
    simB.controls.addForm({ pageId: '1250002', formId: '2250002' });
    simA.controls.addLead({ ...lead('9250001', '2250001', 0), createdAt: minutesAgo(5) });
    simB.controls.addLead({ ...lead('9250002', '2250002', 0), createdAt: minutesAgo(5) });
    const routeA = await connect(A, '1250001', simA.channel);
    const routeB = await connect(B, '1250002', simB.channel);
    resolutions.length = 0;
    await drain();
    expect(resolutions).toEqual(
      expect.arrayContaining([
        { tenantId: A.tenantId, routeId: routeA, pageExternalId: '1250001' },
        { tenantId: B.tenantId, routeId: routeB, pageExternalId: '1250002' },
      ]),
    );
    for (const r of resolutions)
      expect(r.tenantId === A.tenantId ? r.routeId !== routeB : r.routeId !== routeA).toBe(true);
    expect((await inbox(A)).map((r) => r.vendor_event_id)).toContain('9250001');
    expect((await inbox(A)).map((r) => r.vendor_event_id)).not.toContain('9250002');
    expect((await inbox(B)).map((r) => r.vendor_event_id)).toContain('9250002');
    expect((await inbox(B)).map((r) => r.vendor_event_id)).not.toContain('9250001');
  });

  it('a Page disconnected while the vendor is read stores nothing and is not swept again', async () => {
    const s = createSimulatedLeadAds({ clock });
    s.controls.addForm({ pageId: '1260001', formId: '2260001' });
    s.controls.addLead({ ...lead('9260001', '2260001', 0), createdAt: minutesAgo(5) });
    let routeId = '';
    // a channel that disconnects the route in the middle of the run, as an admin's Remove would
    const disconnecting: LeadAdsChannel = {
      ...s.channel,
      listForms: async (p) => {
        await t.db.withConnector(A.tenantId, (tx) => disconnectRoute(tx, routeId, clock));
        return s.channel.listForms(p);
      },
    };
    routeId = await connect(A, '1260001', disconnecting);
    await drain();
    expect((await inbox(A)).map((r) => r.vendor_event_id)).not.toContain('9260001');
    const items = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('kind', '=', INBOUND_SWEEP_KIND)
        .where('ref_id', '=', routeId)
        .execute(),
    );
    expect(items).toEqual([{ state: 'dropped', last_error_code: 'route_not_sweepable' }]);
  });

  it('a throttled vendor is asked again at the time it named, not after the short backoff', async () => {
    const s = createSimulatedLeadAds({ clock });
    s.controls.addForm({ pageId: '1270001', formId: '2270001' });
    s.controls.failNext('rate_limited'); // the simulator names now + 60 s
    const routeId = await connect(B, '1270001', s.channel);
    await drain();
    const [item] = await t.db.withTenant(B.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .select(['state', 'not_before'])
        .where('kind', '=', INBOUND_SWEEP_KIND)
        .where('ref_id', '=', routeId)
        .execute(),
    );
    expect(item?.state).toBe('ready');
    expect(item?.not_before?.getTime()).toBe(clock.now().getTime() + 60_000);
  });

  it('items the vendor lists but that cannot be read are not silent: the sweep alerts with the count', async () => {
    const s = createSimulatedLeadAds({ clock });
    s.controls.addForm({ pageId: '1280001', formId: '2280001' });
    // every item unreadable (as if Meta changed a field format): an empty list that is NOT "no new leads"
    const unreadable: LeadAdsChannel = {
      ...s.channel,
      listLeads: async () => ({ leads: [], complete: true, skipped: 3 }),
    };
    const routeId = await connect(A, '1280001', unreadable);
    skippedAlerts.length = 0;
    await drain();
    expect(skippedAlerts).toEqual([{ count: 3, routeId }]);
  });

  it('the sweep kind is registered once, by the lead ads module, with a timeout above the vendor budget', () => {
    const kind = registry.get(INBOUND_SWEEP_KIND);
    expect(kind.pool).toBe('b');
    expect(kind.timeoutMs).toBeGreaterThan(SWEEP_VENDOR_BUDGET_MS + 15_000);
    expect(kind.leaseMs).toBeGreaterThan(kind.timeoutMs);
  });
});

describe('the handshake is rate limited per address', () => {
  it('after the pre-sign-in limit a caller gets 429 and nothing more is checked', async () => {
    // its own Database on the same test database (as test/http-health.test.ts does): stopping a server closes its
    // Database, and closing the shared one would end every later query of this file
    const limited = await startApi(new Database(t.config), clock, {
      webhooks: { appSecret: APP_SECRET, verifyToken: VERIFY },
      registry,
      rateLimit: { preAuthPerMinute: 2 },
    });
    try {
      const q = `hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`;
      const codes: number[] = [];
      for (let i = 0; i < 3; i += 1)
        codes.push((await fetch(`${limited.base}${META_WEBHOOK_PATH}?${q}`)).status);
      expect(codes).toEqual([403, 403, 429]);
    } finally {
      await limited.stop();
    }
  });
});
