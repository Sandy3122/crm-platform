// S17-26 hardening (isolation-audit findings): cross-tenant isolation of the webhook and the two work kinds,
// one bad event does not fail a batch, an empty body is a 401, a weak secret is refused, the sweep never dies.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { connectRoute, storeInboxEntry } from '../../src/platform/inbound/index.ts';
import { INBOUND_PROCESS_KIND, inboundProcessKind } from '../../src/platform/inbound/process.ts';
import {
  INBOUND_SWEEP_KIND,
  inboundSweepKind,
  SWEEP_INTERVAL_MS,
  scheduleSweep,
  type VendorLeadLister,
} from '../../src/platform/inbound/sweep.ts';
import { buildRuntime } from '../../src/platform/runtime/index.ts';
import { enqueue, WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { type ApiHarness, startApi } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const SECRET = 'test-app-secret-not-real';
const clock = new TestClock('2026-06-01T09:00:00Z');
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, undefined, {
    webhooks: { appSecret: SECRET },
    registry: buildRuntime(new TestClock()).registry,
  });
  A = await makeTenant(t.db, 'Clinic A', 'AE');
  B = await makeTenant(t.db, 'Clinic B', 'IN');
  await t.db.withConnector(A.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', 'hpage-A'));
  await t.db.withConnector(B.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', 'hpage-B'));
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
const post = (body: string | undefined, headers: Record<string, string> = {}) =>
  fetch(`${api.base}/webhooks/meta`, { method: 'POST', headers, ...(body === undefined ? {} : { body }) });
const signed = (body: string) =>
  post(body, { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) });
const change = (page: string, leadId: string, extra: Record<string, unknown> = {}) => ({
  id: page,
  changes: [{ field: 'leadgen', value: { leadgen_id: leadId, page_id: page, ...extra } }],
});
const batch = (...entries: unknown[]) => JSON.stringify({ object: 'page', entry: entries });
const inbox = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.inbox')
      .select(['vendor_event_id', 'payload'])
      .orderBy('vendor_event_id')
      .execute(),
  );

describe('webhook isolation', () => {
  it('one signed batch for two tenants lands each event in its own tenant inbox only', async () => {
    expect((await signed(batch(change('hpage-A', 'iso-a1'), change('hpage-B', 'iso-b1')))).status).toBe(200);
    expect((await inbox(A)).map((e) => e.vendor_event_id)).toEqual(['iso-a1']);
    expect((await inbox(B)).map((e) => e.vendor_event_id)).toEqual(['iso-b1']);
  });

  it('a tenant id inside the payload is ignored: the Page decides the tenant', async () => {
    const body = batch(change('hpage-A', 'iso-a2', { tenant_id: B.tenantId }));
    expect((await signed(body)).status).toBe(200);
    expect((await inbox(B)).map((e) => e.vendor_event_id)).not.toContain('iso-a2');
    expect((await inbox(A)).map((e) => e.vendor_event_id)).toContain('iso-a2');
  });
});

describe('hardening of the route', () => {
  it('a POST with no body and no content type is a 401, not a 500', async () => {
    expect((await post(undefined)).status).toBe(401);
  });

  it('one bad event does not fail the batch: an id too long is dropped, a huge payload is kept as a marker', async () => {
    const body = batch(
      change('hpage-A', 'x'.repeat(300)),
      change('hpage-A', 'iso-a3', { blob: 'y'.repeat(70_000) }),
      change('hpage-A', 'iso-a4'),
    );
    expect((await signed(body)).status).toBe(200);
    const rows = await inbox(A);
    expect(rows.map((e) => e.vendor_event_id)).toEqual(expect.arrayContaining(['iso-a3', 'iso-a4']));
    expect(rows.some((e) => e.vendor_event_id.startsWith('xxx'))).toBe(false);
    expect(rows.find((e) => e.vendor_event_id === 'iso-a3')?.payload).toEqual({ oversize: true });
  });

  it('a weak or empty app secret is refused when the server is built', async () => {
    for (const secret of ['', 'short']) {
      await expect(
        startApi(t.db, undefined, {
          webhooks: { appSecret: secret },
          registry: buildRuntime(new TestClock()).registry,
        }),
      ).rejects.toThrow('too short');
    }
  });

  it('webhooks without a work registry are refused (they would store and never process)', async () => {
    await expect(startApi(t.db, undefined, { webhooks: { appSecret: SECRET } })).rejects.toThrow(
      'work registry',
    );
  });
});

describe('work kinds take the tenant from the work item, never from the reference', () => {
  const failing: VendorLeadLister & { calls: number } = {
    calls: 0,
    async listLeads() {
      this.calls++;
      throw new Error('vendor down');
    },
  };
  let registry: WorkRegistry;
  let pool: WorkerPool;
  const drain = async () => {
    for (let n = 0; n < 30; n++) if ((await pool.runOnce()).length === 0) return;
  };
  const items = (tenant: Tenant, kind: string) =>
    t.db.withTenant(tenant.tenantId, async (tx) => {
      const r = await tx.db
        .selectFrom('platform.work_item' as never)
        .select(['state', 'last_error_code'] as never)
        .where('kind' as never, '=', kind as never)
        .execute();
      return r as unknown as { state: string; last_error_code: string | null }[];
    });

  beforeAll(() => {
    registry = new WorkRegistry();
    registry.register(inboundProcessKind(clock));
    registry.register(inboundSweepKind(clock, failing, () => registry));
    pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-h', concurrency: 2 });
  });

  it("tenant B's process item that points at tenant A's inbox entry dies and A's entry is untouched", async () => {
    const entryA = await t.db.withTenant(A.tenantId, async (tx) => {
      const route = await tx.db
        .selectFrom('inbound.route')
        .select('id')
        .where('external_id', '=', 'hpage-A')
        .executeTakeFirstOrThrow();
      return storeInboxEntry(tx, {
        routeId: route.id,
        system: 'meta_leadgen',
        vendorEventId: 'cross-1',
        eventType: 'leadgen',
      });
    });
    await t.db.withTenant(B.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: INBOUND_PROCESS_KIND,
        correlationId: uuidv7(),
        refType: 'inbox_entry',
        refId: entryA.id,
      }),
    );
    await drain();
    expect(await items(B, INBOUND_PROCESS_KIND)).toContainEqual({
      state: 'dead',
      last_error_code: 'inbox_entry_missing',
    });
    const a = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.inbox')
        .select('processed')
        .where('id', '=', entryA.id)
        .executeTakeFirstOrThrow(),
    );
    expect(a.processed).toBe(false);
  });

  it("tenant B's sweep item that points at tenant A's route dies and the vendor is not called", async () => {
    const routeA = await t.db.withTenant(
      A.tenantId,
      async (tx) =>
        (
          await tx.db
            .selectFrom('inbound.route')
            .select('id')
            .where('external_id', '=', 'hpage-A')
            .executeTakeFirstOrThrow()
        ).id,
    );
    await t.db.withTenant(B.tenantId, (tx) => scheduleSweep(tx, registry, clock, routeA, uuidv7()));
    await drain();
    expect(await items(B, INBOUND_SWEEP_KIND)).toEqual([{ state: 'dead', last_error_code: 'route_missing' }]);
    expect(failing.calls).toBe(0);
  });

  it('a sweep whose vendor keeps failing never ends in the dead letters: it waits an hour and tries again', async () => {
    const route = await t.db.withTenant(
      A.tenantId,
      async (tx) =>
        (
          await tx.db
            .selectFrom('inbound.route')
            .select('id')
            .where('external_id', '=', 'hpage-A')
            .executeTakeFirstOrThrow()
        ).id,
    );
    await t.db.withTenant(A.tenantId, (tx) => scheduleSweep(tx, registry, clock, route, uuidv7()));
    for (let i = 0; i < 12; i++) {
      await drain();
      clock.advance(SWEEP_INTERVAL_MS);
    }
    const states = (await items(A, INBOUND_SWEEP_KIND)).map((i) => i.state);
    expect(states).toEqual(['ready']);
    expect(failing.calls).toBeGreaterThan(8);
  });
});
