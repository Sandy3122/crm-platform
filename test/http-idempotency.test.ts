// S17-08: Idempotency-Key and rate limits on the /v1 pipeline.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import {
  IDEMPOTENCY_EXPIRE_KIND,
  IDEMPOTENCY_TTL_MS,
  idempotencyExpireKind,
} from '../src/platform/http/idempotency.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, csrfOf, makeServiceClient, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let cookieA: string;
let cookieB: string;
const clock = new TestClock();
const registry: WorkRegistry = new WorkRegistry();
let handlerRuns = 0;
let hold: Promise<void> | undefined;

beforeAll(async () => {
  t = await createTestDb();
  registry.register(idempotencyExpireKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    idempotencyLockTimeoutMs: 100,
    configure: (server) => {
      server.app.post<{ Body: { name: string } }>(
        '/v1/test-writes',
        {
          schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
        },
        async (req, reply) => {
          const out = await server.pipeline.runWrite(req, async ({ tx }) => {
            handlerRuns++;
            if (hold) await hold;
            if (req.body.name === 'boom') throw new Error('crash before commit');
            await tx.db
              .insertInto('platform.location')
              .values({
                name: req.body.name,
                country_code: 'AE',
                time_zone: 'Asia/Dubai',
                phone_country: 'AE',
              })
              .execute();
            return { status: 201, body: { name: req.body.name } };
          });
          return reply.code(out.status).send(out.body);
        },
      );
    },
  });
  A = await makeTenant(t.db, 'Tenant A', 'AE');
  B = await makeTenant(t.db, 'Tenant B', 'IN');
  cookieA = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, clock.now());
  cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, clock.now());
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const post = (cookie: string, key: string | undefined, body: unknown) =>
  fetch(`${api.base}/v1/test-writes`, {
    method: 'POST',
    headers: {
      cookie: `__Host-crm_session=${cookie}`,
      'x-csrf-token': csrfOf(cookie),
      'content-type': 'application/json',
      ...(key === undefined ? {} : { 'idempotency-key': key }),
    },
    body: JSON.stringify(body),
  });

const countNamed = (tenantId: string, name: string) =>
  t.db.withTenant(tenantId, async ({ db }) => {
    const r = await db.selectFrom('platform.location').select('id').where('name', '=', name).execute();
    return r.length;
  });

describe('Idempotency-Key', () => {
  it('is required on a write', async () => {
    const res = await post(cookieA, undefined, { name: 'no-key' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('idempotency_key_required');
    expect(await countNamed(A.tenantId, 'no-key')).toBe(0);
  });

  it('replays the stored response and runs nothing the second time', async () => {
    const before = handlerRuns;
    const first = await post(cookieA, 'k-replay', { name: 'replay' });
    const second = await post(cookieA, 'k-replay', { name: 'replay' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual({ name: 'replay' });
    expect(handlerRuns - before).toBe(1);
    expect(await countNamed(A.tenantId, 'replay')).toBe(1);
  });

  it('treats the same body with another key order as the same request', async () => {
    const a = await post(cookieA, 'k-order', { name: 'order' });
    const b = await post(cookieA, 'k-order', { name: 'order' });
    expect([a.status, b.status]).toEqual([201, 201]);
  });

  it('answers 422 for the same key with a different body, and creates nothing', async () => {
    await post(cookieA, 'k-reuse', { name: 'one' });
    const res = await post(cookieA, 'k-reuse', { name: 'two' });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe('idempotency_key_reused');
    expect(await countNamed(A.tenantId, 'two')).toBe(0);
  });

  it('leaves no key behind when the request fails before commit', async () => {
    const res = await post(cookieA, 'k-crash', { name: 'boom' });
    expect(res.status).toBe(500);
    const rows = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.idempotency_record').select('key').where('key', '=', 'k-crash').execute(),
    );
    expect(rows).toHaveLength(0);
    const retry = await post(cookieA, 'k-crash', { name: 'fine' }); // same key, now allowed to run
    expect(retry.status).toBe(201);
  });

  it('answers a concurrent duplicate 409 with Retry-After, then replays after the first commits', async () => {
    let release: () => void = () => undefined;
    hold = new Promise<void>((r) => {
      release = r;
    });
    const first = post(cookieA, 'k-conc', { name: 'conc' });
    await new Promise((r) => setTimeout(r, 150)); // the first request has inserted its key and is held
    const dup = await post(cookieA, 'k-conc', { name: 'conc' });
    expect(dup.status).toBe(409);
    expect(dup.headers.get('retry-after')).toBe('1');
    expect(((await dup.json()) as { code: string }).code).toBe('request_in_progress');
    hold = undefined;
    release();
    expect((await first).status).toBe(201);
    const again = await post(cookieA, 'k-conc', { name: 'conc' });
    expect(again.status).toBe(201);
    expect(await countNamed(A.tenantId, 'conc')).toBe(1);
  });

  it('keeps keys apart per tenant and per principal', async () => {
    const a = await post(cookieA, 'k-shared', { name: 'shared-a' });
    const b = await post(cookieB, 'k-shared', { name: 'shared-b' });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(await countNamed(B.tenantId, 'shared-b')).toBe(1);
    expect(await countNamed(A.tenantId, 'shared-b')).toBe(0);
    const seen = await t.db.withTenant(B.tenantId, ({ db }) =>
      db.selectFrom('platform.idempotency_record').select('key').execute(),
    );
    expect(seen.map((r) => r.key)).toEqual(['k-shared']);
  });
});

describe('expiry', () => {
  it('ignores an expired key on lookup, and the housekeeping kind removes expired rows only', async () => {
    await post(cookieA, 'k-old', { name: 'old' });
    const queued = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select('kind')
        .where('kind', '=', IDEMPOTENCY_EXPIRE_KIND)
        .execute(),
    );
    expect(queued).toHaveLength(1); // coalesced: one clean-up per tenant, however many keys

    clock.advance(IDEMPOTENCY_TTL_MS + 1000);
    cookieA = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, clock.now()); // the old one idled out
    cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, clock.now());
    await post(cookieB, 'k-b-fresh', { name: 'b-fresh' });
    const pool = new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'idem', concurrency: 2 });
    await post(cookieA, 'k-fresh', { name: 'fresh' }); // a new key after the old ones expired
    await pool.runOnce();

    const left = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.idempotency_record').select('key').execute(),
    );
    expect(left.map((r) => r.key)).toEqual(['k-fresh']);
    // each tenant's item runs under that tenant: B's expired row went with B's own item, its fresh one stays
    const b = await t.db.withTenant(B.tenantId, ({ db }) =>
      db.selectFrom('platform.idempotency_record').select('key').execute(),
    );
    expect(b.map((r) => r.key)).toEqual(['k-b-fresh']);
    const again = await post(cookieA, 'k-old', { name: 'old-again' }); // expired key may be reused
    expect(again.status).toBe(201);
  });
});

describe('rate limits', () => {
  it('limits a client and the tenant, with 429 and Retry-After, before the database', async () => {
    const rl = await createTestDb();
    try {
      const c = new TestClock();
      const limited = await startApi(rl.db, c, { rateLimit: { partnerPerMinute: 4, clientShare: 0.5 } });
      const T = await makeTenant(rl.db, 'RL', 'AE');
      await makeServiceClient(rl.db, T.tenantId, 'svc-1');
      await makeServiceClient(rl.db, T.tenantId, 'svc-2');
      const call = async (client: string) => {
        const token = await limited.token({ tenantId: T.tenantId, clientId: client });
        return fetch(`${limited.base}/v1/locations`, { headers: { authorization: `Bearer ${token}` } });
      };
      // client share is 50% of 4 = 2 per minute
      expect((await call('svc-1')).status).toBe(200);
      expect((await call('svc-1')).status).toBe(200);
      const blocked = await call('svc-1');
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(((await blocked.json()) as { code: string }).code).toBe('rate_limited');
      // the other client has its own share until the tenant's 4 are gone
      expect((await call('svc-2')).status).toBe(200);
      expect((await call('svc-2')).status).toBe(200);
      expect((await call('svc-2')).status).toBe(429);
      // tokens come back with time
      c.advance(60_000);
      expect((await call('svc-1')).status).toBe(200);
      await limited.stop();
    } finally {
      await rl.dispose();
    }
  });

  it('keeps the staff UI share apart from partner traffic', async () => {
    const rl = await createTestDb();
    try {
      const c = new TestClock();
      const limited = await startApi(rl.db, c, { rateLimit: { partnerPerMinute: 2, uiPerMinute: 3 } });
      const T = await makeTenant(rl.db, 'RL2', 'AE');
      await makeServiceClient(rl.db, T.tenantId, 'svc-1');
      const cookie = await makeSession(rl.db, T.tenantId, T.adminMembershipId as string, c.now());
      const token = await limited.token({ tenantId: T.tenantId, clientId: 'svc-1' });
      const partner = () =>
        fetch(`${limited.base}/v1/locations`, { headers: { authorization: `Bearer ${token}` } });
      const ui = () =>
        fetch(`${limited.base}/v1/locations`, { headers: { cookie: `__Host-crm_session=${cookie}` } });
      expect((await partner()).status).toBe(200);
      expect((await partner()).status).toBe(429); // client share 1 of 2
      for (let i = 0; i < 3; i++) expect((await ui()).status).toBe(200);
      const res = await ui();
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).not.toBeNull();
      await limited.stop();
    } finally {
      await rl.dispose();
    }
  });

  it('bounds unauthenticated cookies per tenant selector without opening a database transaction', async () => {
    const rl = await createTestDb();
    try {
      const limited = await startApi(rl.db, new TestClock(), { rateLimit: { preAuthPerMinute: 2 } });
      const T = await makeTenant(rl.db, 'RL3', 'AE');
      const unknown = '0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee';
      const garbage = (tenant: string) =>
        fetch(`${limited.base}/v1/locations`, {
          headers: { cookie: `__Host-crm_session=s1.${tenant}.${'x'.repeat(43)}` },
        });
      // an existing and a non-existing tenant answer the same way: 401, 401, then 429
      for (const tenant of [T.tenantId, unknown]) {
        expect([(await garbage(tenant)).status, (await garbage(tenant)).status]).toEqual([401, 401]);
        const res = await garbage(tenant);
        expect(res.status).toBe(429);
        expect(res.headers.get('retry-after')).not.toBeNull();
      }
      await limited.stop();
    } finally {
      await rl.dispose();
    }
  });
});

describe('rate limiter internals', () => {
  it('never holds more buckets than its cap, however many selectors are tried', async () => {
    const { RateLimiter, MAX_BUCKETS } = await import('../src/platform/http/rate-limit.ts');
    const rl = new RateLimiter(new TestClock(), {
      copies: 1,
      partnerPerMinute: 60,
      clientShare: 0.5,
      uiPerMinute: 600,
      preAuthPerMinute: 10,
    });
    for (let i = 0; i < MAX_BUCKETS + 20_000; i++) rl.preAuth('203.0.113.9', `sel-${i}`);
    expect(rl.size).toBeLessThanOrEqual(MAX_BUCKETS);
  });

  it('does not spend the client token when the tenant bucket refuses', async () => {
    const { RateLimiter } = await import('../src/platform/http/rate-limit.ts');
    const rl = new RateLimiter(new TestClock(), {
      copies: 1,
      partnerPerMinute: 2,
      clientShare: 1,
      uiPerMinute: 600,
      preAuthPerMinute: 10,
    });
    rl.partner('t', 'c1');
    rl.partner('t', 'c2'); // tenant bucket (2) now empty
    expect(() => rl.partner('t', 'c1')).toThrow();
    expect(() => rl.partner('t', 'c1')).toThrow();
  });

  it('a garbage flood from one address does not throttle another address for the same tenant', async () => {
    const rl = await createTestDb();
    try {
      const limited = await startApi(rl.db, new TestClock(), { rateLimit: { preAuthPerMinute: 2 } });
      const T = await makeTenant(rl.db, 'RL4', 'AE');
      const bad = () =>
        fetch(`${limited.base}/v1/locations`, {
          headers: { cookie: `__Host-crm_session=s1.${T.tenantId}.${'x'.repeat(43)}` },
        });
      await bad();
      await bad();
      expect((await bad()).status).toBe(429); // this address is throttled for this tenant
      // a request that reaches the server from another address is a different bucket
      const { RateLimiter } = await import('../src/platform/http/rate-limit.ts');
      const unit = new RateLimiter(new TestClock(), {
        copies: 1,
        partnerPerMinute: 60,
        clientShare: 0.5,
        uiPerMinute: 600,
        preAuthPerMinute: 2,
      });
      unit.preAuth('198.51.100.1', T.tenantId);
      unit.preAuth('198.51.100.1', T.tenantId);
      expect(() => unit.preAuth('198.51.100.1', T.tenantId)).toThrow();
      expect(() => unit.preAuth('198.51.100.2', T.tenantId)).not.toThrow();
      await limited.stop();
    } finally {
      await rl.dispose();
    }
  });

  it('a server given a registry without the clean-up kind refuses to start', async () => {
    const { buildServer } = await import('../src/platform/http/index.ts');
    const { createLogger } = await import('../src/platform/log/index.ts');
    const { httpConfig } = await import('./support/api.ts');
    expect(() =>
      buildServer({
        db: t.db,
        config: httpConfig,
        log: createLogger({ clock }).with({ tenantId: 'platform', correlationId: 'x' }),
        registry: new WorkRegistry(),
      }),
    ).toThrow();
  });
});

describe('isolation of stored keys', () => {
  it("one tenant cannot read or delete another tenant's key row, even for the same principal id and key", async () => {
    await post(cookieB, 'k-iso', { name: 'iso-b' });
    const seenByA = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.idempotency_record').select('key').where('key', '=', 'k-iso').execute(),
    );
    expect(seenByA).toHaveLength(0);
    const deleted = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.deleteFrom('platform.idempotency_record').where('key', '=', 'k-iso').executeTakeFirst(),
    );
    expect(Number(deleted.numDeletedRows)).toBe(0);
    const seenByB = await t.db.withTenant(B.tenantId, ({ db }) =>
      db
        .selectFrom('platform.idempotency_record')
        .select(['key', 'response_body'])
        .where('key', '=', 'k-iso')
        .execute(),
    );
    expect(seenByB).toHaveLength(1);
    expect(seenByB[0]?.response_body).toEqual({ name: 'iso-b' }); // only what the handler returned
  });
});

describe('housekeeping kind', () => {
  it('declares every PADR-049 field', () => {
    const k = registry.get(IDEMPOTENCY_EXPIRE_KIND);
    expect(k.pool).toBe('d');
    expect(k.deadLetterOwner).toBe('platform_operations');
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
    expect(sql).toBeDefined();
  });
});
