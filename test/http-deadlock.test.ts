// Deadlock and serialization failure (M3-01, M2 gap 12): PostgreSQL aborts one of two deadlocked transactions with
// 40P01 (and a serializable conflict with 40001). The request pipeline answers that one 503 `database_unavailable`
// with Retry-After instead of a 500: the whole transaction rolled back (an Idempotency-Key row too), so the client may
// simply retry. The deadlock here is real: two requests take two advisory locks in opposite order.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { isRetryableConflict, sql } from '../src/platform/db/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let api: ApiHarness;
let cookie: string;
const logLines: string[] = [];

/** Both requests hold their first lock before either asks for the second: the deadlock is certain, not lucky. */
let arrived = 0;
let release: () => void = () => undefined;
let bothHoldFirst = new Promise<void>((r) => {
  release = r;
});
const resetBarrier = () => {
  arrived = 0;
  bothHoldFirst = new Promise<void>((r) => {
    release = r;
  });
};

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, new TestClock('2026-11-14T08:00:00Z'), {
    logSink: (line) => logLines.push(line),
    configure: (server) => {
      server.app.get<{ Params: { first: string; second: string } }>(
        '/v1/test-deadlock/:first/:second',
        async (req) =>
          server.pipeline.run(req, async (p) => {
            await sql`select pg_advisory_xact_lock(${Number(req.params.first)})`.execute(p.tx.db);
            if (++arrived === 2) release();
            await bothHoldFirst;
            await sql`select pg_advisory_xact_lock(${Number(req.params.second)})`.execute(p.tx.db);
            return { ok: true };
          }),
      );
    },
  });
  const A = await makeTenant(t.db, 'Deadlock A', 'AE');
  cookie = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now());
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('isRetryableConflict', () => {
  it('is true for 40P01 and 40001 only', () => {
    expect(isRetryableConflict(Object.assign(new Error('deadlock detected'), { code: '40P01' }))).toBe(true);
    expect(isRetryableConflict(Object.assign(new Error('could not serialize'), { code: '40001' }))).toBe(
      true,
    );
    for (const code of ['23505', '57014', '40002', undefined])
      expect(isRetryableConflict(Object.assign(new Error('x'), { code }))).toBe(false);
    expect(isRetryableConflict(null)).toBe(false);
    expect(isRetryableConflict('40P01')).toBe(false);
  });
});

describe('a forced deadlock', () => {
  it('answers one request 200 and the other 503 database_unavailable with Retry-After (repeated)', async () => {
    for (let round = 0; round < 3; round++) {
      resetBarrier();
      const k1 = 7100 + round * 2;
      const k2 = k1 + 1;
      const [x, y] = await Promise.all([
        fetch(`${api.base}/v1/test-deadlock/${k1}/${k2}`, withSession(cookie)),
        fetch(`${api.base}/v1/test-deadlock/${k2}/${k1}`, withSession(cookie)),
      ]);
      const statuses = [x.status, y.status].sort();
      expect(statuses).toEqual([200, 503]);
      const loser = x.status === 503 ? x : y;
      expect(loser.headers.get('retry-after')).toBe('1');
      expect(loser.headers.get('content-type')).toContain('application/problem+json');
      const body = await loser.json();
      expect(body).toMatchObject({ code: 'database_unavailable', status: 503 });
      expect(JSON.stringify(body)).not.toMatch(/deadlock|advisory|lock/i); // no database internals
    }
    const lines = logLines.filter((l) => l.includes('http.retryable_conflict'));
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const l of lines) expect(l).not.toMatch(/deadlock detected|Process \d+/);
    expect(logLines.some((l) => l.includes('http.unhandled_error'))).toBe(false);
  }, 30_000);
});
