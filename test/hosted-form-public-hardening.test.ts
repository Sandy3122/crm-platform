// M5-07 after the isolation audit (MERGE AFTER FIXES): the public hosted-form route over HTTP on real PostgreSQL.
//   H1  the per-source bucket keys on the client the balancer saw: rotating the left-most X-Forwarded-For entry (the
//       one the client writes) does not give a fresh bucket;
//   M1  a per-source limit runs BEFORE the key is read: once a source is over it, its guesses (POST or preflight) cost
//       no router read and answer 429 with Retry-After and no CORS headers; another source is unaffected;
//   L4  a form disabled between the router read and the tenant transaction accepts nothing and answers like an
//       unknown key.
// The route is mounted with its own limiter and a Database whose router reads are counted. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { registerPublicFormRoutes } from '../src/modules/integration/hosted-form-public-route.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { Database } from '../src/platform/db/index.ts';
import { RateLimiter } from '../src/platform/http/rate-limit.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createHostedForm } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { type ApiHarness, type Captured, capture, stable, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { corsHeaders, goodBody, header, type Json, ORIGIN_A } from './support/hosted-form-rig.ts';

const PRE_AUTH = 4;
let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let routerReads = 0;
/** runs once, right after the next router read has finished (outside it) */
let afterNextRouterRead: (() => Promise<void>) | undefined;

beforeAll(async () => {
  t = await createTestDb();
  const clock = new TestClock('2026-11-26T10:00:00Z');
  const runtime = composeRuntime(t.db, clock);
  const real = t.db;
  const counted = new Proxy(real, {
    get(target, prop) {
      if (prop === 'withRouter')
        return async (...a: Parameters<Database['withRouter']>) => {
          routerReads += 1;
          const r = await target.withRouter(...a);
          const hook = afterNextRouterRead;
          afterNextRouterRead = undefined;
          await hook?.();
          return r;
        };
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as Database;
  const limiter = new RateLimiter(clock, {
    copies: 1,
    partnerPerMinute: 60,
    clientShare: 0.5,
    uiPerMinute: 600,
    preAuthPerMinute: PRE_AUTH,
  });
  api = await startApi(t.db, clock, {
    registry: runtime.registry,
    trustProxyHops: 1,
    configure: (s) =>
      registerPublicFormRoutes(s.app, {
        db: counted,
        log: createLogger({ clock }).with({ tenantId: 'platform', correlationId: 'hardening' }),
        clock,
        registry: runtime.registry,
        limiter,
        metrics: new MetricsRegistry(),
      }),
  });
  A = await makeTenant(t.db, 'Hardening A', 'AE');
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const path = (key: string) => `${api.base}/v1/public/forms/${encodeURIComponent(key)}/submissions`;
const send = (key: string, body: Json, xff: string, origin = ORIGIN_A): Promise<Captured> =>
  capture(path(key), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, 'x-forwarded-for': xff },
    body: JSON.stringify(body),
  });
const preflight = (key: string, xff: string): Promise<Captured> =>
  capture(path(key), {
    method: 'OPTIONS',
    headers: { origin: ORIGIN_A, 'access-control-request-method': 'POST', 'x-forwarded-for': xff },
  });
const makeForm = async (perSource: number) => {
  const key = `hard-${uuidv7()}`;
  const id = await t.db.withTenant(A.tenantId, (tx) =>
    createHostedForm(tx, {
      formKey: key,
      allowedOrigins: [ORIGIN_A],
      rateLimitPerMinute: 1_000,
      rateLimitPerSourcePerMinute: perSource,
    }),
  );
  return { id, key };
};
const inboxCount = () =>
  t.db.withTenant(A.tenantId, async (tx) =>
    Number(
      (
        await tx.db
          .selectFrom('inbound.inbox')
          .select((e) => e.fn.countAll().as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    ),
  );

describe('H1: the per-source bucket keys on the address the balancer saw', () => {
  it('rotating the left-most X-Forwarded-For entry does not reset the bucket', async () => {
    const form = await makeForm(2);
    // each source gets PRE_AUTH requests a minute before the key is read: this test stays under it
    const real = '198.51.100.70';
    expect((await send(form.key, goodBody(), `10.9.9.1, ${real}`)).status).toBe(202);
    expect((await send(form.key, goodBody(), `10.9.9.2, ${real}`)).status).toBe(202);
    const limited = await send(form.key, goodBody(), `10.9.9.3, ${real}`);
    expect(limited.status).toBe(429);
    // control: the next real client is its own sender
    expect((await send(form.key, goodBody(), `10.9.9.3, 198.51.100.71`)).status).toBe(202);
  });
});

describe('M1: a source over the pre-lookup limit costs no router read', () => {
  it('unknown-key guesses: after the limit, 429 with Retry-After and no CORS headers, and no router read', async () => {
    const src = '203.0.113.150';
    const guess = () => `guess-${uuidv7()}`;
    const first: Captured[] = [];
    for (let i = 0; i < PRE_AUTH; i += 1) first.push(await send(guess(), goodBody(), src));
    for (const r of first) expect(r.status).toBe(404);
    const reads = routerReads;
    const over = await send(guess(), goodBody(), src);
    const overPreflight = await preflight(guess(), src);
    for (const r of [over, overPreflight]) {
      expect(r.status).toBe(429);
      expect(JSON.parse(r.body).code).toBe('rate_limited');
      expect(Number(header(r, 'retry-after'))).toBeGreaterThanOrEqual(1);
      expect(corsHeaders(r)).toEqual([]);
    }
    expect(routerReads).toBe(reads);
    // another source still reaches the lookup (and gets the plain 404)
    const other = await send(guess(), goodBody(), '203.0.113.151');
    expect(other.status).toBe(404);
    expect(routerReads).toBe(reads + 1);
  });

  it('a preflight spends from the same pre-lookup bucket as a POST', async () => {
    const src = '203.0.113.160';
    for (let i = 0; i < PRE_AUTH; i += 1) await preflight(`guess-${uuidv7()}`, src);
    expect((await send(`guess-${uuidv7()}`, goodBody(), src)).status).toBe(429);
  });
});

describe('L4: a form disabled after the router read accepts nothing', () => {
  it('answers like an unknown key (no CORS headers) and stores nothing', async () => {
    const form = await makeForm(100);
    const src = '198.51.100.90';
    expect((await send(form.key, goodBody(), src)).status).toBe(202);
    const before = await inboxCount();
    afterNextRouterRead = () =>
      t.db.withTenant(A.tenantId, async (tx) => {
        await tx.db
          .updateTable('inbound.hosted_form')
          .set({ status: 'disabled' })
          .where('id', '=', form.id)
          .execute();
      });
    const raced = await send(form.key, goodBody(), src);
    expect(afterNextRouterRead).toBeUndefined();
    const unknown = await send(`guess-${uuidv7()}`, goodBody(), src);
    expect(raced.status).toBe(404);
    expect(corsHeaders(raced)).toEqual([]);
    expect(stable(raced)).toEqual(stable(unknown));
    expect(await inboxCount()).toBe(before);
  });
});
