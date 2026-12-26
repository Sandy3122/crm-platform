// M17-16/17 (05f section 49 point 4): two guards of a read-only operator view session (support view or founder look) that
// hold whatever a route does, so no hand-kept list is the only defence:
//   - downloads: any answer to a hand-off cookie on /v1 that is a file (Content-Disposition attachment, a successful body that
//     is not JSON) or points to a pre-signed address becomes 403 operator_read_only, and the file is not sent; a staff
//     session gets it as before;
//   - the business's transaction of a view session is READ ONLY: a handler that writes on a read is refused by the database
//     and answered 403 operator_read_only, and nothing is written.
// Synthetic data only.
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import {
  createPipeline,
  csrfToken,
  type OperatorViewGate,
  refuseOperatorViewDownloads,
} from '../src/platform/http/auth.ts';
import { PROBLEM_CONTENT_TYPE, PROBLEMS, ProblemError, problemBody } from '../src/platform/http/problems.ts';
import { RateLimiter } from '../src/platform/http/rate-limit.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-12-26T09:00:00Z');
const SECRET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'; // 43 letters, made up
const viewCookie = (tenantId: string) => `__Host-crm_session=h1.${tenantId}.${SECRET}`;

function withProblems(app: FastifyInstance) {
  app.setErrorHandler(async (err, _req, reply) => {
    if (err instanceof ProblemError)
      return reply.code(PROBLEMS[err.code].status).type(PROBLEM_CONTENT_TYPE).send(problemBody(err.code));
    throw err;
  });
}

describe('a view session takes no file away', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    app.addHook('onSend', async (req, reply, payload) => refuseOperatorViewDownloads(req, reply, payload));
    app.get('/v1/m1717/attachment', async (_req, reply) =>
      reply.header('content-disposition', 'attachment; filename="a.csv"').type('text/csv').send('a,b\n1,2\n'),
    );
    app.get('/v1/m1717/csv', async (_req, reply) => reply.type('text/csv').send('a,b\n'));
    app.get('/v1/m1717/json', async () => ({ ok: true }));
    app.get('/v1/m1717/signed', async (_req, reply) =>
      reply.redirect('https://files.example.invalid/x?X-Amz-Signature=abcdef', 302),
    );
    await app.ready();
  });
  afterAll(async () => app?.close());

  it('refuses every file to a hand-off cookie, by what the answer is (no route list); a staff session is not touched', async () => {
    const tenant = uuidv7();
    for (const url of ['/v1/m1717/attachment', '/v1/m1717/csv', '/v1/m1717/signed']) {
      const res = await app.inject({ method: 'GET', url, headers: { cookie: viewCookie(tenant) } });
      expect(res.statusCode, url).toBe(403);
      expect(res.json().code, url).toBe('operator_read_only');
      expect(res.headers['content-disposition'], url).toBeUndefined();
      expect(res.headers.location, url).toBeUndefined();
      expect(res.body, url).not.toContain('a,b');
    }
    const json = await app.inject({
      method: 'GET',
      url: '/v1/m1717/json',
      headers: { cookie: viewCookie(tenant) },
    });
    expect(json.statusCode).toBe(200);
    const staff = await app.inject({
      method: 'GET',
      url: '/v1/m1717/attachment',
      headers: { cookie: `__Host-crm_session=s1.${tenant}.${SECRET}` },
    });
    expect(staff.statusCode).toBe(200);
    expect(staff.headers['content-disposition']).toContain('attachment');
  });
});

describe("a view session's business transaction is read only", () => {
  let t: TestDb;
  let app: FastifyInstance;
  let tenantId = '';
  beforeAll(async () => {
    t = await createTestDb();
    tenantId = (await makeTenant(t.db, 'Guardco Studio', 'AE')).tenantId;
    // a look admitted by the gate (the real gate is tested in ops-founder-look.test.ts): the pipeline after it is the real one
    const views: OperatorViewGate = {
      admit: async () => ({
        handoffId: uuidv7(),
        membershipId: null,
        kind: 'look',
        lookId: uuidv7(),
        grantId: null,
        lookEndsAt: new Date(clock.now().getTime() + 3_600_000),
        createdAt: clock.now(),
      }),
    };
    const pipeline = createPipeline({
      db: t.db,
      clock,
      limiter: new RateLimiter(clock, {
        copies: 1,
        partnerPerMinute: 1e6,
        clientShare: 1,
        uiPerMinute: 1e6,
        preAuthPerMinute: 1e6,
      }),
      idempotencyLockTimeoutMs: 1000,
      views,
    });
    app = Fastify();
    withProblems(app);
    app.get('/v1/m1717/reads', async (req) =>
      pipeline.run(req, async ({ tx }) => {
        const r = await sql<{ n: number }>`select count(*)::int as n from iam.membership`.execute(tx.db);
        return { n: r.rows[0]?.n };
      }),
    );
    // a read route whose handler writes (as a first-use setup would)
    app.get('/v1/m1717/writes-on-read', async (req) =>
      pipeline.run(req, async ({ tx }) => {
        await sql`update iam.membership set status = status`.execute(tx.db);
        return { wrote: true };
      }),
    );
    await app.ready();
  }, 180_000);
  afterAll(async () => {
    await app?.close();
    await t?.dispose();
  });

  it('a read runs; a write inside a read is refused by the database and answered 403 operator_read_only', async () => {
    const headers = { cookie: viewCookie(tenantId), 'x-csrf-token': csrfToken(SECRET) };
    const read = await app.inject({ method: 'GET', url: '/v1/m1717/reads', headers });
    expect(read.statusCode, read.body).toBe(200);
    const xid = Number(
      (await (await t.raw('postgres')).query('select (txid_current() % 4294967296)::bigint as x')).rows[0].x,
    );
    const write = await app.inject({ method: 'GET', url: '/v1/m1717/writes-on-read', headers });
    expect(write.statusCode, write.body).toBe(403);
    expect(write.json().code).toBe('operator_read_only');
    const changed = await (await t.raw('postgres')).query(
      'select count(*)::int n from iam.membership where tenant_id = $1 and xmin::text::bigint >= $2',
      [tenantId, xid],
    );
    expect(changed.rows[0].n).toBe(0);
  });
});
