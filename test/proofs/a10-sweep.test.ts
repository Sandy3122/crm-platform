// S17-26 slice 3: proof A10 (e) — a lost webhook is recovered by the hourly sweep (PADR-045).
// The vendor list is a fake behind the VendorLeadLister seam; the real Meta client arrives with M11.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { connectRoute, disconnectRoute } from '../../src/platform/inbound/index.ts';
import { inboundProcessKind } from '../../src/platform/inbound/process.ts';
import {
  INBOUND_SWEEP_KIND,
  inboundSweepKind,
  SWEEP_INTERVAL_MS,
  SWEEP_LOOKBACK_MS,
  scheduleSweep,
  type VendorLead,
  type VendorLeadLister,
} from '../../src/platform/inbound/sweep.ts';
import { WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const clock = new TestClock('2026-06-01T09:00:00Z');
let t: TestDb;
let registry: WorkRegistry;
let pool: WorkerPool;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;

class FakeLister implements VendorLeadLister {
  calls: { pageExternalId: string; since: Date }[] = [];
  leads = new Map<string, VendorLead[]>();
  failNext = false;
  async listLeads(args: { pageExternalId: string; since: Date }) {
    this.calls.push(args);
    if (this.failNext) {
      this.failNext = false;
      throw new Error('vendor down (+971500000000)'); // text with personal data must never be logged or kept
    }
    return this.leads.get(args.pageExternalId) ?? [];
  }
}
const lister = new FakeLister();

beforeAll(async () => {
  t = await createTestDb();
  registry = new WorkRegistry();
  registry.register(inboundProcessKind(clock));
  registry.register(inboundSweepKind(clock, lister, () => registry));
  pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w1', concurrency: 2 });
  A = await makeTenant(t.db, 'Clinic A', 'AE');
  B = await makeTenant(t.db, 'Clinic B', 'IN');
});
afterAll(async () => t?.dispose());

/** run the pool until it claims nothing; returns how many items ran */
const drain = async () => {
  let n = 0;
  for (;;) {
    const got = (await pool.runOnce()).length;
    if (got === 0) return n;
    n += got;
  }
};
const lead = (id: string): VendorLead => ({
  leadId: id,
  createdAt: clock.now(),
  payload: { leadgen_id: id },
});
const connect = (tenant: typeof A, page: string) =>
  t.db
    .withConnector(tenant.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', page))
    .then((routeId) =>
      t.db.withTenant(tenant.tenantId, async (tx) => {
        await scheduleSweep(tx, registry, clock, routeId, uuidv7());
        return routeId;
      }),
    );
const inbox = (tenant: typeof A) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    tx.db
      .selectFrom('inbound.inbox')
      .select(['vendor_event_id', 'source', 'processed'])
      .orderBy('vendor_event_id')
      .execute(),
  );
const sweepItems = (tenant: typeof A) =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    const r = await tx.db
      .selectFrom('platform.work_item' as never)
      .select(['state', 'not_before'] as never)
      .where('kind' as never, '=', INBOUND_SWEEP_KIND as never)
      .where('state' as never, '=', 'ready' as never)
      .execute();
    return r as unknown as { state: string; not_before: Date }[];
  });

describe('A10 (e) the sweep recovers lost webhooks', () => {
  let routeA: string;
  beforeAll(async () => {
    routeA = await connect(A, 'page-sweep-A');
  });

  it('a lead the vendor has but the inbox lacks is stored as source "sweep", then processed', async () => {
    lister.leads.set('page-sweep-A', [lead('lost-1'), lead('lost-2')]);
    expect(await drain()).toBe(3); // the sweep, then two processing items
    expect(lister.calls.at(-1)?.since.getTime()).toBe(clock.now().getTime() - SWEEP_LOOKBACK_MS);
    expect(await inbox(A)).toEqual([
      { vendor_event_id: 'lost-1', source: 'sweep', processed: true },
      { vendor_event_id: 'lost-2', source: 'sweep', processed: true },
    ]);
  });

  it('the next sweep is scheduled one hour later and finds nothing new (no duplicates)', async () => {
    const next = await sweepItems(A);
    expect(next).toHaveLength(1);
    expect(new Date(next[0]?.not_before as Date).getTime()).toBe(clock.now().getTime() + SWEEP_INTERVAL_MS);
    expect(await drain()).toBe(0); // not due yet
    clock.advance(SWEEP_INTERVAL_MS);
    lister.leads.set('page-sweep-A', [lead('lost-1'), lead('lost-2'), lead('lost-3')]);
    expect(await drain()).toBe(2); // the sweep, then ONE processing item: only lost-3 is new
    expect((await inbox(A)).map((e) => e.vendor_event_id)).toEqual(['lost-1', 'lost-2', 'lost-3']);
  });

  it('a vendor failure retries (no personal text kept) and the Page keeps its schedule', async () => {
    clock.advance(SWEEP_INTERVAL_MS);
    lister.failNext = true;
    const [item] = await pool.runOnce();
    expect(item).toBeDefined();
    const failed = await t.db.withTenant(
      A.tenantId,
      async (tx) =>
        (await tx.db
          .selectFrom('platform.work_item' as never)
          .select(['state', 'last_error_code'] as never)
          .where('kind' as never, '=', INBOUND_SWEEP_KIND as never)
          .where('state' as never, '=', 'ready' as never)
          .execute()) as unknown as { state: string; last_error_code: string | null }[],
    );
    expect(failed).toHaveLength(1);
    expect(JSON.stringify(failed)).not.toContain('+971');
  });

  it("another tenant's Page is swept under its own tenant only", async () => {
    lister.leads.set('page-sweep-B', [lead('b-1')]);
    await connect(B, 'page-sweep-B');
    clock.advance(SWEEP_INTERVAL_MS * 2);
    await drain();
    expect((await inbox(B)).map((e) => e.vendor_event_id)).toEqual(['b-1']);
    expect((await inbox(A)).map((e) => e.vendor_event_id)).not.toContain('b-1');
  });

  it('a disconnected Page is dropped and not swept again', async () => {
    await t.db.withConnector(A.tenantId, (tx) => disconnectRoute(tx, routeA, clock));
    clock.advance(SWEEP_INTERVAL_MS * 2);
    const calls = lister.calls.length;
    await drain();
    expect(lister.calls.slice(calls).some((c) => c.pageExternalId === 'page-sweep-A')).toBe(false);
    clock.advance(SWEEP_INTERVAL_MS * 2);
    await drain();
    expect(await sweepItems(A)).toHaveLength(0);
  });
});
