// S17-26 slice 2: proof A10 (f) paused tenant and (k) opt-out, with tests that can fail.
// (f) A suspended or maintenance tenant still has its notifications STORED (HTTP 200, inbox row, work item),
//     but the work item is HELD until the pause ends. (k) An opt-out blocks marketing with no revocation row.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import {
  checkConsent,
  connectRoute,
  createWhatsAppConnection,
  optOut,
  recordConsent,
  upsertConversation,
} from '../../src/platform/inbound/index.ts';
import { INBOUND_PROCESS_KIND } from '../../src/platform/inbound/process.ts';
import { buildRuntime } from '../../src/platform/runtime/index.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { type ApiHarness, startApi } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const SECRET = 'test-app-secret-not-real';
const clock = new TestClock('2026-06-01T09:00:00Z');

let t: TestDb;
let api: ApiHarness;
let pool: WorkerPool;

beforeAll(async () => {
  t = await createTestDb();
  const runtime = buildRuntime(clock);
  api = await startApi(t.db, clock, { webhooks: { appSecret: SECRET }, registry: runtime.registry });
  pool = new WorkerPool(t.db, runtime.registry, clock, { pool: 'b', workerId: 'w1', concurrency: 2 });
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
const lead = (page: string, id: string) =>
  JSON.stringify({
    object: 'page',
    entry: [{ id: page, changes: [{ field: 'leadgen', value: { leadgen_id: id, page_id: page } }] }],
  });
const send = (body: string) =>
  fetch(`${api.base}/webhooks/meta`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
    body,
  });
const setTenant = async (id: string, state: string, mode: string) => {
  const raw = await t.raw('postgres');
  await raw.query(
    'update platform.tenant set state = $1, mode = $2, state_changed_at = now() where id = $3',
    [state, mode, id],
  );
  await raw.end();
};
const entry = (tenantId: string, vendorEventId: string) =>
  t.db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.inbox')
      .select(['id', 'processed'])
      .where('vendor_event_id', '=', vendorEventId)
      .executeTakeFirst(),
  );
const workItems = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) => {
    const r = await tx.db
      .selectFrom('platform.work_item' as never)
      .select(['state', 'kind'] as never)
      .where('kind' as never, '=', INBOUND_PROCESS_KIND as never)
      .execute();
    return r as unknown as { state: string; kind: string }[];
  });

// M11-07 (PADR-098 point 1): a SUSPENDED tenant's inbox item RUNS (opt-out, booking replies and the holding reply must
// work while suspended); only maintenance holds it. The suspended row below used to assert the item was held.
describe('A10 (f) a suspended tenant (PADR-098 point 1, M11-07): stored AND processed, no automation trigger', () => {
  const page = 'page-suspended';
  let tenantId: string;

  beforeAll(async () => {
    const tn = await makeTenant(t.db, 'Clinic suspended', 'AE');
    tenantId = tn.tenantId;
    await t.db.withConnector(tenantId, (tx) => connectRoute(tx, 'meta_leadgen', page));
    await setTenant(tenantId, 'suspended', 'normal');
  });
  afterAll(() => setTenant(tenantId, 'active', 'normal'));

  it('its webhook is accepted and stored, and the worker processes it while suspended (never held)', async () => {
    expect((await send(lead(page, 'lead-s1'))).status).toBe(200);
    expect((await entry(tenantId, 'lead-s1'))?.processed).toBe(false); // stored first
    expect((await workItems(tenantId)).filter((w) => w.state === 'ready')).toHaveLength(1);
    expect(await pool.runOnce()).toHaveLength(1); // claimed: a held item would give 0
    expect((await entry(tenantId, 'lead-s1'))?.processed).toBe(true);
    // no business event (the thing that starts an automation) came out of it
    const events = await t.db.withTenant(tenantId, (tx) =>
      tx.db.selectFrom('platform.business_event').select('type').execute(),
    );
    expect(events.filter((e) => e.type === 'message.received')).toHaveLength(0);
    expect(await pool.runOnce()).toHaveLength(0); // once only
  });

  it('a vendor retry adds no second item, and nothing is left to run when the suspension ends', async () => {
    await send(lead(page, 'lead-s1')); // retry
    expect((await workItems(tenantId)).filter((w) => w.state === 'ready')).toHaveLength(0);
    await setTenant(tenantId, 'active', 'normal');
    expect(await pool.runOnce()).toHaveLength(0);
    expect((await entry(tenantId, 'lead-s1'))?.processed).toBe(true);
  });
});

describe('A10 (f) a maintenance tenant', () => {
  const page = 'page-maintenance';
  let tenantId: string;

  beforeAll(async () => {
    const tn = await makeTenant(t.db, 'Clinic maintenance', 'AE');
    tenantId = tn.tenantId;
    await t.db.withConnector(tenantId, (tx) => connectRoute(tx, 'meta_leadgen', page));
    await setTenant(tenantId, 'active', 'maintenance');
  });
  afterAll(() => setTenant(tenantId, 'active', 'normal'));

  it('its webhook is accepted and stored, but not processed while paused', async () => {
    expect((await send(lead(page, 'lead-p1'))).status).toBe(200);
    const stored = await entry(tenantId, 'lead-p1');
    expect(stored?.processed).toBe(false);
    expect((await workItems(tenantId)).filter((w) => w.state === 'ready')).toHaveLength(1);
    expect(await pool.runOnce()).toHaveLength(0); // held: nothing claimed for this tenant
    expect((await entry(tenantId, 'lead-p1'))?.processed).toBe(false);
  });

  it('when the pause ends the held item runs once, and a vendor retry adds no second item', async () => {
    await send(lead(page, 'lead-p1')); // retry while still paused
    expect((await workItems(tenantId)).filter((w) => w.state === 'ready')).toHaveLength(1);
    await setTenant(tenantId, 'active', 'normal');
    expect(await pool.runOnce()).toHaveLength(1);
    expect((await entry(tenantId, 'lead-p1'))?.processed).toBe(true);
    expect(await pool.runOnce()).toHaveLength(0);
  });
});

describe('A10 (k) an opt-out stops marketing at once', () => {
  it('blocks marketing even though no revocation row was recorded; transactional stays allowed', async () => {
    const tn = await makeTenant(t.db, 'Clinic optout', 'AE');
    const contact = '+971550000001';
    const connId = await t.db.withConnector(tn.tenantId, async (tx) => {
      const routeId = await connectRoute(tx, 'whatsapp', 'wa-optout');
      return createWhatsAppConnection(tx, {
        routeId,
        phoneNumberId: 'pn_optout',
        displayPhone: '+971500000000',
        wabaId: 'waba_optout',
      });
    });
    const result = await t.db.withTenant(tn.tenantId, async (tx) => {
      await upsertConversation(tx, connId, contact, clock);
      for (const category of ['marketing', 'transactional'] as const)
        await recordConsent(tx, {
          connection_id: connId,
          contact_wa_id: contact,
          category,
          granted: true,
          evidence: 'form',
        });
      const before = await checkConsent(tx, connId, contact, 'marketing');
      await optOut(tx, connId, contact, clock); // no revocation row
      return {
        before,
        marketing: await checkConsent(tx, connId, contact, 'marketing'),
        transactional: await checkConsent(tx, connId, contact, 'transactional'),
      };
    });
    expect(result).toEqual({ before: true, marketing: false, transactional: true });
  });
});
