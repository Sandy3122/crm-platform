// M5-03: the Meta subscription handshake, the real lead lister over LeadAdsChannel, and the hourly sweep on real
// PostgreSQL with that lister (A10 (d) and (e) on product code: a lost webhook comes back once, a duplicate creates
// nothing, a form created between runs is swept). Synthetic data only.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { META_WEBHOOK_PATH, verifyTokenMatches } from '../src/platform/http/routes/webhooks.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute } from '../src/platform/inbound/index.ts';
import { INBOUND_SWEEP_KIND, scheduleSweep } from '../src/platform/inbound/sweep.ts';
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
const channels = new Map<string, LeadAdsChannel>(); // routeId -> channel (M5-04 reads it from the connection)

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Clinic Sweep A', 'AE');
  B = await makeTenant(t.db, 'Clinic Sweep B', 'IN');
  // the platform kinds (inbox processing, idempotency clean-up, ...) as the API has them, plus the sweep
  registry = buildRuntime(clock).registry;
  registerLeadSweep(registry, {
    clock,
    resolve: async ({ routeId }) => {
      const c = channels.get(routeId);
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
const connect = async (tenant: typeof A, page: string) => {
  const routeId = await t.db.withConnector(tenant.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', page));
  channels.set(routeId, sim.channel);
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
    const other = await startApi(t.db, clock, { webhooks: { appSecret: APP_SECRET }, registry });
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

describe('the lead lister over LeadAdsChannel', () => {
  it('hands the sweep a pointer only (no answers, no consents), for every form of the Page', async () => {
    const s = createSimulatedLeadAds({ clock });
    s.controls.addForm({ pageId: '1210001', formId: '2210001' });
    s.controls.addForm({ pageId: '1210001', formId: '2210002', status: 'archived' });
    s.controls.addLead({ ...lead('9210001', '2210001', 0), createdAt: minutesAgo(30) });
    s.controls.addLead({ ...lead('9210002', '2210002', 0), createdAt: minutesAgo(20), adId: null });
    s.controls.addLead({ ...lead('9210003', '2210001', 0), createdAt: minutesAgo(60 * 49) }); // outside 48 h
    const lister = createLeadLister(async () => s.channel);
    const out = await lister.listLeads({
      routeId: 'r1',
      pageExternalId: '1210001',
      since: minutesAgo(60 * 48),
    });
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

  it('an incomplete list is an error, never a short answer', async () => {
    const s = createSimulatedLeadAds({ clock, maxLeadsPerList: 1 });
    s.controls.addForm({ pageId: '1220001', formId: '2220101' });
    s.controls.addLead({ ...lead('9220001', '2220101', 0), createdAt: minutesAgo(5) });
    s.controls.addLead({ ...lead('9220002', '2220101', 0), createdAt: minutesAgo(4) });
    const lister = createLeadLister(async () => s.channel);
    await expect(
      lister.listLeads({ routeId: 'r', pageExternalId: '1220001', since: minutesAgo(60) }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('without a connection (until M5-04) every Page answers "not connected", and a missing route id is refused', async () => {
    await expect(
      createLeadLister(notConnectedResolver).listLeads({
        routeId: 'r',
        pageExternalId: '1',
        since: clock.now(),
      }),
    ).rejects.toMatchObject({ code: 'auth_failed' });
    await expect(
      createLeadLister(async () => sim.channel).listLeads({ pageExternalId: '1', since: clock.now() }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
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
    // tenant B sees none of it
    expect(await inbox(B)).toEqual([]);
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

  it('the sweep kind is registered once, by the lead ads module', () => {
    expect(registry.get(INBOUND_SWEEP_KIND).pool).toBe('b');
  });
});
