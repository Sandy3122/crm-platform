// M5-04: the sweep's Page resolver (`createPageResolver`, src/platform/leadads/connection.ts) on real PostgreSQL.
// Conditions (a) of the M5-02 and M5-03 reviews, TASKS-M5.md M5-04: it reads the route's ACTIVE connection with
// `withTenant(tenantId)` joined by route id, takes the secret reference from that row only, checks the row's Page id,
// and never keys anything by the Page id alone. Anything else is `LeadAdsError('auth_failed')`.
// The rows are seeded directly (as test/proofs/a1-m5-page-connection.test.ts does) so these tests do not depend on the
// connect command. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { connectRoute, disconnectRoute } from '../src/platform/inbound/index.ts';
import { createPageResolver } from '../src/platform/leadads/connection.ts';
import type { LeadAdsChannel, LeadAdsResolver } from '../src/platform/leadads/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Status = 'active' | 'paused' | 'removed' | 'unsubscribe_unconfirmed';

const clock = new TestClock('2026-01-15T08:00:00Z');
let t: TestDb;
let A: Tenant;
let B: Tenant;
let seq = 0;

// every channel the resolver opens, by secret reference; identity tells us WHICH row's reference was used
const channels = new Map<string, LeadAdsChannel>();
const opened: string[] = [];
const openChannel = (ref: string): LeadAdsChannel => {
  opened.push(ref);
  let c = channels.get(ref);
  if (!c) {
    c = { tag: ref } as unknown as LeadAdsChannel;
    channels.set(ref, c);
  }
  return c;
};
const channelOf = (ref: string) => channels.get(ref);
const resolver = (): LeadAdsResolver => createPageResolver({ db: t.db, openChannel });

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Resolver A', 'AE');
  B = await makeTenant(t.db, 'Resolver B', 'IN');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

/** Seeds a route and its connection row as the connect command would leave them in this status. */
async function seed(tn: Tenant, over: { page?: string; status?: Status; ref?: string } = {}) {
  const page = over.page ?? `16500${String(++seq).padStart(2, '0')}`;
  const ref = over.ref ?? `sec_meta_page_token_${String(++seq).padStart(32, '0')}`;
  const status = over.status ?? 'active';
  const ended = status === 'removed' || status === 'unsubscribe_unconfirmed';
  const routeId = await t.db.withConnector(tn.tenantId, async (tx) => {
    const id = await connectRoute(tx, 'meta_leadgen', page);
    await sql`insert into inbound.meta_page_connection (route_id, page_id, page_name, secret_ref, status, removed_at)
              values (${id}, ${page}, 'Synthetic resolver page', ${ref}, ${status}, ${ended ? clock.now() : null})`.execute(
      tx.db,
    );
    if (ended) await disconnectRoute(tx, id, clock);
    return id;
  });
  return { tenantId: tn.tenantId, routeId, pageExternalId: page, ref };
}
const refused = (p: Promise<unknown>) =>
  expect(p).rejects.toMatchObject({ name: 'LeadAdsError', code: 'auth_failed' });

describe('who resolves', () => {
  it("an ACTIVE connection resolves to the channel opened from THAT row's secret reference, and only that", async () => {
    const s = await seed(A);
    opened.length = 0;
    const channel = await resolver()(s);
    expect(opened).toEqual([s.ref]);
    expect(channel).toBe(channelOf(s.ref));
  });

  it('a paused, removed or unsubscribe_unconfirmed connection never resolves, and no channel is opened', async () => {
    for (const status of ['paused', 'removed', 'unsubscribe_unconfirmed'] as const) {
      const s = await seed(A, { status });
      opened.length = 0;
      await refused(resolver()(s));
      expect(opened, status).toEqual([]);
    }
  });

  it('an unknown route and a route id with a Page that differs from the row never resolve', async () => {
    const s = await seed(A);
    opened.length = 0;
    await refused(resolver()({ ...s, routeId: '019a0000-0000-7000-8000-0000000000aa' }));
    await refused(resolver()({ ...s, pageExternalId: '1659999' })); // another Page id: the row's id is checked
    await refused(resolver()({ ...s, pageExternalId: '' }));
    expect(opened).toEqual([]);
  });

  it("isolation: tenant B's route never resolves for tenant A (and the reverse); each resolves for its own tenant", async () => {
    const a = await seed(A);
    const b = await seed(B);
    opened.length = 0;
    // the work item names a tenant: a route of the other tenant is invisible to it (RLS), whatever Page id is claimed
    await refused(resolver()({ tenantId: A.tenantId, routeId: b.routeId, pageExternalId: b.pageExternalId }));
    await refused(resolver()({ tenantId: B.tenantId, routeId: a.routeId, pageExternalId: a.pageExternalId }));
    await refused(resolver()({ tenantId: A.tenantId, routeId: b.routeId, pageExternalId: a.pageExternalId }));
    expect(opened).toEqual([]);
    // and each tenant's own data is there, so the refusals above are not "cannot see anything"
    expect(await resolver()(a)).toBe(channelOf(a.ref));
    expect(await resolver()(b)).toBe(channelOf(b.ref));
    expect(opened).toEqual([a.ref, b.ref]);
  });

  it('a route that was disconnected (removed) stays refused even when asked again and again', async () => {
    const s = await seed(A);
    expect(await resolver()(s)).toBe(channelOf(s.ref));
    await t.db.withConnector(A.tenantId, async (tx) => {
      await sql`update inbound.meta_page_connection set status = 'removed', removed_at = ${clock.now()}
                where route_id = ${s.routeId}`.execute(tx.db);
      await disconnectRoute(tx, s.routeId, clock);
    });
    for (let i = 0; i < 3; i++) await refused(resolver()(s)); // nothing was kept from the first, successful call
  });
});

describe('no cache keyed by the Page id alone', () => {
  /**
   * The scenario of the review: tenant A holds Page P and the resolver is used; A removes P; tenant B connects P (a new
   * route, its own token); the resolver is asked for B's route. It must open B's reference, never reuse A's channel, and
   * A's stale route must not resolve afterwards. Returns what was opened and what each answer was.
   */
  async function reuseScenario(resolve: LeadAdsResolver) {
    const page = `16600${String(++seq).padStart(2, '0')}`;
    const a = await seed(A, { page });
    opened.length = 0;
    const aChannel = await resolve(a);
    await t.db.withConnector(A.tenantId, async (tx) => {
      await sql`update inbound.meta_page_connection set status = 'removed', removed_at = ${clock.now()}
                where route_id = ${a.routeId}`.execute(tx.db);
      await disconnectRoute(tx, a.routeId, clock);
    });
    const b = await seed(B, { page });
    const bChannel = await resolve(b);
    const aAgain = await resolve(a).then(
      () => 'resolved',
      (e: { code?: string }) => e.code,
    );
    return { a, b, aChannel, bChannel, aAgain, opened: [...opened] };
  }

  it('the same Page id used by tenant A and, after A removed it, by tenant B opens B’s own reference; A’s stale route is refused', async () => {
    const r = await reuseScenario(resolver());
    expect(r.aChannel).toBe(channelOf(r.a.ref));
    expect(r.bChannel).toBe(channelOf(r.b.ref));
    expect(r.bChannel).not.toBe(r.aChannel);
    expect(r.opened).toEqual([r.a.ref, r.b.ref]); // two opens, one per reference: nothing reused across tenants
    expect(r.aAgain).toBe('auth_failed');
  });

  it('the scenario fails on purpose for a resolver that caches by Page id (the check can fail)', async () => {
    const inner = resolver();
    const cache = new Map<string, LeadAdsChannel>();
    const caching: LeadAdsResolver = async (route) => {
      const hit = cache.get(route.pageExternalId);
      if (hit) return hit;
      const c = await inner(route);
      cache.set(route.pageExternalId, c);
      return c;
    };
    const r = await reuseScenario(caching);
    // a broken resolver hands B the channel of A's token, and still answers A's removed route
    expect(r.bChannel).toBe(r.aChannel);
    expect(r.bChannel).not.toBe(channelOf(r.b.ref));
    expect(r.aAgain).toBe('resolved');
  });

  it('interleaved calls for many routes always open the reference of the row asked about', async () => {
    const rows = [];
    for (const tn of [A, B, A, B]) rows.push(await seed(tn));
    opened.length = 0;
    const resolve = resolver();
    const results = await Promise.all([...rows, ...rows].map((r) => resolve(r)));
    for (let i = 0; i < results.length; i++)
      expect(results[i]).toBe(channelOf((rows[i % rows.length] as { ref: string }).ref));
  });
});
