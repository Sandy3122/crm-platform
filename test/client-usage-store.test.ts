// M12-16: the stored usage of service clients on PostgreSQL: the writer, GET /v1/service-clients/{id}/usage, the 90-day
// purge, and what happens to a call when the write is slow or fails. The counter's own rules: test/client-usage.test.ts.
// The platform clock runs in 2032, far from the database's own now(). Synthetic data only.
import type { Client as PgClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { Database } from '../src/platform/db/index.ts';
import type { UsageRow } from '../src/platform/http/client-usage.ts';
import {
  CLIENT_USAGE_PURGE_BATCH,
  CLIENT_USAGE_PURGE_KIND,
  CLIENT_USAGE_PURGE_SOON_MS,
  clientUsageWriter,
  ensureClientUsagePurge,
  registerClientUsagePurge,
} from '../src/platform/http/client-usage-store.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import {
  adminCookie,
  BASE,
  type Client,
  disableDirectly,
  NEVER,
  registerClient,
  type Tenant,
  whole,
} from './support/service-client.ts';

const DAY = 86_400_000;
const BIG = { partnerPerMinute: 1_000_000, uiPerMinute: 1_000_000, preAuthPerMinute: 1_000_000 };
const clock = new TestClock('2032-03-01T08:00:00Z');
let t: TestDb;
let pg: PgClient;
let api: ApiHarness;
let seq = 0;

const start = () => {
  const db = new Database(t.config); // its own pools, as another process has
  return startApi(db, clock, { clientUsage: clientUsageWriter(db, clock), rateLimit: BIG });
};
beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  api = await start();
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

async function side(): Promise<{ tenant: Tenant; client: Client }> {
  const tenant = await makeTenant(t.db, `Client usage ${++seq}`, 'AE');
  return { tenant, client: await registerClient(t.db, tenant, { permissions: ['locations.view'] }) };
}
type Side = Awaited<ReturnType<typeof side>>;
const today = (back = 0) => new Date(clock.now().getTime() - back * DAY).toISOString().slice(0, 10);
async function call(s: Side, path = '/v1/locations', on = api): Promise<number> {
  const token = await on.token({ tenantId: s.tenant.tenantId, clientId: s.client.clientId });
  return (await fetch(`${on.base}${path}`, { headers: { authorization: `Bearer ${token}` } })).status;
}
const rowsOf = async (s: Side) =>
  (
    await pg.query(
      `select to_char(day, 'YYYY-MM-DD') as day, measure, n::int as n from platform.service_client_usage
        where tenant_id = $1 order by day, measure`,
      [s.tenant.tenantId],
    )
  ).rows as { day: string; measure: string; n: number }[];
const countOf = async (s: Side, measure = 'requests') =>
  (await rowsOf(s)).filter((r) => r.measure === measure).reduce((n, r) => n + r.n, 0);
const add = (s: Side, rows: Partial<UsageRow>[]) =>
  clientUsageWriter(t.db, clock).add(
    s.tenant.tenantId,
    rows.map((r) => ({ clientId: s.client.clientId, day: today(), measure: 'requests', count: 1, ...r })),
  );
const usage = async (s: Side, id: string, query = '') =>
  fetch(`${api.base}${BASE}/${id}/usage${query}`, withSession(await adminCookie(t.db, s.tenant, clock)));

describe('GET /v1/service-clients/{id}/usage', () => {
  it("shows a client's own calls per day and code; the stored rows hold no path, id or query value", async () => {
    const s = await side();
    const marker = '0198c0de-0000-7000-8000-00000000abcd';
    expect(await call(s)).toBe(200);
    expect(await call(s, `/v1/locations/${marker}?cursor=${marker}`)).toBe(404);
    expect(await call(s, `/v1/locations/${uuidv7()}`)).toBe(404);
    await api.server.usage?.flush();
    await add(s, [{ day: today(5), count: 3 }]);

    const res = await usage(s, s.client.id);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const now = {
      day: today(),
      requests: 3,
      idempotency_replays: 0,
      deprecated_calls: 0,
      errors: [{ code: 'not_found', count: 2 }],
    };
    expect(await res.json()).toEqual({
      from: today(29),
      to: today(),
      data: [now, { ...now, day: today(5), errors: [] }],
    });
    expect(((await (await usage(s, s.client.id, '?days=5')).json()) as { data: unknown[] }).data).toEqual([
      now,
    ]);
    for (const bad of ['0', '91', 'x'])
      expect((await usage(s, s.client.id, `?days=${bad}`)).status).toBe(400);

    const all = await pg.query(
      'select u::text as row from platform.service_client_usage u where tenant_id = $1',
      [s.tenant.tenantId],
    );
    expect(all.rows.length).toBe(3);
    expect(JSON.stringify(all.rows)).not.toMatch(/abcd|\/v1|cursor|locations/);
  });

  it("another tenant's client answers exactly like an unknown one, and its counts stay unseen", async () => {
    const a = await side();
    const b = await side();
    await add(b, [{ count: 7 }]);
    const foreign = await whole(await usage(a, b.client.id));
    expect(foreign.status).toBe(404);
    expect(foreign).toEqual(await whole(await usage(a, NEVER)));
    expect((await usage(a, 'not-an-id')).status).toBe(404);
    expect(((await (await usage(a, a.client.id)).json()) as { data: unknown[] }).data).toEqual([]);
    expect(((await (await usage(b, b.client.id)).json()) as { data: unknown[] }).data).toHaveLength(1);
  });

  it('is refused without service_clients.manage, and to a service client that holds it', async () => {
    const s = await side();
    const url = `${BASE}/${s.client.id}/usage`;
    const cookie = await makeSession(
      t.db,
      s.tenant.tenantId,
      s.tenant.adminMembershipId as string,
      clock.now(),
    );
    expect((await fetch(`${api.base}${url}`, withSession(cookie))).status).toBe(403);
    const strong = await registerClient(t.db, s.tenant, { permissions: ['service_clients.manage'] });
    expect(await call({ tenant: s.tenant, client: strong }, url)).toBe(403);
  });

  it('a disabled client still answers, and the refused calls of its live token are its own', async () => {
    const s = await side();
    await disableDirectly(t.db, s.tenant, s.client.id, clock.now());
    expect(await call(s)).toBe(401);
    await api.server.usage?.flush();
    const body = (await (await usage(s, s.client.id)).json()) as { data: { errors: unknown }[] };
    expect(body.data[0]?.errors).toEqual([{ code: 'unauthenticated', count: 1 }]);
  });
});

describe('the writer', () => {
  it('two API processes writing the same day add up, also when they write at the same moment', async () => {
    const s = await side();
    const other = await start();
    try {
      for (let round = 1; round <= 5; round++) {
        await Promise.all([call(s), call(s), call(s, '/v1/locations', other), call(s, '/v1/nope', other)]);
        await call(s, `/v1/locations/${NEVER}`);
        await call(s, `/v1/locations/${NEVER}`, other);
        await Promise.all([api.server.usage?.flush(), other.server.usage?.flush()]);
        // /v1/nope is no route, so no client is known for it: 5 counted calls a round
        expect(await countOf(s)).toBe(5 * round);
        expect(await countOf(s, 'error.not_found')).toBe(2 * round);
      }
      expect(await rowsOf(s)).toHaveLength(2); // the rows do not grow with the calls
    } finally {
      await other.stop();
    }
  });

  it('many clients written from both sides at once: no deadlock, no lost count', async () => {
    const s = await side();
    const clients = await Promise.all(Array.from({ length: 12 }, () => registerClient(t.db, s.tenant)));
    const rows = clients.flatMap((c) =>
      (['requests', 'error.not_found'] as const).map((measure) => ({ clientId: c.clientId, measure })),
    );
    await Promise.all(Array.from({ length: 10 }, (_, i) => add(s, i % 2 === 0 ? rows : [...rows].reverse())));
    expect(await countOf(s)).toBe(120);
    expect(await countOf(s, 'error.not_found')).toBe(120);
  });

  it('the rows of a client and day have a limit: every code there is, and the table takes no other measure', async () => {
    const s = await side();
    const every = [
      'requests',
      'idempotency_replays',
      'deprecated_calls',
      ...Object.keys(PROBLEMS).map((c) => `error.${c}`),
    ] as UsageRow['measure'][];
    for (let i = 0; i < 3; i++)
      await add(
        s,
        every.map((measure) => ({ measure })),
      );
    expect(await rowsOf(s)).toHaveLength(every.length);
    for (const bad of ['GET /v1/contacts/7', 'error.contact_7'])
      await expect(add(s, [{ measure: bad as never }])).rejects.toMatchObject({ code: '23514' });
  });

  it('writes in maintenance and while suspended; an offboarding or deleted tenant and an unknown client take no row and no error', async () => {
    const s = await side();
    const set = (what: string) =>
      pg.query(`update platform.tenant set ${what} where id = $1`, [s.tenant.tenantId]);
    await set("mode = 'maintenance'");
    expect(await call(s)).toBe(200); // reads go on in maintenance
    await api.server.usage?.flush();
    expect(await countOf(s)).toBe(1);
    await set("mode = 'normal', state = 'suspended'");
    expect(await call(s)).toBe(403);
    await api.server.usage?.flush();
    expect(await countOf(s)).toBe(2);
    expect(await countOf(s, 'error.tenant_suspended')).toBe(1);
    const before = await rowsOf(s);
    for (const state of ['offboarding', 'deleted']) {
      await set(`state = '${state}'`);
      await call(s);
      await api.server.usage?.flush();
      await add(s, [{}]);
    }
    await set("state = 'active'");
    await add(s, [{ clientId: 'sc1.unknown' }]);
    await add(await side(), [{ clientId: s.client.clientId }]); // another tenant's client id: not this tenant's row
    expect(await rowsOf(s)).toEqual(before);
    expect(api.server.usage?.size).toBe(0); // nothing is kept to be tried for ever
  });
});

describe('a slow or failing write', () => {
  it('holds no call back and fails none; the counts are written when the table answers again', async () => {
    const s = await side();
    await call(s);
    const lock = await t.raw('postgres');
    await lock.query('begin; lock table platform.service_client_usage in access exclusive mode');
    const writing = api.server.usage?.flush();
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) expect(await call(s)).toBe(200);
    expect(Date.now() - t0).toBeLessThan(3_000); // the write is still waiting for its own 5 s limit
    await writing; // gave up by itself, without an error
    expect(api.server.usage?.size).toBeGreaterThan(0); // kept for the next write
    await lock.query('rollback');
    await api.server.usage?.flush();
    expect(await countOf(s)).toBe(6);
  }, 20_000);

  it('a stop writes the last counts; with a blocked table it still ends', async () => {
    const s = await side();
    const one = await start();
    await call(s, '/v1/locations', one);
    await one.stop();
    expect(await countOf(s)).toBe(1);

    const two = await start();
    await call(s, '/v1/locations', two);
    const lock = await t.raw('postgres');
    await lock.query('begin; lock table platform.service_client_usage in access exclusive mode');
    const t0 = Date.now();
    await two.stop();
    expect(Date.now() - t0).toBeLessThan(9_000);
    await lock.query('rollback');
    expect(await countOf(s)).toBe(1); // that minute is lost, as documented
  }, 30_000);
});

describe('the 90-day purge', () => {
  const registry = new WorkRegistry();
  registerClientUsagePurge(registry, { clock });
  const arm = (s: Side) =>
    t.db.withTenant(s.tenant.tenantId, (tx) => ensureClientUsagePurge(tx, registry, clock, uuidv7()));
  const work = async () => {
    const pool = new WorkerPool(t.db, registry, clock, {
      pool: 'b',
      workerId: 'usage-purge',
      concurrency: 1,
      random: () => 0,
    });
    for (let i = 0; i < 20; i++) if ((await pool.runOnce()).length === 0) return;
  };
  const days = async (s: Side) => (await rowsOf(s)).map((r) => r.day);

  it('keeps today and the 89 days before it, for its own tenant only, and is armed only when a day is past', async () => {
    const a = await side();
    const b = await side();
    await add(a, [{ day: today(89) }, {}]);
    expect(await arm(a)).toBe(false);
    for (const s of [a, b]) await add(s, [{ day: today(90) }, { day: today(200) }]);
    expect(await arm(a)).toBe(true);
    expect(await arm(a)).toBe(false); // one waiting run is enough
    await work();
    expect(await days(a)).toEqual([today(89), today()]);
    expect(await days(b)).toEqual([today(200), today(90)]);
  });

  // the shared helper `ranWithinADay`: the purges of the feed and of raw messages arm themselves through it too
  it('a run that died is armed again after a day, not every hour', async () => {
    const s = await side();
    await add(s, [{ day: today(95) }]);
    expect(await arm(s)).toBe(true);
    await pg.query(
      `update platform.work_item set state = 'dead', claimed_at = $2 where tenant_id = $1 and kind = $3`,
      [s.tenant.tenantId, clock.now(), CLIENT_USAGE_PURGE_KIND],
    );
    clock.advance(3_600_000);
    expect(await arm(s)).toBe(false);
    clock.advance(DAY);
    expect(await arm(s)).toBe(true);
    await work();
    expect(await days(s)).toEqual([]);
  });

  it('runs for a suspended tenant and waits in maintenance', async () => {
    const s = await side();
    const set = (what: string) =>
      pg.query(`update platform.tenant set ${what} where id = $1`, [s.tenant.tenantId]);
    await add(s, [{ day: today(95) }]);
    await set("mode = 'maintenance'");
    await arm(s);
    await work();
    expect(await days(s)).toHaveLength(1);
    await set("mode = 'normal', state = 'suspended'");
    await work();
    expect(await days(s)).toHaveLength(0);
  });

  it('a full batch comes back for the rest', async () => {
    const s = await side();
    await pg.query(
      `insert into platform.service_client_usage (tenant_id, service_client_id, day, measure, n, updated_at)
       select $1, $2, $3::date - g, 'requests', 1, $4 from generate_series(100, 99 + $5::int) g`,
      [s.tenant.tenantId, s.client.id, today(), clock.now(), CLIENT_USAGE_PURGE_BATCH + 3],
    );
    await arm(s);
    await work();
    expect(await days(s)).toHaveLength(3);
    clock.advance(CLIENT_USAGE_PURGE_SOON_MS + 1000);
    await work();
    expect(await days(s)).toHaveLength(0);
  });

  it('the real composition declares the kind', () => {
    expect(composeRuntime(t.db, clock).registry.get(CLIENT_USAGE_PURGE_KIND).deadLetterOwner).toBe(
      'platform_operations',
    );
  });
});
