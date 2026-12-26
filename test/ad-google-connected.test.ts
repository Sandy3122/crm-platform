// M16-14b part 2: Google joined to the product (plan .local/m16-plans/m16-14b2-outline.md, its test list 1-8).
// The real Google adapter (google.ts) behind the product's own sender kind, real worker pools on real PostgreSQL 18, and a FAKE
// Data Manager (test/support/google-ads-fake.ts) reached through the adapter's test seam: never a request to Google. The sign-in
// client is a stand-in `refresh` (the client itself is tested in google-oauth-client.test.ts). Synthetic data only; time from
// the TestClock.
// Not here: the Swap with OTHER account numbers ending `checking` rows is 14a part 2's (its own tests, worktree m16-14a2).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { googleAdSenders, googleSendersOf } from '../src/app/google-ad-senders.ts';
import { GOOGLE_RENEW_BEFORE_MS, GoogleTokens } from '../src/app/google-tokens.ts';
import { connectAdPlatform, getAdConnection } from '../src/modules/adresult/index.ts';
import { Concealed, type GoogleRefreshAnswer } from '../src/platform/adresults/google-oauth.ts';
import { GooglePace, GoogleShareRate, nextPacificMidnight } from '../src/platform/adresults/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { SecretRef } from '../src/platform/secrets/index.ts';
import { customerId } from './support/ad-connection.ts';
import { mode } from './support/ad-events.ts';
import {
  admin,
  connect,
  depsOf,
  HOUR,
  MINUTE,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  tick,
  until,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import {
  errorReply,
  GOOGLE_FAKE_BASE,
  GOOGLE_TOKEN,
  type GoogleFake,
  googleFake,
} from './support/google-ads-fake.ts';

const clock = new TestClock('2032-11-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
let fake: GoogleFake;
/** the secret references the stand-in sign-in client was asked to refresh, in order */
const refreshed: string[] = [];
/** the next answers of the stand-in refresh (then: ok, an hour long) */
const refreshWill: GoogleRefreshAnswer[] = [];
let action = 7_100_000_000;
const target = () => String(++action);

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  fake = googleFake(clock);
  let open: ReturnType<typeof googleAdSenders> | undefined;
  r = senderRig(t, root, clock, { openSender: (o) => open?.(o), rate: new GoogleShareRate() });
  const tokens = new GoogleTokens({
    refresh: async (s) => {
      refreshed.push(s.secretRef);
      return (
        refreshWill.shift() ?? {
          kind: 'ok',
          accessToken: new Concealed(GOOGLE_TOKEN),
          expiresAt: new Date(clock.now().getTime() + HOUR),
        }
      );
    },
    secrets: r.secrets,
    clock,
  });
  open = googleAdSenders({
    db: t.db,
    clock,
    pace: new GooglePace({ waitMs: 0 }),
    tokens,
    testSeams: { fetch: fake.fetch, baseUrl: GOOGLE_FAKE_BASE },
  });
}, 120_000);
afterAll(async () => {
  fake?.assertClean();
  await t?.dispose();
});

const refOf = async (connectionId: string): Promise<string> =>
  (
    (await root.query('select secret_ref from adresult.connection where id = $1', [connectionId]))
      .rows[0] as {
      secret_ref: string;
    }
  ).secret_ref;
const ingests = () => fake.calls.filter((c) => c.method === 'POST');
const bodyOf = (eventId: string) =>
  ingests()
    .map((c) => c.body ?? '')
    .filter((b) => b.includes(eventId));

describe('1. one business, its own account and token', () => {
  it("A's turn reads A's account and refreshes A's connection; B's never", async () => {
    const a = await ready(r, 'g-iso-a', { kind: 'google', target: target() });
    const b = await ready(r, 'g-iso-b', { kind: 'google', target: target() });
    const ca = await connect(r, a.w, 'google');
    const cb = await connect(r, b.w, 'google');
    await settle(r);
    await until(r, async () => (await rowOf(r, b.rowId)).state === 'checking');
    expect((await rowOf(r, a.rowId)).state).toBe('checking');
    const [ba] = bodyOf(a.eventId);
    const [bb] = bodyOf(b.eventId);
    expect(ba).toContain(`"accountId":"${ca.accountId}"`);
    expect(ba).not.toContain(cb.accountId);
    expect(bb).toContain(`"accountId":"${cb.accountId}"`);
    expect(bb).not.toContain(ca.accountId);
    expect(refreshed).toContain(await refOf(ca.id));
    expect(refreshed).toContain(await refOf(cb.id));
  });
});

describe('2. access tokens in memory', () => {
  it('one renewal for ten callers at once; renewed 5 minutes before the end; a new reference gets its own', async () => {
    const c = new TestClock('2032-11-01T08:00:00Z');
    let calls = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const tokens = new GoogleTokens({
      refresh: async () => {
        calls += 1;
        await gate;
        return {
          kind: 'ok',
          accessToken: new Concealed(GOOGLE_TOKEN),
          expiresAt: new Date(c.now().getTime() + HOUR),
        };
      },
      secrets: r.secrets,
      clock: c,
    });
    const conn = { id: 'conn-1', secretRef: 'ref-1' as SecretRef, tenantId: 'tenant-1' };
    const ten = Array.from({ length: 10 }, () => tokens.get(conn));
    release();
    const answers = await Promise.all(ten);
    expect(calls, 'one renewal').toBe(1);
    expect(answers.every((x) => x.kind === 'ok')).toBe(true);
    tokens.drop('conn-1', 'ref-1' as SecretRef);
    expect(tokens.size(), 'its own reference is kept').toBe(1);
    c.advance(HOUR - GOOGLE_RENEW_BEFORE_MS - 1);
    await tokens.get(conn);
    expect(calls, 'still the kept one').toBe(1);
    c.advance(2);
    await tokens.get(conn);
    expect(calls, 'renewed 5 minutes before the end').toBe(2);
    await tokens.get({ id: 'conn-1', secretRef: 'ref-2' as SecretRef, tenantId: 'tenant-1' });
    expect(calls, 'a Swap (new reference) never uses the old token').toBe(3);
    tokens.drop('conn-1', 'ref-2' as SecretRef);
    expect(tokens.size(), 'the older reference goes').toBe(1);
    tokens.drop('conn-1');
    expect(tokens.size(), 'the connection is gone: all go').toBe(0);
  });

  it('not ok is passed on and nothing is kept', async () => {
    const c = new TestClock('2032-11-01T08:00:00Z');
    const will: GoogleRefreshAnswer[] = [
      { kind: 'access_expired', code: 'expired' },
      { kind: 'busy', retryAt: null },
    ];
    let calls = 0;
    const tokens = new GoogleTokens({
      refresh: async () => {
        calls += 1;
        return will.shift() ?? { kind: 'unusable' };
      },
      secrets: r.secrets,
      clock: c,
    });
    const conn = { id: 'conn-2', secretRef: 'ref-x' as SecretRef, tenantId: 'tenant-1' };
    expect(await tokens.get(conn)).toEqual({ kind: 'access_expired', code: 'expired' });
    expect(await tokens.get(conn)).toEqual({ kind: 'busy', retryAt: null });
    expect(calls).toBe(2);
  });
});

describe('3. a revoked sign-in', () => {
  it('invalid_grant: the connection says access expired, the admins are told once, the row waits without an attempt', async () => {
    const x = await ready(r, 'g-revoked', { kind: 'google', target: target() });
    const boss = await admin(r, x.w, 'g-revoked');
    refreshWill.push({ kind: 'access_expired', code: 'expired' });
    const before = fake.requests();
    const conn = await connect(r, x.w, 'google');
    await settle(r);
    const c = await t.db.withTenant(x.w.tn.tenantId, (tx) => getAdConnection(tx, conn.id));
    expect(c?.health).toBe('access_expired');
    expect(
      r.mail.adminNotices.filter((m) => m.to === boss && m.kind === 'ad_results_access_expired'),
    ).toHaveLength(1);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'waiting', attempts: 0 });
    expect(fake.requests(), 'no request to Google').toBe(before);
    await tick(r, 2 * HOUR);
    expect(
      r.mail.adminNotices.filter((m) => m.to === boss && m.kind === 'ad_results_access_expired'),
    ).toHaveLength(1);
  });

  it('our own client refused (unusable): operations are told, the business is not', async () => {
    const x = await ready(r, 'g-client', { kind: 'google', target: target() });
    const boss = await admin(r, x.w, 'g-client');
    refreshWill.push({ kind: 'unusable' });
    const conn = await connect(r, x.w, 'google');
    await settle(r);
    expect(r.ops.some((o) => o.tenantId === x.w.tn.tenantId && o.code === 'unusable')).toBe(true);
    expect(r.mail.adminNotices.filter((m) => m.to === boss)).toHaveLength(0);
    const c = await t.db.withTenant(x.w.tn.tenantId, (tx) => getAdConnection(tx, conn.id));
    expect(c?.health).not.toBe('access_expired');
  });
});

describe('4. the first body stays', () => {
  it('a repeat after a lost answer is the same body, even when the rule value changed in between', async () => {
    const x = await ready(r, 'g-frozen', { kind: 'google', target: target(), value: 100 });
    fake.will({ kind: 'lose' });
    await connect(r, x.w, 'google');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state).toBe('waiting');
    await root.query('update adresult.rule set value_amount = 250 where id = $1', [x.ruleId]);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'checking', {
      stepMs: 5 * MINUTE,
      max: 40,
    });
    const bodies = bodyOf(x.eventId);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(bodies[0]).toContain('"conversionValue":100');
    expect(Number((await rowOf(r, x.rowId)).value_sent)).toBe(100);
  });

  it('a first attempt without a value stays without one, even when the rule gets a value in between', async () => {
    const x = await ready(r, 'g-novalue', { kind: 'google', target: target() });
    fake.will({ kind: 'lose' });
    await connect(r, x.w, 'google');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state).toBe('waiting');
    await root.query(
      `update adresult.rule set value_mode = 'fixed', value_amount = 300, currency = 'INR' where id = $1`,
      [x.ruleId],
    );
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'checking', {
      stepMs: 5 * MINUTE,
      max: 40,
    });
    const bodies = bodyOf(x.eventId);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(bodies[0]).not.toContain('conversionValue');
    expect((await rowOf(r, x.rowId)).value_sent).toBeNull();
  });
});

describe('5. the fair share and the day', () => {
  it('a business alone uses everything; with another waiting it may take at most half of what is left, and the other gets through', () => {
    const share = new GoogleShareRate({ perMinute: 10, perDay: 1_000 });
    const now = new Date('2032-11-01T08:00:00Z');
    let alone = 0;
    while (share.take('google', now, 'tenant-a')) alone += 1;
    expect(alone, 'alone: the whole minute').toBe(10);
    const later = new Date(now.getTime() + 2 * MINUTE);
    for (let i = 0; i < 3; i++) expect(share.take('google', later, 'tenant-a')).toBe(true);
    expect(share.take('google', later, 'tenant-b'), 'the other gets through').toBe(true);
    // A: 3 used, the others 1 -> at most (10 - 1) / 2 = 4.5
    expect(share.take('google', later, 'tenant-a')).toBe(true);
    expect(share.take('google', later, 'tenant-a'), 'over its share').toBe(false);
    expect(share.freeAt('google', later, 'tenant-a').getTime()).toBeGreaterThan(later.getTime());
    expect(share.take('google', later, 'tenant-b'), 'B still goes').toBe(true);
    // Meta is not shared
    expect(share.take('meta', later, 'tenant-a')).toBe(true);
  });

  it('the day is shared too (box 904): alone a business uses the whole day; with another waiting it stops at half of what is left, the other gets through, and the next Pacific day starts again', () => {
    const share = new GoogleShareRate({ perMinute: 1_000, perDay: 20 });
    const start = new Date('2032-11-01T09:00:00Z');
    let a = 0;
    for (let i = 0; i < 10; i++)
      if (share.take('google', new Date(start.getTime() + i * 2 * MINUTE), 'tenant-a')) a += 1;
    expect(a, 'alone: no share').toBe(10);
    const later = new Date(start.getTime() + 30 * MINUTE);
    expect(share.take('google', later, 'tenant-b'), 'the other business gets through').toBe(true);
    // A: 10 of the day, B: 1 -> A may hold at most (20 - 1) / 2 = 9.5
    expect(share.take('google', later, 'tenant-a'), 'over its share of the day').toBe(false);
    expect(share.freeAt('google', later, 'tenant-a').getTime(), 'looked at again in a minute').toBe(
      later.getTime() + MINUTE,
    );
    let b = 1;
    while (share.take('google', later, 'tenant-b')) b += 1;
    // B: at most (20 - 10) / 2 = 5
    expect(b, 'the other business stops at its own share').toBe(5);
    const nextDay = nextPacificMidnight(later);
    expect(share.take('google', nextDay, 'tenant-a'), 'a new Pacific day').toBe(true);
    expect(share.take('google', nextDay, 'tenant-b')).toBe(true);
  });

  it("Google's daily limit of the app pauses every business and alerts once", async () => {
    const a = await ready(r, 'g-day-a', { kind: 'google', target: target() });
    const b = await ready(r, 'g-day-b', { kind: 'google', target: target() });
    const opsBefore = r.ops.filter((o) => o.code === 'daily_limit').length;
    const before = ingests().length;
    fake.will(
      errorReply(429, 'RESOURCE_EXHAUSTED', { quotaLimit: 'IngestionMutateRequestsPerDayPerProject' }),
    );
    await connect(r, a.w, 'google');
    await settle(r);
    // the other business comes after the answer (two at the same moment may both be in flight already)
    await connect(r, b.w, 'google');
    await settle(r);
    await tick(r, HOUR);
    expect(ingests().length - before, 'one request, then the pause').toBe(1);
    expect(r.ops.filter((o) => o.code === 'daily_limit').length - opsBefore).toBe(1);
    expect((await rowOf(r, a.rowId)).state).toBe('waiting');
    expect(await rowOf(r, b.rowId)).toMatchObject({ state: 'waiting', attempts: 0 });
  });
});

describe('6. switches first', () => {
  it('stopped by operations or mode off: no secret read, no token asked, no request', async () => {
    // after the daily pause above: a new day in Los Angeles
    clock.advance(24 * HOUR);
    const x = await ready(r, 'g-stop', { kind: 'google', target: target() });
    const refs = refreshed.length;
    const reqs = fake.requests();
    const reveal = vi.spyOn(r.secrets, 'reveal');
    r.stopped.push('google');
    try {
      await connect(r, x.w, 'google');
      await tick(r, HOUR);
      expect(refreshed.length).toBe(refs);
      expect(fake.requests()).toBe(reqs);
      expect(reveal).not.toHaveBeenCalled();
      expect((await rowOf(r, x.rowId)).state).toBe('waiting');
    } finally {
      r.stopped.splice(r.stopped.indexOf('google'), 1);
      reveal.mockRestore();
    }
    const y = await ready(r, 'g-off', { kind: 'google', target: target() });
    await mode(r, y.w, 'google', 'off');
    await connect(r, y.w, 'google');
    await tick(r, HOUR);
    expect(refreshed.length).toBe(refs);
    expect(fake.requests()).toBe(reqs);
    expect((await rowOf(r, y.rowId)).state).not.toBe('checking');
  });
});

describe('7. the wiring', () => {
  it('no sign-in client or no secret store: no Google sender; with both, a sender for Google only', () => {
    const base = { db: t.db, clock, production: true };
    expect(googleSendersOf({ ...base, secrets: r.secrets, oauth: undefined })).toBeUndefined();
    const oauth = { refresh: async () => ({ kind: 'unusable' }) as const };
    expect(googleSendersOf({ ...base, secrets: undefined, oauth })).toBeUndefined();
    expect(googleSendersOf({ ...base, production: false, secrets: r.secrets, oauth })).toBeUndefined();
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const open = googleSendersOf({ ...base, secrets: r.secrets, oauth });
      expect(open?.({ tenantId: 'tenant-w', platform: 'meta' })).toBeUndefined();
      expect(open?.({ tenantId: 'tenant-w', platform: 'google' })?.platform).toBe('google');
    } finally {
      vi.stubEnv('NODE_ENV', 'test');
    }
  });

  it("outside production the adapter without seams refuses Google's address", () => {
    const open = googleAdSenders({
      db: t.db,
      clock,
      pace: new GooglePace(),
      tokens: { get: async () => ({ kind: 'unusable' }), drop: () => undefined },
    });
    expect(() => open({ tenantId: 'tenant-w', platform: 'google' })).toThrow('refused_outside_production');
  });
});

describe('8. a checking row after a Swap', () => {
  it('a Swap with the same account numbers: the question goes over the new connection with its own token', async () => {
    const x = await ready(r, 'g-swap', { kind: 'google', target: target() });
    const account = customerId();
    const first = await connectAdPlatform(
      depsOf(r, x.w),
      { platform: 'google', purpose: 'results', accountId: account },
      'tok-synthetic-first-0000000000',
    );
    await settle(r);
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'checking');
    const second = await connectAdPlatform(
      depsOf(r, x.w),
      { platform: 'google', purpose: 'results', accountId: account },
      'tok-synthetic-second-000000000',
    );
    expect(second.id).not.toBe(first.id);
    fake.settleTaken();
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', {
      stepMs: 15 * MINUTE,
      max: 20,
    });
    expect(refreshed).toContain(await refOf(second.id));
    const status = fake.calls.filter((c) => c.method === 'GET');
    expect(status.length).toBeGreaterThan(0);
  });
});
