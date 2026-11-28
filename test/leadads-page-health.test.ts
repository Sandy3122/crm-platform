// M5 exit demo defects D1 and D2 (test/m5-simulated-day.test.ts), on real PostgreSQL with the simulated Meta channel.
//
// D1: the Page's default Location is read for lead processing (`pageDefaultLocation`): the route's live connection only
//     (active or paused), never a removed one, never another tenant's route.
// D2: the hourly sweep writes the Page's `health` and `last_success_at` (TASKS-M5 M5-04 condition (v)): a successful read
//     stamps the platform clock and sets 'ok'; a refused token sets 'token_rejected'; a missing lead permission sets
//     'no_lead_access'; any other failure changes nothing; a paused connection is never touched; a write that fails never
//     fails the sweep (said once, ids and a code only); a reconnect sets 'ok' only after its token was checked.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute } from '../src/platform/inbound/index.ts';
import { inboundSweepKind, scheduleSweep } from '../src/platform/inbound/sweep.ts';
import { recordPageRead, recordPageReadFailure } from '../src/platform/leadads/connection.ts';
import {
  connectMetaPage,
  getMetaPage,
  LeadAdsError,
  pageDefaultLocation,
  reconnectMetaPage,
  removeMetaPage,
  setMetaPagePaused,
} from '../src/platform/leadads/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { makePageRig, type PageRig, type Sim } from './support/leadads-page-rig.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const HOUR = 3_600_000;

let t: TestDb;
let A: Tenant;
let B: Tenant;
let rig: PageRig;
let pageSeq = 0;
const nextPage = () => `16600${String(++pageSeq).padStart(2, '0')}`;

beforeAll(async () => {
  t = await createTestDb();
  rig = makePageRig(t.db);
  A = await makeTenant(t.db, 'Page Health A', 'AE');
  B = await makeTenant(t.db, 'Page Health B', 'IN');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

async function connected(tn: Tenant, defaultLocationId: string | null = null) {
  const pageId = nextPage();
  const sim: Sim = rig.sim();
  sim.controls.addForm({ pageId, formId: `2${pageId}` });
  const { ref } = await rig.token(sim);
  const view = await connectMetaPage(rig.deps, tn.tenantId, {
    secretRef: ref,
    pageId,
    pageName: 'Synthetic Health Page',
    defaultLocationId,
  });
  // the connect's own question read and first sweep run now
  await rig.drain();
  return { sim, pageId, view };
}
const hourLater = async () => {
  rig.clock.advance(HOUR);
  await rig.drain();
};
const pageOf = async (tn: Tenant, id: string) => {
  const v = await getMetaPage(t.db, tn.tenantId, id);
  if (!v) throw new Error('no such page');
  return v;
};
const setHealth = (tn: Tenant, id: string, health: 'ok' | 'token_rejected' | 'no_lead_access') =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db.updateTable('inbound.meta_page_connection').set({ health }).where('id', '=', id).execute(),
  );

describe('D1: the Page default Location', () => {
  it("answers the live connection's default Location, null without one, null once removed", async () => {
    const withDefault = await connected(A, A.locationIds[0] as string);
    const without = await connected(A);
    const read = (tn: Tenant, routeId: string) =>
      t.db.withTenant(tn.tenantId, (tx) => pageDefaultLocation(tx, routeId));
    expect(await read(A, withDefault.view.routeId)).toBe(A.locationIds[0]);
    expect(await read(A, without.view.routeId)).toBeNull();
    // paused still routes and keeps its default (processing waits, but the default is the same)
    await setMetaPagePaused(rig.deps, A.tenantId, withDefault.view.id, true);
    expect(await read(A, withDefault.view.routeId)).toBe(A.locationIds[0]);
    await setMetaPagePaused(rig.deps, A.tenantId, withDefault.view.id, false);
    // another tenant's route yields nothing (RLS), and neither does a malformed or unknown id
    expect(await read(B, withDefault.view.routeId)).toBeNull();
    expect(await read(A, 'not-a-uuid')).toBeNull();
    expect(await read(A, uuidv7())).toBeNull();
    await removeMetaPage(rig.deps, A.tenantId, withDefault.view.id);
    expect(await read(A, withDefault.view.routeId)).toBeNull();
  });
});

describe('D2: the sweep writes the Page health and last success', () => {
  it('a successful read stamps the platform clock and keeps health ok', async () => {
    const { view } = await connected(A);
    await hourLater();
    const page = await pageOf(A, view.id);
    expect(page.health).toBe('ok');
    expect(page.lastSuccessAt?.toISOString()).toBe(rig.clock.now().toISOString());
  });

  it('a refused token sets token_rejected, a missing permission no_lead_access; a good read sets ok again', async () => {
    const { sim, view } = await connected(A);
    const stamp = (await pageOf(A, view.id)).lastSuccessAt;
    expect(stamp).not.toBeNull();

    sim.controls.failAll('auth_failed');
    await hourLater();
    expect(await pageOf(A, view.id)).toMatchObject({ health: 'token_rejected', lastSuccessAt: stamp });

    sim.controls.failAll('permission_missing');
    await hourLater();
    expect(await pageOf(A, view.id)).toMatchObject({ health: 'no_lead_access', lastSuccessAt: stamp });

    sim.controls.failAll(null);
    await hourLater();
    const after = await pageOf(A, view.id);
    expect(after.health).toBe('ok');
    expect(after.lastSuccessAt?.toISOString()).toBe(rig.clock.now().toISOString());
  });

  it('a rate limit, an outage or a not-found changes nothing', async () => {
    const { sim, view } = await connected(A);
    await setHealth(A, view.id, 'token_rejected');
    const before = await pageOf(A, view.id);
    for (const code of ['rate_limited', 'unavailable', 'not_found'] as const) {
      sim.controls.failAll(code);
      await hourLater();
      expect(await pageOf(A, view.id), code).toMatchObject({
        health: 'token_rejected',
        lastSuccessAt: before.lastSuccessAt,
      });
    }
    sim.controls.failAll(null);
  });

  it('a paused connection keeps its health and stamp (its sweep answers "not connected")', async () => {
    const { view } = await connected(A);
    const before = await pageOf(A, view.id);
    await setMetaPagePaused(rig.deps, A.tenantId, view.id, true);
    await hourLater();
    await hourLater();
    expect(await pageOf(A, view.id)).toMatchObject({
      status: 'paused',
      health: 'ok',
      lastSuccessAt: before.lastSuccessAt,
    });
  });

  it('a late attempt of an older run never moves the last-success stamp backwards', async () => {
    const { view } = await connected(A);
    const newer = (await pageOf(A, view.id)).lastSuccessAt;
    expect(newer).not.toBeNull();
    const older = new Date((newer as Date).getTime() - HOUR);
    await t.db.withTenant(A.tenantId, (tx) => recordPageRead(tx, view.routeId, older));
    expect((await pageOf(A, view.id)).lastSuccessAt?.toISOString()).toBe((newer as Date).toISOString());
    // a later time still moves it forward
    const later = new Date((newer as Date).getTime() + HOUR);
    await t.db.withTenant(A.tenantId, (tx) => recordPageRead(tx, view.routeId, later));
    expect((await pageOf(A, view.id)).lastSuccessAt?.toISOString()).toBe(later.toISOString());
  });

  it("another tenant's sweep never writes this tenant's Page", async () => {
    const a = await connected(A);
    await setHealth(A, a.view.id, 'no_lead_access');
    const before = await pageOf(A, a.view.id);
    // A's own sweep writes nothing this hour (an outage); B's succeeds
    a.sim.controls.failAll('unavailable');
    const b = await connected(B);
    await hourLater();
    expect(await pageOf(A, a.view.id)).toMatchObject({
      health: 'no_lead_access',
      lastSuccessAt: before.lastSuccessAt,
    });
    expect((await pageOf(B, b.view.id)).lastSuccessAt?.toISOString()).toBe(rig.clock.now().toISOString());
    // the writes themselves, in B's tenant transaction with A's route id, reach nothing (RLS)
    await t.db.withTenant(B.tenantId, async (tx) => {
      await recordPageRead(tx, a.view.routeId, rig.clock.now());
      await recordPageReadFailure(tx, a.view.routeId, new LeadAdsError('auth_failed'));
    });
    expect(await pageOf(A, a.view.id)).toMatchObject({
      health: 'no_lead_access',
      lastSuccessAt: before.lastSuccessAt,
    });
    a.sim.controls.failAll(null);
  });

  it('a reconnect sets ok only after the new token was checked; a refused one leaves the health as it was', async () => {
    const { sim, view } = await connected(A);
    await setHealth(A, view.id, 'token_rejected');
    const refusedSim = rig.sim(); // a Meta that does not know this Page: the check fails
    const refused = await rig.token(refusedSim);
    await expect(reconnectMetaPage(rig.deps, A.tenantId, view.id, refused.ref)).rejects.toThrow();
    expect((await pageOf(A, view.id)).health).toBe('token_rejected');
    const good = await rig.token(sim);
    const after = await reconnectMetaPage(rig.deps, A.tenantId, view.id, good.ref);
    expect(after.health).toBe('ok');
  });
});

describe('D2: a health write that fails never fails the sweep', () => {
  it('the sweep stores its leads and is done; the failure is said once with the route id and a code', async () => {
    const clock = rig.clock;
    const registry = buildRuntime(clock).registry;
    const said: { routeId: string }[] = [];
    const boom = async () => {
      throw new Error('synthetic write failure');
    };
    registry.register(
      inboundSweepKind(
        clock,
        {
          listLeads: async ({ pageExternalId }) => [
            {
              leadId: '9660001',
              createdAt: clock.now(),
              payload: { leadgen_id: '9660001', page_id: pageExternalId },
            },
          ],
        },
        () => registry,
        { failing: () => undefined, healthNotWritten: (i) => said.push(i) },
        undefined,
        { ok: boom, failed: boom },
      ),
    );
    const routeId = await t.db.withConnector(A.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', '1669001'));
    await t.db.withTenant(A.tenantId, (tx) => scheduleSweep(tx, registry, clock, routeId, uuidv7()));
    const pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-health', concurrency: 1 });
    const ran = await pool.runOnce();
    expect(ran.length).toBeGreaterThan(0);
    const stored = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.inbox').select('vendor_event_id').where('route_id', '=', routeId).execute(),
    );
    expect(stored.map((s) => s.vendor_event_id)).toEqual(['9660001']);
    expect(said).toEqual([{ routeId }]);
  });
});
