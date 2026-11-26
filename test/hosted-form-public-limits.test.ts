// M5-07 the public hosted-form route: rate limits (A10 (g): an over-limit source is refused and stores nothing) and the
// two review conditions on the limiter: IPv6 sources are keyed by their /64, and a flood of new sources cannot evict a
// per-form bucket. Written from the task's criteria before the code.
//
//   * the limits come from THE FORM's own settings (per form per minute, per source per minute), never from a default;
//   * the 429 carries Retry-After and stores nothing; one limited source does not limit another; buckets refill with
//     the platform clock;
//   * a flood of many new source addresses does not evict the per-form bucket (the form limit still holds);
//   * two addresses in one IPv6 /64 share a bucket, two /64s do not; IPv4 addresses are keyed whole;
//   * a limiter that throws (a missing setting fails closed) never lets a submission through.
// The source address is `req.ip`; the tests set it with X-Forwarded-For behind one trusted hop (as identity-signin does).
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { MAX_BUCKETS, RateLimiter } from '../src/platform/http/rate-limit.ts';
import { stable } from './support/api.ts';
import { goodBody, header, ORIGIN_A, type Rig, startRig } from './support/hosted-form-rig.ts';

const cfg = { copies: 1, partnerPerMinute: 60, clientShare: 0.5, uiPerMinute: 600, preAuthPerMinute: 6_000 };

describe('the limiter keeps per-form buckets when a flood of new sources arrives', () => {
  it('a flood of many new source addresses does not evict the form bucket: the form limit still holds', () => {
    const clock = new TestClock('2026-11-26T10:00:00Z');
    const limiter = new RateLimiter(clock, cfg);
    // the form allows 2 a minute; two sources spend it
    limiter.hostedForm('form-x', 2, '198.51.100.1', 10);
    limiter.hostedForm('form-x', 2, '198.51.100.2', 10);
    expect(() => limiter.hostedForm('form-x', 2, '198.51.100.3', 10)).toThrow();
    // the flood: more new keys than the limiter's cap, with no time passing (nothing is old enough to sweep)
    for (let i = 0; i < MAX_BUCKETS + 10_000; i += 1)
      limiter.hostedForm('flood-form', 1_000_000_000, `src-${i}`, 1_000_000_000);
    // a bucket the flood evicted would start full again and let this through
    expect(() => limiter.hostedForm('form-x', 2, '198.51.100.4', 10)).toThrow();
    // control: another form is unaffected, so the throw above is the form's own bucket, not a global stop
    expect(() => limiter.hostedForm('form-y', 2, '198.51.100.4', 10)).not.toThrow();
  });
});

describe('the route enforces the form limits', () => {
  let rig: Rig;
  beforeAll(async () => {
    rig = await startRig();
  }, 60_000);
  afterAll(async () => rig?.stop());

  const body = () => goodBody();

  it("per source: the form's own limit (2) trips on the third request from one address; another address still gets through", async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A], perForm: 1_000, perSource: 2 });
    const other = await rig.makeForm(rig.A, { origins: [ORIGIN_A], perForm: 1_000, perSource: 5 });
    const ip = '198.51.100.10';
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip })).status).toBe(202);
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip })).status).toBe(202);
    const before = await rig.counts();
    const limited = await rig.send(form.key, body(), { origin: ORIGIN_A, ip });
    expect(limited.status).toBe(429);
    expect(JSON.parse(limited.body).code).toBe('rate_limited');
    expect(Number(header(limited, 'retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await rig.counts()).toEqual(before);
    // another source, and the same source on a form with its own (higher) setting
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip: '198.51.100.11' })).status).toBe(202);
    for (let i = 0; i < 3; i += 1)
      expect((await rig.send(other.key, body(), { origin: ORIGIN_A, ip })).status).toBe(202);
    // IPv4 addresses are keyed whole: .10 being limited says nothing about .12
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip: '198.51.100.12' })).status).toBe(202);
  });

  it("per form: the form's own limit (3) stops many sources together, and never another form", async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A], perForm: 3, perSource: 100 });
    const neighbour = await rig.makeForm(rig.B, { origins: [ORIGIN_A], perForm: 3, perSource: 100 });
    for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.3'])
      expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip })).status).toBe(202);
    const before = await rig.counts();
    const limited = await rig.send(form.key, body(), { origin: ORIGIN_A, ip: '203.0.113.4' });
    expect(limited.status).toBe(429);
    expect(Number(header(limited, 'retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await rig.counts()).toEqual(before);
    expect((await rig.send(neighbour.key, body(), { origin: ORIGIN_A, ip: '203.0.113.4' })).status).toBe(202);
  });

  it('the buckets refill with the platform clock', async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A], perForm: 1_000, perSource: 1 });
    const ip = '198.51.100.30';
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip })).status).toBe(202);
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip })).status).toBe(429);
    rig.clock.advance(61_000);
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip })).status).toBe(202);
  });

  it('a limited request is checked after the key and origin: a bad origin is never a 429 and spends nothing', async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A], perForm: 1_000, perSource: 1 });
    const ip = '198.51.100.40';
    for (let i = 0; i < 3; i += 1) {
      const r = await rig.send(form.key, body(), { origin: 'https://evil.example.invalid', ip });
      expect(r.status).toBe(404);
    }
    // the source's one token is still there
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip })).status).toBe(202);
  });

  it('IPv6 sources are keyed by their /64: two addresses in one /64 share a bucket, two /64s do not', async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A], perForm: 1_000, perSource: 2 });
    const send = (ip: string) => rig.send(form.key, body(), { origin: ORIGIN_A, ip });
    expect((await send('2001:db8::1')).status).toBe(202);
    expect((await send('2001:db8::2')).status).toBe(202);
    const before = await rig.counts();
    // a third address in the same /64 (also spelled out in full) is the same sender
    expect((await send('2001:db8::ffff:3')).status).toBe(429);
    expect((await send('2001:0db8:0000:0000:aaaa:bbbb:cccc:dddd')).status).toBe(429);
    expect(await rig.counts()).toEqual(before);
    // other /64s have their own buckets: a /128 key would not have stopped the above, a /48 or /32 key would stop these
    expect((await send('2001:db8:0:1::1')).status).toBe(202);
    expect((await send('2001:db8:0:2::1')).status).toBe(202);
    expect((await send('3fff::1')).status).toBe(202);
  });

  it("a limiter that fails (a missing setting fails closed) lets nothing through, and it is handed the form's own settings", async () => {
    const calls: unknown[][] = [];
    class Spy extends RateLimiter {
      mode: 'record' | 'fail' = 'record';
      override hostedForm(...a: Parameters<RateLimiter['hostedForm']>): void {
        calls.push(a);
        if (this.mode === 'fail')
          throw new Error('hosted form rate limit is missing or not a positive number');
        super.hostedForm(...a);
      }
    }
    const spyRig = await startRig({ makeLimiter: (clock) => new Spy(clock, cfg) });
    try {
      const spy = spyRig.limiter as Spy;
      const form = await spyRig.makeForm(spyRig.A, { origins: [ORIGIN_A], perForm: 7, perSource: 3 });
      expect((await spyRig.send(form.key, body(), { origin: ORIGIN_A, ip: '198.51.100.50' })).status).toBe(
        202,
      );
      const call = calls.find((c) => c[0] === form.id);
      expect(call).toBeDefined();
      expect([call?.[1], call?.[3]]).toEqual([7, 3]);
      // the source handed to the limiter is a non-empty string
      expect(typeof call?.[2]).toBe('string');
      expect(String(call?.[2]).length).toBeGreaterThan(0);

      spy.mode = 'fail';
      const before = await spyRig.counts();
      const r = await spyRig.send(form.key, body(), { origin: ORIGIN_A, ip: '198.51.100.51' });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(await spyRig.counts()).toEqual(before);
      // an unknown key never reaches the limiter (no bucket for a stranger's guess)
      const seen = calls.length;
      await spyRig.send(`unknown-${Date.now()}`, body(), { origin: ORIGIN_A });
      expect(calls.length).toBe(seen);
    } finally {
      await spyRig.stop();
    }
  }, 60_000);

  it('an over-limit answer is the same for every refused sender: 429 does not say which tenant owns the key', async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A], perForm: 1_000, perSource: 1 });
    await rig.send(form.key, body(), { origin: ORIGIN_A, ip: '198.51.100.60' });
    const one = await rig.send(form.key, body(), { origin: ORIGIN_A, ip: '198.51.100.60' });
    expect(one.status).toBe(429);
    expect(JSON.stringify(one)).not.toContain(rig.A.tenantId);
    expect(JSON.stringify(one)).not.toContain(form.id);
    expect(stable(one).status).toBe(429);
  });

  it('the flood does not defeat the form limit over HTTP either (the route spends from the limiter it was given)', async () => {
    const form = await rig.makeForm(rig.A, { origins: [ORIGIN_A], perForm: 2, perSource: 100 });
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip: '192.0.2.1' })).status).toBe(202);
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip: '192.0.2.2' })).status).toBe(202);
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip: '192.0.2.3' })).status).toBe(429);
    for (let i = 0; i < MAX_BUCKETS + 10_000; i += 1)
      rig.limiter.hostedForm('flood-form', 1_000_000_000, `src-${i}`, 1_000_000_000);
    expect((await rig.send(form.key, body(), { origin: ORIGIN_A, ip: '192.0.2.4' })).status).toBe(429);
  }, 60_000);
});
