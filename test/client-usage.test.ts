// M12-16: the usage counts of service clients: what is counted, the bounds, and that a lost write never reaches a call.
// The port is a fake here; the table behind it has its own tests.
import type { FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { ClientUsage, USAGE_ROWS_PER_WRITE, type UsageRow } from '../src/platform/http/client-usage.ts';
import { type ApiHarness, makeServiceClient, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Write = { tenantId: string; rows: UsageRow[] };

function rig(opts: { maxClientDays?: number } = {}) {
  const writes: Write[] = [];
  const lines: { code: string; fields: unknown }[] = [];
  const state: { fail: boolean; hang?: Promise<void>; failFor?: string; code?: string } = { fail: false };
  const tried: string[] = [];
  const clock = new TestClock();
  const say = (code: string, fields?: unknown) => void lines.push({ code, fields });
  const usage = new ClientUsage(
    {
      clock,
      log: { debug: say, info: say, warn: say, error: say },
      port: {
        add: async (tenantId, rows) => {
          await state.hang;
          tried.push(tenantId);
          if (state.fail || state.failFor === tenantId)
            throw Object.assign(new Error('synthetic'), { code: state.code ?? '57014' });
          writes.push({ tenantId, rows: [...rows] });
        },
      },
    },
    opts,
  );
  const call = (tenantId: string, clientId: string, problemCode?: string, deprecated = false) => {
    const req = {} as FastifyRequest;
    usage.begin(req, tenantId, clientId);
    usage.finish(req, { problemCode: () => problemCode, deprecated });
    usage.finish(req, { problemCode: () => problemCode, deprecated }); // the hook ran twice: still one call
  };
  const total = (measure: string) =>
    writes.flatMap((w) => w.rows).reduce((n, r) => (r.measure === measure ? n + r.count : n), 0);
  return { usage, clock, writes, tried, lines, state, call, total };
}

describe('the counter', () => {
  it('adds up per tenant, client, day and code; a code outside the contract list is not kept', async () => {
    const r = rig();
    const day = r.clock.now().toISOString().slice(0, 10);
    r.call('t1', 'c1');
    r.call('t1', 'c1', 'rate_limited', true);
    r.call('t1', 'c1', 'made_up_by_someone');
    r.call('t1', 'c1', 'toString');
    r.call('t2', 'c1');
    await r.usage.flush();
    expect(r.writes).toEqual([
      {
        tenantId: 't1',
        rows: [
          { clientId: 'c1', day, measure: 'deprecated_calls', count: 1 },
          { clientId: 'c1', day, measure: 'error.rate_limited', count: 1 },
          { clientId: 'c1', day, measure: 'requests', count: 4 },
        ],
      },
      { tenantId: 't2', rows: [{ clientId: 'c1', day, measure: 'requests', count: 1 }] },
    ]);
    await r.usage.flush();
    expect(r.writes).toHaveLength(2); // nothing is written twice
  });

  it('a failed write is kept and written later, with the calls made meanwhile; it is logged by code only', async () => {
    const r = rig();
    r.call('t1', 'c1');
    r.state.fail = true;
    await r.usage.flush();
    r.call('t1', 'c1');
    r.state.fail = false;
    await r.usage.flush();
    expect(r.total('requests')).toBe(2);
    expect(r.lines).toEqual([
      { code: 'client_usage.write_failed', fields: { count: 1, error_code: '57014' } },
    ]);
  });

  it('a write that hangs holds no call back: calls are counted meanwhile and written after it', async () => {
    const r = rig();
    let release = () => {};
    r.state.hang = new Promise((resolve) => {
      release = resolve;
    });
    r.call('t1', 'c1');
    const writing = r.usage.flush();
    r.call('t1', 'c1'); // returns at once: counting never waits for a write
    expect(r.usage.size).toBe(1);
    expect(r.usage.flush()).toBe(writing); // and a second write never starts beside it
    release();
    await writing;
    await r.usage.flush();
    expect(r.total('requests')).toBe(2);
  });

  it.each(['57014', '55P03'])(
    'a write that waited too long (%s) ends the round; nothing is lost, and one blocked tenant does not hold up the others',
    async (code) => {
      const r = rig();
      Object.assign(r.state, { failFor: 't1', code });
      for (const tenant of ['t1', 't2', 't3']) r.call(tenant, 'c1');
      await r.usage.flush();
      expect(r.tried).toEqual(['t1']); // not one wait per tenant
      await r.usage.flush();
      expect(r.tried.slice(1)).toEqual(['t2', 't3', 't1']);
      r.state.failFor = 'none';
      await r.usage.flush();
      expect(r.total('requests')).toBe(3);
    },
  );

  it('another error of one tenant does not end the round', async () => {
    const r = rig();
    Object.assign(r.state, { failFor: 't1', code: '23514' });
    for (const tenant of ['t1', 't2']) r.call(tenant, 'c1');
    await r.usage.flush();
    expect(r.tried).toEqual(['t1', 't2']);
    expect(r.total('requests')).toBe(1);
  });

  it('memory is bounded: a new client above the cap is dropped and said, and old counts that never write are given up', async () => {
    const r = rig({ maxClientDays: 2 });
    for (const c of ['c1', 'c2', 'c3', 'c1']) r.call('t1', c);
    expect(r.usage.size).toBe(2);
    r.state.fail = true;
    await r.usage.flush();
    expect(r.usage.size).toBe(2);
    expect(r.lines.at(-1)).toEqual({ code: 'client_usage.counts_dropped', fields: { count: 1 } });
    r.clock.advance(3 * 86_400_000);
    await r.usage.flush();
    expect(r.usage.size).toBe(0);
  });

  it('writes in batches of a fixed size', async () => {
    const r = rig();
    for (let i = 0; i < USAGE_ROWS_PER_WRITE + 1; i++) r.call('t1', `c${i}`);
    await r.usage.flush();
    expect(r.writes.map((w) => w.rows.length)).toEqual([USAGE_ROWS_PER_WRITE, 1]);
  });

  it('stopping writes what is left, and does not wait for ever for a write that hangs', async () => {
    const r = rig();
    r.call('t1', 'c1');
    await r.usage.stop();
    expect(r.total('requests')).toBe(1);
    r.call('t1', 'c1');
    r.state.hang = new Promise(() => undefined);
    await r.usage.stop(20);
    expect(r.total('requests')).toBe(1);
  });
});

describe('through the API', () => {
  let t: TestDb;
  let api: ApiHarness;
  let tenant: Awaited<ReturnType<typeof makeTenant>>;
  const rows: (UsageRow & { tenantId: string })[] = [];
  beforeAll(async () => {
    t = await createTestDb();
    api = await startApi(t.db, undefined, {
      rateLimit: { partnerPerMinute: 12, clientShare: 0.5 },
      deprecations: [
        {
          operations: ['GET /v1/changes'],
          deprecatedOn: '2027-01-01',
          sunsetOn: '2028-01-01',
          link: 'https://docs.example.invalid/',
        },
      ],
      clientUsage: {
        add: async (tenantId, batch) => {
          rows.push(...batch.map((r) => ({ ...r, tenantId })));
        },
      },
      configure: ({ app, pipeline }) => {
        app.post('/v1/test/write', async (req, reply) => {
          const r = await pipeline.runWrite(req, async () => ({ status: 201, body: { ok: true } }));
          return reply.code(r.status).send(r.body);
        });
      },
    });
    tenant = await makeTenant(t.db, 'Usage tenant');
    await makeServiceClient(t.db, tenant.tenantId, 'svc-usage', ['locations.view']);
  });
  afterAll(async () => {
    await api?.stop();
    await t?.dispose();
  });

  it('counts a client its calls, replays, refusals, 429s and deprecated calls, stores no path or id, and nothing for staff', async () => {
    const token = await api.token({ tenantId: tenant.tenantId, clientId: 'svc-usage' });
    const auth = { authorization: `Bearer ${token}` };
    const secretId = '0198c0de-0000-7000-8000-00000000abcd';
    const write = { method: 'POST', headers: { ...auth, 'idempotency-key': 'k-1' } };
    const statuses: number[] = [];
    for (const [path, init] of [
      ['/v1/test/write', write],
      ['/v1/test/write', write],
      [`/v1/locations/${secretId}?cursor=${secretId}`, { headers: auth }],
      ['/v1/changes', { headers: auth }],
      ['/v1/locations', { headers: { ...auth, 'x-tenant-id': secretId } }],
      ['/v1/locations', { headers: auth }],
      ['/v1/locations', { headers: auth }], // the client's share is 6 a minute
    ] as [string, RequestInit][])
      statuses.push((await fetch(`${api.base}${path}`, init)).status);
    expect(statuses).toEqual([201, 201, 404, 403, 400, 200, 429]);
    const cookie = await makeSession(
      t.db,
      tenant.tenantId,
      tenant.adminMembershipId as string,
      api.clock.now(),
    );
    expect((await fetch(`${api.base}/v1/locations`, withSession(cookie))).status).toBe(200);

    await api.stop(); // the last write happens at the stop
    expect(Object.fromEntries(rows.map((r) => [r.measure, r.count]))).toEqual({
      requests: 7,
      idempotency_replays: 1,
      deprecated_calls: 1,
      'error.not_found': 1,
      'error.forbidden': 1,
      'error.tenant_mismatch': 1,
      'error.rate_limited': 1,
    });
    expect(new Set(rows.map((r) => `${r.tenantId} ${r.clientId}`))).toEqual(
      new Set([`${tenant.tenantId} svc-usage`]),
    );
    expect(JSON.stringify(rows)).not.toMatch(/abcd|\/v1|cursor/);
  });
});
