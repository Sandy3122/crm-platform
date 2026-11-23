// Leads that need attention (M5 close note gap 2, owner item 4), on real PostgreSQL with the composed runtime and the
// Meta simulator.
//
// Criteria:
//   * a lead processing gave up on (no usable phone or e-mail) is listed `needs_action` with its error code, and is
//     said out loud once (on its tenant, with the work item id and a code, never an answer);
//   * a lead whose retries ran out (the intake kept throwing: the queue itself makes it dead) is listed and said too;
//   * a lead whose Page has no access is listed `waiting` with the time it is tried again (it never reaches the dead
//     letters, so a dead-only list would miss it), and is not said as dead;
//   * a website submission not processed yet is listed with its own submission id, never the form id prefix;
//   * a processed lead and an entry younger than the grace period are not listed;
//   * over HTTP: `integrations.view` is needed (403 without); tenant B sees none of tenant A's; the body holds no
//     answer, name, phone or e-mail.
// The entries' `received_at` is the database's own time, so the test clock runs one hour ahead of it: every stored
// entry is past the 15-minute grace period for the list. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { registerFormSettingsRoutes } from '../src/modules/integration/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { listLeadsNeedingAttention } from '../src/platform/inbound/lead-attention.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import {
  createSimulatedLeadAds,
  type Lead,
  type LeadAdsChannel,
  LeadAdsError,
} from '../src/platform/leadads/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, capture, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const PATH = '/v1/integrations/lead-attention';
const clock = new TestClock(new Date(Date.now() + 60 * 60_000).toISOString());
let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let runtime: Runtime;
let pool: WorkerPool;
let A: Tenant;
let B: Tenant;
let viewerA: string;
let nobodyA: string;
let viewerB: string;
const sim = createSimulatedLeadAds({ clock });
const channels = new Map<string, LeadAdsChannel>();
const said: { tenantId: string; workItemId: string; reason: string }[] = [];
/** a lead whose intake keeps throwing: its retries run out and the queue itself makes it dead */
const BROKEN_LEAD = '9420009';

let seq = 0;
async function caller(tenantId: string, perms: string[]) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `attention-${++seq}@example.invalid` });
  return makeSession(t.db, tenantId, m.membershipId, clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  A = await makeTenant(t.db, 'Attention Clinic A', 'AE');
  B = await makeTenant(t.db, 'Attention Clinic B', 'IN');
  runtime = composeRuntime(t.db, clock);
  const intake = createLeadIntake({ clock });
  runtime.inbound.leads = {
    resolve: async (r) => {
      const c = channels.get(`${r.tenantId}:${r.routeId}`);
      if (!c) throw new LeadAdsError('auth_failed');
      return c;
    },
    intake: {
      createLead: async (req) => {
        if (req.leadRef === BROKEN_LEAD) throw new Error('synthetic intake failure');
        return intake.createLead(req);
      },
    },
  };
  runtime.inbound.deadLetter = { deadLettered: (info) => said.push(info) };
  pool = new WorkerPool(t.db, runtime.registry, clock, {
    pool: 'b',
    workerId: 'm5-att',
    concurrency: 1,
    random: () => 0, // retries come back at once, so a run of failures ends within one drain
  });
  api = await startApi(t.db, clock, {
    registry: runtime.registry,
    permissions: buildPermissionCatalogue(),
    rateLimit: { uiPerMinute: 100_000, preAuthPerMinute: 100_000 },
    configure: (s) => registerFormSettingsRoutes(s.app, s.pipeline, { clock }),
  });
  viewerA = await caller(A.tenantId, ['integrations.view']);
  nobodyA = await caller(A.tenantId, ['locations.view']);
  viewerB = await caller(B.tenantId, ['integrations.view']);
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const drain = async () => {
  for (let i = 0; i < 50; i += 1) if ((await pool.runOnce()).length === 0) return;
};
const connect = async (tenant: Tenant, page: string, channel?: LeadAdsChannel) => {
  const routeId = await t.db.withConnector(tenant.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', page));
  if (channel) channels.set(`${tenant.tenantId}:${routeId}`, channel);
  return routeId;
};
const arrive = (tenant: Tenant, routeId: string, leadId: string) =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    const e = await storeInboxEntry(tx, {
      routeId,
      system: 'meta_leadgen',
      vendorEventId: leadId,
      eventType: 'leadgen',
      payload: { leadgen_id: leadId },
    });
    await enqueueInboxProcessing(tx, runtime.registry, clock, e.id, uuidv7());
    return e.id;
  });
const lead = (id: string, formId: string, answers: Lead['answers']): Lead => ({
  leadId: id,
  formId,
  createdAt: new Date(clock.now().getTime() - 5 * 60_000),
  adId: '3420001',
  adsetId: '4420001',
  campaignId: '5420001',
  isOrganic: false,
  answers,
  consents: [],
});
const list = (tenant: Tenant, now: Date = clock.now()) =>
  t.db.withTenant(tenant.tenantId, (tx) => listLeadsNeedingAttention(tx, now));
const get = (cookie: string) => capture(`${api.base}${PATH}`, { method: 'GET', ...withSession(cookie, {}) });

let deadId: string;
let waitingId: string;
let doneId: string;
let hostedId: string;
let brokenId: string;
let deadB: string;

describe('leads that need attention', () => {
  beforeAll(async () => {
    // a lead with a name only: no phone or e-mail identifies the person, so processing gives up (dead letters)
    sim.controls.addForm({ pageId: '1420001', formId: '2420001' });
    const route = await connect(A, '1420001', sim.channel);
    sim.controls.addLead(lead('9420001', '2420001', [{ key: 'full_name', values: ['Synthetic Name Only'] }]));
    deadId = await arrive(A, route, '9420001');
    // a lead that becomes records: never listed
    sim.controls.addLead(
      lead('9420002', '2420001', [
        { key: 'full_name', values: ['Synthetic Attention Person'] },
        { key: 'phone_number', values: ['+971500000611'] },
      ]),
    );
    doneId = await arrive(A, route, '9420002');
    // a Page with no access: the lead waits (asked again hourly), never dead
    const silent = await connect(A, '1420002');
    waitingId = await arrive(A, silent, '9420003');
    // a lead whose intake keeps throwing: the queue retries it, then makes it dead itself (isolation review M1)
    sim.controls.addLead(lead(BROKEN_LEAD, '2420001', [{ key: 'phone_number', values: ['+971500000619'] }]));
    brokenId = await arrive(A, route, BROKEN_LEAD);
    // tenant B's own dead lead: listed for B only
    sim.controls.addForm({ pageId: '1420011', formId: '2420011' });
    const routeB = await connect(B, '1420011', sim.channel);
    sim.controls.addLead(lead('9420011', '2420011', [{ key: 'full_name', values: ['Synthetic B Name'] }]));
    deadB = await arrive(B, routeB, '9420011');
    await drain();
    // a website submission stored, not processed yet (its processing item is ready)
    hostedId = await t.db.withTenant(A.tenantId, async (tx) => {
      const form = await tx.db
        .insertInto('inbound.hosted_form')
        .values({ form_key: 'attention-a-1', allowed_origins: ['https://clinic-a.example.com'] } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      const e = await storeInboxEntry(tx, {
        hostedFormId: form.id,
        system: 'hosted_form',
        vendorEventId: `${form.id}:sub-attention-01`,
        eventType: 'form.submitted',
        payload: { submission_id: 'sub-attention-01' },
        source: 'hosted_form',
      });
      await enqueueInboxProcessing(tx, runtime.registry, clock, e.id, uuidv7());
      return e.id;
    });
  });

  it('lists the lead processing gave up on as needs_action with its code, first', async () => {
    const page = await list(A);
    expect(page.items[0]).toMatchObject({
      inboxId: deadId,
      system: 'meta_leadgen',
      externalId: '9420001',
      arrivedBy: 'webhook',
      status: 'needs_action',
      reason: 'lead_not_identified',
      nextTryAt: null,
    });
  });

  it('says every dead-lettered entry once, on its tenant, with the work item id and a code only', () => {
    expect(said.map((x) => [x.tenantId, x.reason]).sort()).toEqual(
      [
        [A.tenantId, 'handler_error'],
        [A.tenantId, 'lead_not_identified'],
        [B.tenantId, 'lead_not_identified'],
      ].sort(),
    );
    for (const x of said) expect(Object.keys(x).sort()).toEqual(['reason', 'tenantId', 'workItemId']);
  });

  it('lists a lead whose retries ran out (the queue made it dead) as needs_action, with the queue code', async () => {
    expect((await list(A)).items.find((i) => i.inboxId === brokenId)).toMatchObject({
      status: 'needs_action',
      reason: 'handler_error',
      externalId: BROKEN_LEAD,
    });
  });

  it('lists a lead whose Page has no access as waiting, with the time it is tried again', async () => {
    const w = (await list(A)).items.find((i) => i.inboxId === waitingId);
    expect(w).toMatchObject({ status: 'waiting', externalId: '9420003' });
    expect(w?.nextTryAt?.getTime()).toBeGreaterThan(clock.now().getTime());
  });

  it("lists a website submission with its own submission id (never the form's id)", async () => {
    const h = (await list(A)).items.find((i) => i.inboxId === hostedId);
    expect(h).toMatchObject({
      system: 'hosted_form',
      externalId: 'sub-attention-01',
      arrivedBy: 'hosted_form',
      status: 'waiting',
      routeId: null,
    });
  });

  it('leaves out a processed lead, and every entry younger than the grace period', async () => {
    const page = await list(A);
    expect(page.items.map((i) => i.inboxId)).not.toContain(doneId);
    expect(page.total).toBe(4);
    // at the database's own time the entries are seconds old: none is listed yet
    expect(await list(A, new Date())).toEqual({ items: [], total: 0 });
  });

  it('over HTTP: needs integrations.view, shows tenant B none of A, and holds ids and codes only', async () => {
    const forbidden = await get(nobodyA);
    expect(forbidden.status).toBe(403);
    const r = await get(viewerA);
    expect(r.status, r.body).toBe(200);
    expect(new Map(r.headers).get('cache-control')).toBe('no-store');
    const body: Json = JSON.parse(r.body);
    expect(body.total).toBe(4);
    expect(body.data.map((d: Json) => d.inbox_id)).not.toContain(deadB);
    expect(body.data[0]).toEqual({
      inbox_id: deadId,
      system: 'meta_leadgen',
      route_id: expect.any(String),
      hosted_form_id: null,
      external_id: '9420001',
      arrived_by: 'webhook',
      received_at: expect.any(String),
      status: 'needs_action',
      reason: 'lead_not_identified',
      next_try_at: null,
    });
    for (const text of ['Synthetic', '+97150', 'example.invalid', 'full_name'])
      expect(r.body).not.toContain(text);
    // B sees its own dead lead only, with its own work item's state (never one of A's)
    const other: Json = JSON.parse((await get(viewerB)).body);
    expect(other.total).toBe(1);
    expect(other.data.map((d: Json) => [d.inbox_id, d.status, d.reason])).toEqual([
      [deadB, 'needs_action', 'lead_not_identified'],
    ]);
  });
});
