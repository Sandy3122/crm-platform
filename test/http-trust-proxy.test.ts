// Which address is the client (isolation audit M5-07 H1). `CRM_HTTP_TRUST_PROXY_HOPS` is the number of balancers in
// front of the API; the socket peer is the nearest one and each further balancer appends to X-Forwarded-For. So with
// N hops the client is the entry the outermost balancer wrote (the N-th from the right, counting the socket peer as
// the first), never an entry further left that the client typed itself. Every per-source limit (sign-in, webhooks,
// the public hosted form) keys on this address. Synthetic addresses only (documentation ranges).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { type ApiHarness, startApi } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';

let t: TestDb;
const apis: Record<number, ApiHarness> = {};

beforeAll(async () => {
  t = await createTestDb();
  for (const hops of [0, 1, 2])
    apis[hops] = await startApi(t.db, new TestClock(), {
      ...(hops > 0 ? { trustProxyHops: hops } : {}),
      configure: (s) => s.app.get('/test-client-ip', async (req) => ({ ip: req.ip })),
    });
}, 60_000);
afterAll(async () => {
  // the server's shutdown closes the shared Database: every server stops before the clone goes
  for (const api of Object.values(apis)) await api.stop();
  await t?.dispose();
});

const ipOf = async (hops: number, xff?: string): Promise<string> => {
  const api = apis[hops] as ApiHarness;
  const res = await fetch(`${api.base}/test-client-ip`, {
    headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
  });
  return ((await res.json()) as { ip: string }).ip;
};

describe('the client address behind a known number of balancers', () => {
  it('no trusted hop: X-Forwarded-For is ignored, the socket peer is the client', async () => {
    expect(await ipOf(0)).toBe('127.0.0.1');
    expect(await ipOf(0, '203.0.113.9')).toBe('127.0.0.1');
    expect(await ipOf(0, '6.6.6.6, 203.0.113.9')).toBe('127.0.0.1');
  });

  it('one balancer: the entry it appended is the client; an entry the client wrote to the left is not', async () => {
    expect(await ipOf(1, '203.0.113.9')).toBe('203.0.113.9');
    expect(await ipOf(1, 'spoofed, 203.0.113.9')).toBe('203.0.113.9');
    expect(await ipOf(1, '6.6.6.6, 198.51.100.1, 203.0.113.9')).toBe('203.0.113.9');
    // no header: the balancer itself (here the test's socket peer)
    expect(await ipOf(1)).toBe('127.0.0.1');
  });

  it('two balancers: the outer balancer wrote the client, the inner one wrote the outer balancer', async () => {
    expect(await ipOf(2, '203.0.113.9, 10.0.0.7')).toBe('203.0.113.9');
    expect(await ipOf(2, 'spoofed, 203.0.113.9, 10.0.0.7')).toBe('203.0.113.9');
  });
});
