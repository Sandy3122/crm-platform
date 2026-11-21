// S17-32: proof A10 hardening — the webhook route has a rate limit and an event cap, both applied before anything
// is stored and only to traffic whose signature verified (PADR-045, 022). Meta retries a refused batch; the lead
// sweep recovers leads, but nothing recovers a refused WhatsApp message, so the limit sits far above normal
// traffic (default 6000 a minute per source) and a trip logs `inbound.webhook_rate_limited`.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { MAX_EVENTS_PER_REQUEST } from '../../src/platform/http/routes/webhooks.ts';
import { connectRoute } from '../../src/platform/inbound/index.ts';
import { buildRuntime } from '../../src/platform/runtime/index.ts';
import { type ApiHarness, startApi } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const SECRET = 'test-app-secret-not-real';
const PAGE = 'page-limits-1';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
const harnesses: ApiHarness[] = [];

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Clinic Limits', 'AE');
  await t.db.withConnector(A.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', PAGE));
});
afterAll(async () => {
  for (const h of harnesses) await h.stop();
  await t?.dispose();
});

async function start(perMinute: number) {
  const logs: string[] = [];
  const clock = new TestClock();
  const api = await startApi(t.db, clock, {
    webhooks: { appSecret: SECRET },
    registry: buildRuntime(clock).registry,
    rateLimit: { webhookPerMinute: perMinute },
    logSink: (l) => logs.push(l),
  });
  harnesses.push(api);
  return { api, clock, logs };
}

const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
const post = (api: ApiHarness, body: string, signature = sign(body)) =>
  fetch(`${api.base}/webhooks/meta`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
    body,
  });
const leads = (ids: string[]) =>
  JSON.stringify({
    object: 'page',
    entry: [
      {
        id: PAGE,
        changes: ids.map((id) => ({ field: 'leadgen', value: { leadgen_id: id, page_id: PAGE } })),
      },
    ],
  });
const stored = (prefix: string) =>
  t.db.withTenant(A.tenantId, async (tx) =>
    Number(
      (
        await tx.db
          .selectFrom('inbound.inbox')
          .select((e) => e.fn.countAll().as('n'))
          .where('vendor_event_id', 'like', `${prefix}%`)
          .executeTakeFirstOrThrow()
      ).n,
    ),
  );

describe('A10 webhook rate limit', () => {
  it('answers 429 with Retry-After once the source is over its limit, and stores nothing for that request', async () => {
    const { api, logs } = await start(3);
    for (let i = 0; i < 3; i++) expect((await post(api, leads([`rl-a-${i}`]))).status).toBe(200);
    const over = await post(api, leads(['rl-a-over']));
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await stored('rl-a-')).toBe(3);
    expect(await stored('rl-a-over')).toBe(0);
    // the trip is an alert, with codes only
    const line = logs.find((l) => l.includes('inbound.webhook_rate_limited'));
    expect(line).toBeDefined();
    expect(line).not.toContain('rl-a-over');
  });

  it('refills over time: after a minute the same source is accepted again', async () => {
    const { api, clock } = await start(2);
    expect((await post(api, leads(['rl-b-1']))).status).toBe(200);
    expect((await post(api, leads(['rl-b-2']))).status).toBe(200);
    expect((await post(api, leads(['rl-b-3']))).status).toBe(429);
    clock.advance(60_000);
    expect((await post(api, leads(['rl-b-4']))).status).toBe(200);
    expect(await stored('rl-b-')).toBe(3);
  });

  it('unsigned or wrongly signed requests do not spend the limit: a stranger cannot lock Meta out', async () => {
    const { api } = await start(2);
    for (let i = 0; i < 20; i++) {
      expect((await post(api, leads([`rl-c-bad-${i}`]), 'sha256=00')).status).toBe(401);
    }
    expect((await post(api, leads(['rl-c-1']))).status).toBe(200);
    expect((await post(api, leads(['rl-c-2']))).status).toBe(200);
    expect(await stored('rl-c-')).toBe(2);
  });
});

describe('A10 webhook event cap', () => {
  it(`refuses a signed request with more than ${MAX_EVENTS_PER_REQUEST} events before storing any`, async () => {
    const { api } = await start(1000);
    const ids = Array.from({ length: MAX_EVENTS_PER_REQUEST + 1 }, (_, i) => `cap-big-${i}`);
    const res = await post(api, leads(ids));
    expect(res.status).toBe(400);
    expect(await stored('cap-big-')).toBe(0);
  });

  it('accepts a request exactly at the cap', async () => {
    const { api } = await start(1000);
    const ids = Array.from({ length: MAX_EVENTS_PER_REQUEST }, (_, i) => `cap-ok-${i}`);
    expect((await post(api, leads(ids))).status).toBe(200);
    expect(await stored('cap-ok-')).toBe(MAX_EVENTS_PER_REQUEST);
  });
});
