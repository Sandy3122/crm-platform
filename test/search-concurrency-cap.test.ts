// The per-tenant concurrent-search cap (M8-12 milestone review, medium M1). The per-minute bucket limits how OFTEN a
// user searches and does nothing about how many searches of one tenant are in the database at the same moment. A
// search reads candidate batches in a loop, each with its own 5 s statement timeout and up to 4 s for the whole page,
// so a handful of slow searches from one busy clinic could hold a large share of an API copy's database pool while
// every other tenant waited for a connection. Four slots per tenant per copy; the slot is always given back.
//
// The first part needs no database: those are the limiter's own rules, and the route-level wiring (every search
// route goes through runSearch) is asserted by reading the source, because forgetting it is exactly the mistake
// that would reopen M1. The second part drives the cap over real HTTP with searches that really do overlap.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  registerContactPermissions,
  registerContactRoutes,
  registerContactSearchRoutes,
} from '../src/modules/contact/index.ts';
import { beginSearch } from '../src/modules/contact/search-routes.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS, ProblemError } from '../src/platform/http/problems.ts';
import { MAX_CONCURRENT_SEARCHES_PER_TENANT, RateLimiter } from '../src/platform/http/rate-limit.ts';
import { DEFAULT_SEARCH_PER_USER_PER_MINUTE } from '../src/platform/limits/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-12-05T09:00:00Z');
const limiter = (searchPerUserPerMinute = 10_000) =>
  new RateLimiter(clock, {
    copies: 1,
    partnerPerMinute: 600,
    clientShare: 1,
    uiPerMinute: 600,
    preAuthPerMinute: 600,
    searchPerUserPerMinute, // 10_000 by default: out of the way, this file is about the concurrency cap
  });

const refusal = (fn: () => unknown): { status: number; code: string; retryAfter: unknown } => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ProblemError)
      return { status: PROBLEMS[e.code].status, code: e.code, retryAfter: e.retryAfterSeconds };
    throw e;
  }
  throw new Error('expected a refusal');
};

describe('the per-tenant concurrent-search cap', () => {
  it('lets four searches of one tenant run and refuses the fifth with 429 and Retry-After', () => {
    const l = limiter();
    expect(MAX_CONCURRENT_SEARCHES_PER_TENANT).toBe(4);
    const held = Array.from({ length: 4 }, () => l.searchSlot('tenant-a'));
    expect(l.runningSearches('tenant-a')).toBe(4);
    expect(refusal(() => l.searchSlot('tenant-a'))).toEqual({
      status: 429,
      code: 'rate_limited',
      retryAfter: 1,
    });
    // one finishes: the next search gets in at once
    (held[0] as () => void)();
    expect(l.runningSearches('tenant-a')).toBe(3);
    const next = l.searchSlot('tenant-a');
    expect(l.runningSearches('tenant-a')).toBe(4);
    next();
    for (const release of held.slice(1)) (release as () => void)();
    expect(l.runningSearches('tenant-a')).toBe(0);
  });

  it("one tenant at its cap never slows another tenant's searches", () => {
    const l = limiter();
    const a = Array.from({ length: 4 }, () => l.searchSlot('tenant-a'));
    expect(refusal(() => l.searchSlot('tenant-a')).status).toBe(429);
    const b = l.searchSlot('tenant-b'); // another tenant is unaffected
    expect({ a: l.runningSearches('tenant-a'), b: l.runningSearches('tenant-b') }).toEqual({ a: 4, b: 1 });
    b();
    for (const release of a) release();
  });

  it('releasing twice does not free somebody else’s slot', () => {
    const l = limiter();
    const first = l.searchSlot('tenant-a');
    const second = l.searchSlot('tenant-a');
    first();
    first(); // a double release must not take `second`'s slot away
    expect(l.runningSearches('tenant-a')).toBe(1);
    second();
    expect(l.runningSearches('tenant-a')).toBe(0);
  });

  it('a tenant that is not searching keeps no entry, so the map cannot grow without bound', () => {
    const l = limiter();
    for (let n = 0; n < 1000; n++) l.searchSlot(`tenant-${n}`)();
    for (let n = 0; n < 1000; n++) expect(l.runningSearches(`tenant-${n}`)).toBe(0);
    // the count alone is not the claim: a kept entry of 0 would also read 0. The MAP must be empty, because this
    // map has no cap and no eviction and is safe only while a finished search takes its tenant's entry away.
    expect(l.searchingTenants).toBe(0);
    // and a fresh tenant still gets its full four afterwards
    const held = Array.from({ length: 4 }, () => l.searchSlot('tenant-last'));
    expect(refusal(() => l.searchSlot('tenant-last')).status).toBe(429);
    expect(l.searchingTenants).toBe(1);
    for (const release of held) release();
    expect(l.searchingTenants).toBe(0);
  });

  it('beginSearch charges the per-minute bucket BEFORE a slot, so a refused caller holds none', () => {
    // the real one path, not the two methods separately: a caller who is out of searches for the minute must be
    // turned away WITHOUT having taken a concurrency slot, or a tenant that hits its per-minute limit four times
    // would also lose every slot it has and be unable to search again until the slots were given back by hand.
    const l = limiter(1); // one search a minute
    const principal = { kind: 'service_client' as const, id: 'client-1', tenantId: 'tenant-a' };
    const release = beginSearch(l, principal);
    expect(l.runningSearches('tenant-a')).toBe(1);
    expect(refusal(() => beginSearch(l, principal)).status).toBe(429); // out of searches for the minute
    expect(l.runningSearches('tenant-a')).toBe(1); // and took no second slot
    release();
    expect(l.searchingTenants).toBe(0);
  });

  it('every search route goes through runSearch, which charges both limits and releases the slot', () => {
    // A route that charged the bucket and forgot the slot would leave the pool unprotected; one that took a slot
    // and forgot to release it would lock its tenant out of searching, one request at a time. This asserts the
    // wiring rather than trusting it: no search route may call pipeline.run or spendSearch by itself.
    const files = [
      'src/modules/contact/search-routes.ts',
      'src/modules/contact/suggest-routes.ts',
      'src/modules/contact/held-search-routes.ts',
    ];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).toContain('runSearch(pipeline, deps.limiter, req,');
      // the only `pipeline.run(` left in these files is runSearch's own call, in search-routes.ts
      const direct = [...src.matchAll(/pipeline\.run\(/g)].length;
      expect(direct, `${f}: a search route calls pipeline.run directly`).toBe(
        f.endsWith('search-routes.ts') && !f.includes('held') ? 1 : 0,
      );
    }
    const helper = readFileSync('src/modules/contact/search-routes.ts', 'utf8');
    expect(helper).toMatch(/release = beginSearch\(limiter, ctx\.principal\)/);
    expect(helper).toMatch(/} finally \{\n\s*release\(\);/); // the slot comes back however the handler ends
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The same cap over real HTTP, with searches that really are in flight at the same time (isolation audit
// 2026-12-06, low L-3; PADR-057: "concurrency claims need tests that actually run concurrently"). The rules above
// are the limiter's own; these are the route's. Four searches are made to overlap by holding the table they read
// in ACCESS EXCLUSIVE mode, so each one blocks inside its transaction with its slot taken, and the fifth request
// is refused by the cap and not by the database.
//
// The slot has to come back in BOTH endings, so both are here: the four searches finishing normally, and the four
// failing (the lock is held past the search's own 5 s statement timeout, so each handler throws). A slot leaked on
// the failing path would lock a whole clinic out of searching until the API copy restarted.
describe('the per-tenant concurrent-search cap over HTTP', () => {
  let t: TestDb;
  let api: ApiHarness;
  let A: Awaited<ReturnType<typeof makeTenant>>;
  let session: string;
  const httpClock = new TestClock('2026-12-06T09:00:00Z');
  const registry = new WorkRegistry();
  const permissions = registerContactPermissions(platformPermissions());

  beforeAll(async () => {
    // room for the lock holder, the four blocked searches and the request that must still be answered: a sixth
    // connection is the whole point, because a cap that refuses only once the pool is empty protects nothing
    t = await createTestDb({ appPoolSize: 12 });
    registry.register(idempotencyExpireKind(httpClock, () => registry));
    registry.register(feedSequencerKind(httpClock, () => registry));
    api = await startApi(t.db, httpClock, {
      registry,
      permissions,
      configure: (server) => {
        registerContactRoutes(server.app, server.pipeline, {
          clock: httpClock,
          registry,
          permissions,
        });
        registerContactSearchRoutes(server.app, server.pipeline, {
          clock: httpClock,
          limiter: server.limiter,
          permissions,
        });
      },
    });
    A = await makeTenant(t.db, 'Cap over HTTP', 'AE');
    // The per-minute bucket cannot be raised from here: `searchPerUserPerMinute` is the limiter's own option and
    // not part of the server's rate-limit config, so the default of 60 a minute applies. The four tests below make
    // 24 searches as one user, and the clock never advances, so they all fall in one window and stay well under
    // it - but a new round would not, which is why `searchesMade` is counted and asserted at the end.

    session = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, httpClock.now(), [
      'contacts.view',
      'locations.view',
    ]);
  }, 60_000);
  afterAll(async () => {
    await api?.stop();
    await t?.dispose();
  });

  let searchesMade = 0;
  const search = () => {
    searchesMade += 1;
    return fetch(`${api.base}/v1/search`, {
      method: 'POST',
      ...withSession(session, { 'content-type': 'application/json' }),
      body: JSON.stringify({ entity_type: 'contact', name: 'nobodyhere' }),
    });
  };

  /** Holds the table every search reads, so a search that starts cannot finish until `release` is called. */
  async function holdSearchTable() {
    let letGo!: () => void;
    const until = new Promise<void>((r) => {
      letGo = r;
    });
    let holding!: () => void;
    const held = new Promise<void>((r) => {
      holding = r;
    });
    const transaction = t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`lock table platform.search_entry in access exclusive mode`.execute(db);
      holding();
      await until;
    });
    await held;
    return {
      release: async () => {
        letGo();
        await transaction;
      },
    };
  }

  const inFlight = () => {
    const calls = Array.from({ length: MAX_CONCURRENT_SEARCHES_PER_TENANT }, () => search());
    return Promise.all(calls);
  };

  // three rounds, because one is luck and the project's rule on concurrency claims says so
  it.each([1, 2, 3])(
    'round %i: four searches in flight, the fifth refused, and every slot given back',
    async () => {
      const lock = await holdSearchTable();
      const four = inFlight();
      // they are all inside their transactions now, each holding a slot and waiting on the lock
      await new Promise((r) => setTimeout(r, 400));

      const fifth = await search();
      expect(fifth.status, 'the fifth search of one tenant').toBe(429);
      expect((await fifth.json()).code).toBe('rate_limited');
      expect(Number(fifth.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

      await lock.release();
      for (const res of await four) expect(res.status, 'a search that was waiting on the lock').toBe(200);
      // the slots came back, so searching works again at once
      expect((await search()).status).toBe(200);
    },
    30_000,
  );

  it('a search that FAILS gives its slot back too', async () => {
    const lock = await holdSearchTable();
    const four = inFlight();
    await new Promise((r) => setTimeout(r, 400));
    expect((await search()).status, 'the cap is full while the four wait').toBe(429);

    // the lock is held past the search's 5 s statement timeout, so all four handlers throw instead of answering
    const failed = await four;
    expect(
      failed.every((r) => r.status !== 200),
      `statuses ${failed.map((r) => r.status)}`,
    ).toBe(true);
    await lock.release();

    // nothing is stuck: four failures released four slots, so a whole clinic is not locked out of searching
    expect((await search()).status).toBe(200);
  }, 60_000);

  it('these tests stay inside the per-minute bucket, so no 429 above came from the wrong limit', () => {
    expect(searchesMade).toBeLessThan(DEFAULT_SEARCH_PER_USER_PER_MINUTE);
  });
});
