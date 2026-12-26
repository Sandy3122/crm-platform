// M16-14c, option B: "Sign in, then pick from lists" (outline .local/m16-plans/m16-14c-outline.md, section 7), through the real API,
// the product's own Google sign-in client, the local fake of Google's token endpoint and the reading simulator (support/ad-google-product.ts).
//   * the reading client asks only the two paths (a spy), and is refused outside production
//   * a first pick with no connection: sign-in, the lists, the save; the OWNER of the conversion actions is saved; the pick's token is gone
//   * the Google Ads access unticked: `lists_refused`, the working connection stays
//   * the old token stays until the new one is stored; Google's revoke is never called
//   * one business's pick is never used for another (or for another session)
//   * an unfinished pick is cleaned up (its work item, the hourly clean-up, a crash between the reference and the store); two picks at once
//   * the limits (the day's share, the guard per business), and lists off: 404, no header, `wider` refused
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ConnectionRun, finishGooglePicks, GoogleListsQuota } from '../src/modules/adresult/index.ts';
import { createGoogleAdsRead, DATAMANAGER_SCOPE } from '../src/platform/adresults/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { SESSION_COOKIE } from '../src/platform/http/auth.ts';
import { type GoogleWorld, googleWorld } from './support/ad-google-product.ts';
import {
  cleanUp,
  connectionRows,
  PATHS,
  type Rig,
  rows,
  type Side,
  startRig,
} from './support/ad-result-routes-rig.ts';

const PKCE = '__Host-crm_google_pkce';
const MINUTE = 60_000;
const G = `${PATHS.connections}/google`;
let g: GoogleWorld;
let r: Rig;
let off: Rig;
beforeAll(async () => {
  g = await googleWorld(); // before the API: its client takes this `fetch`
  r = await startRig({ google: true, lists: true });
  off = await startRig({ google: true });
}, 240_000);
afterAll(async () => {
  expect(
    g?.fake.requests.filter((q) => q.path === '/revoke'),
    'a revoke would end every business’s access',
  ).toEqual([]);
  expect(g?.strays, 'nothing but the fake and this machine was asked').toEqual([]);
  await r?.stop();
  await off?.stop();
  await g?.stop();
});

const acct = (): string => String(1_000_000_000 + Math.floor(Math.random() * 8_000_000_000));

async function signIn(s: Side, body: Record<string, unknown>, cookie = s.admin, etag?: string) {
  const x = await r.call(cookie, 'POST', `${G}/sign-in`, { body, ...(etag ? { etag } : {}) });
  expect(x.status, x.text).toBe(200);
  const verifier = new RegExp(`${PKCE}=([^;,\\s]+)`).exec(x.headers.get('set-cookie') ?? '')?.[1];
  const consent = await g.consent(String(x.json.address));
  return { address: String(x.json.address), verifier, ...consent };
}
async function back(cookie: string, a: { code: string; state: string; verifier?: string | undefined }) {
  const parts = [`${SESSION_COOKIE}=${cookie}`, a.verifier ? `${PKCE}=${a.verifier}` : ''].filter(Boolean);
  const res = await g.during('production', () =>
    fetch(`${r.base}/oauth/google/callback?${new URLSearchParams({ code: a.code, state: a.state })}`, {
      redirect: 'manual',
      headers: { cookie: parts.join('; ') },
    }),
  );
  await res.text();
  return res.headers.get('location') ?? '';
}
const pick = async (s: Side, cookie = s.admin) => back(cookie, await signIn(s, { wider: true }, cookie));
const connect = async (s: Side) => back(s.admin, await signIn(s, { account_id: acct() }));
const asProd = <T>(fn: () => Promise<T>) => g.during('production', fn);
const active = async (s: Side) =>
  (await connectionRows(r, s)).filter((c) => c.platform === 'google' && c.status === 'active');
const picks = (s: Side) => rows(r, 'adresult.google_sign_in', s.tn.tenantId, 'secret_ref is not null');
const inTenant =
  (s: Side): ConnectionRun =>
  (fn) =>
    r.t.db.withTenant(s.tn.tenantId, fn);
const etagOf = async (s: Side) => `"${(await active(s))[0]?.version}"`;

describe('the reading client', () => {
  it('asks only the two paths, with the token and the login account; outside production it refuses the real host', async () => {
    const asked: { method: string; path: string; login: string | null }[] = [];
    const spy: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      const h = new Headers(init?.headers);
      asked.push({ method: String(init?.method), path: u.pathname, login: h.get('login-customer-id') });
      return new Response(JSON.stringify({ resourceNames: ['customers/1000000001'], results: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const clock = new TestClock(new Date('2031-03-04T05:06:07Z'));
    const read = createGoogleAdsRead({ clock, testSeams: { fetch: spy, baseUrl: 'http://127.0.0.1:9' } });
    const token = 'ya29.synthetic-access-0123456789';
    await read.accessibleCustomers(token);
    await read.clients(token, '1000000001');
    await read.conversionOwner(token, '1000000002', '1000000001');
    await read.conversionActions(token, '1000000001', null);
    expect(asked.length).toBeGreaterThanOrEqual(4);
    for (const q of asked)
      expect(q.path, q.path).toMatch(
        /^\/v26\/customers(:listAccessibleCustomers|\/[0-9]{10}\/googleAds:search)$/,
      );
    expect(asked[0]).toMatchObject({ method: 'GET', path: '/v26/customers:listAccessibleCustomers' });
    expect(asked.slice(1).every((q) => q.method === 'POST')).toBe(true);
    expect(asked.find((q) => q.path.includes('1000000002'))?.login).toBe('1000000001');
    await expect(createGoogleAdsRead({ clock }).accessibleCustomers(token)).rejects.toThrow();
  });
});

describe('a first pick, with no connection', () => {
  it('sign-in, the lists, the save: the owner is saved, the token moves to the connection, the pick ends', async () => {
    const s = await r.side('first-pick');
    const plat = await r.call(s.admin, 'GET', PATHS.platforms);
    expect(plat.headers.get('ad-result-lists')).toBe('google');
    const a = await signIn(s, { wider: true });
    expect(new URL(a.address).searchParams.get('scope')).toContain('https://www.googleapis.com/auth/adwords');
    expect(await back(s.admin, a)).toBe('/ads/connections?google=pick');
    const [p] = await picks(s);
    expect(r.store.live.has(String(p?.secret_ref)), 'the pick holds its token').toBe(true);
    expect(await active(s)).toEqual([]);

    const list = await asProd(() => r.call(s.admin, 'GET', `${G}/accounts`));
    expect(list.status, list.text).toBe(200);
    expect(list.headers.get('cache-control')).toMatch(/no-store/);
    expect(list.json.data).toContainEqual(
      expect.objectContaining({ id: '1000000002', manager: false, login_account_id: '1000000001' }),
    );
    const acts = await asProd(() =>
      r.call(s.admin, 'GET', `${G}/accounts/1000000002/conversion-actions`, {
        query: '?login_account_id=1000000001',
      }),
    );
    expect(acts.status, acts.text).toBe(200);
    expect(acts.json.owner_id).toBe('1000000001');
    expect(acts.json.data.find((x: { type: string }) => x.type !== 'UPLOAD_CLICKS')?.warnings).toContain(
      'not_upload_clicks',
    );

    const saved = await asProd(() =>
      r.call(s.admin, 'PUT', `${G}/account`, {
        body: { account_id: '1000000002', login_account_id: '1000000001' },
      }),
    );
    expect(saved.status, saved.text).toBe(200);
    const [c] = await active(s);
    expect(c?.account_id, 'the owner of the conversion actions, not the account picked').toBe('1000000001');
    expect(r.store.given.get(String(c?.secret_ref))).toBe(r.store.given.get(String(p?.secret_ref)));
    expect(r.store.live.has(String(p?.secret_ref)), 'the pick’s own copy is gone').toBe(false);
    expect(await picks(s).then((x) => x.filter((y) => y.pick_ended_at === null))).toEqual([]);
    expect(r.logs.join('\n')).not.toContain(String(r.store.given.get(String(c?.secret_ref))));
  });
});

describe('the working connection is kept', () => {
  it('the Google Ads access unticked: `lists_refused`, the connection and its token stay, no pick is kept', async () => {
    const s = await r.side('unticked');
    expect(await connect(s)).toBe('/ads/connections?google=connected');
    const [before] = await active(s);
    g.fake.grantScope = DATAMANAGER_SCOPE;
    try {
      expect(await pick(s)).toBe('/ads/connections?google=lists_refused');
    } finally {
      g.fake.grantScope = null;
    }
    const [after] = await active(s);
    expect(after?.id).toBe(before?.id);
    expect(r.store.live.has(String(after?.secret_ref))).toBe(true);
    for (const row of await picks(s)) expect(r.store.live.has(String(row.secret_ref))).toBe(false);
  });

  it('the old token stays until the new one is stored; then the swap removes it', async () => {
    const s = await r.side('old-token');
    expect(await connect(s)).toBe('/ads/connections?google=connected');
    const [old] = await active(s);
    expect(await pick(s)).toBe('/ads/connections?google=pick');
    r.store.before.putAt = () => {
      throw new Error('store down');
    };
    let failed: Awaited<ReturnType<Rig['call']>>;
    try {
      failed = await asProd(() =>
        r.call(s.admin, 'PUT', `${G}/account`, {
          body: { account_id: '1000000003' },
          etag: `"${old?.version}"`,
        }),
      );
    } finally {
      r.store.before.putAt = undefined;
    }
    expect(failed.status).toBeGreaterThanOrEqual(400);
    const [still] = await active(s);
    expect(still?.id).toBe(old?.id);
    expect(r.store.live.has(String(old?.secret_ref)), 'the working token is untouched').toBe(true);
    const etag = await etagOf(s);
    const ok = await asProd(() =>
      r.call(s.admin, 'PUT', `${G}/account`, { body: { account_id: '1000000003' }, etag }),
    );
    expect(ok.status, ok.text).toBe(200);
    expect((await active(s))[0]?.account_id).toBe('1000000003');
    expect(r.store.live.has(String(old?.secret_ref)), 'swapped: the old token goes').toBe(false);
  });
});

describe('without a pick, through the working connection', () => {
  it('a person with a fresh second factor sees only the connection’s own account tree; nobody else reads', async () => {
    const s = await r.side('through-connection');
    expect(await pick(s)).toBe('/ads/connections?google=pick');
    const saved = await asProd(() =>
      r.call(s.admin, 'PUT', `${G}/account`, {
        body: { account_id: '1000000002', login_account_id: '1000000001' },
      }),
    );
    expect(saved.status, saved.text).toBe(200);
    const list = await asProd(() => r.call(s.admin, 'GET', `${G}/accounts`));
    expect(list.status, list.text).toBe(200);
    const ids = list.json.data.map((x: { id: string }) => x.id).sort();
    expect(ids, 'never the other accounts that Google person reaches').toEqual(['1000000001', '1000000002']);
    const foreign = await asProd(() => r.call(s.admin, 'GET', `${G}/accounts/1000000003/conversion-actions`));
    expect(foreign.status).toBe(400);
    expect(foreign.json.errors).toContainEqual({ field: 'account_id', code: 'not_under_connection' });
    const elsewhere = await asProd(() =>
      r.call(s.admin, 'PUT', `${G}/account`, {
        body: { account_id: '1000000003' },
        etag: `"${saved.json.version}"`,
      }),
    );
    expect(elsewhere.status).toBe(400);
    const stale = (await s.as(s.every, { fresh: false })).cookie;
    expect((await asProd(() => r.call(stale, 'GET', `${G}/accounts`))).status).toBe(403);
    const bearer = await s.client(s.every);
    expect((await asProd(() => r.bearer(bearer, 'GET', `${G}/accounts`))).status).toBe(403);
  });
});

describe('the save and the narrow sign-in keep only the token they were meant to', () => {
  it('the pick ends between the passes of the save: 412, the working connection stays', async () => {
    const s = await r.side('passes');
    expect(await connect(s)).toBe('/ads/connections?google=connected');
    const [old] = await active(s);
    expect(await pick(s)).toBe('/ads/connections?google=pick');
    r.store.after.putAt = async () => {
      await r.root.query(
        'update adresult.google_sign_in set pick_ended_at = now() where tenant_id = $1 and pick_ended_at is null',
        [s.tn.tenantId],
      );
    };
    let x: Awaited<ReturnType<Rig['call']>>;
    try {
      x = await asProd(() =>
        r.call(s.admin, 'PUT', `${G}/account`, {
          body: { account_id: '1000000003' },
          etag: `"${old?.version}"`,
        }),
      );
    } finally {
      r.store.after.putAt = undefined;
    }
    expect(x.status, x.text).toBe(412);
    expect((await active(s))[0]?.id).toBe(old?.id);
  });

  it('with a working connection the save needs its version: none is 428, an old one 412, and nothing changes', async () => {
    const s = await r.side('versions');
    expect(await connect(s)).toBe('/ads/connections?google=connected');
    const [old] = await active(s);
    expect(await pick(s)).toBe('/ads/connections?google=pick');
    const save = (etag?: string) =>
      asProd(() =>
        r.call(s.admin, 'PUT', `${G}/account`, {
          body: { account_id: '1000000003' },
          ...(etag ? { etag } : {}),
        }),
      );
    expect((await save()).status).toBe(428);
    expect((await save('"999"')).status).toBe(412);
    expect((await active(s)).map((c) => c.id)).toEqual([old?.id]);
  });

  it('a typed sign-in whose answer carries the Google Ads access keeps nothing', async () => {
    const s = await r.side('narrow-wide');
    const puts = r.store.calls.putAt;
    g.fake.grantScope = `${DATAMANAGER_SCOPE} https://www.googleapis.com/auth/adwords`;
    try {
      expect(await connect(s)).toBe('/ads/connections?google=failed');
    } finally {
      g.fake.grantScope = null;
    }
    expect(r.store.calls.putAt).toBe(puts);
    expect(await active(s)).toEqual([]);
  });
});

describe('a pick is only for its business and its session', () => {
  it('B (and A in another session) never reads with A’s pick', async () => {
    const A = await r.side('lists-A');
    const B = await r.side('lists-B');
    expect(await pick(A)).toBe('/ads/connections?google=pick');
    const asB = await asProd(() => r.call(B.admin, 'GET', `${G}/accounts`));
    expect(asB.status).toBe(400);
    expect(asB.json.errors).toContainEqual({ field: 'token', code: 'no_access' });
    const other = (await A.as(A.every, { fresh: true })).cookie;
    const asOther = await asProd(() => r.call(other, 'GET', `${G}/accounts`));
    expect(asOther.status).toBe(400);
    const saveB = await asProd(() =>
      r.call(B.admin, 'PUT', `${G}/account`, { body: { account_id: '1000000003' } }),
    );
    expect(saveB.status).toBe(400);
    expect(await active(B)).toEqual([]);
  });
});

describe('an unfinished pick goes for sure', () => {
  it('queued at its use; the 10-minute purge keeps it; after 30 minutes its token and row go', async () => {
    const s = await r.side('unfinished');
    expect(await pick(s)).toBe('/ads/connections?google=pick');
    const [p] = await picks(s);
    const queued = await rows(r, 'platform.work_item', s.tn.tenantId, `kind = 'ad_results.google_pick_end'`);
    expect(queued).toHaveLength(1);
    r.clock.advance(11 * MINUTE);
    await cleanUp(r, s);
    expect(r.store.live.has(String(p?.secret_ref)), 'the sign-in purge does not take a pick').toBe(true);
    r.clock.advance(22 * MINUTE);
    await finishGooglePicks({
      run: (fn) => r.t.db.withTenant(s.tn.tenantId, fn),
      secrets: r.store,
      clock: r.clock,
    });
    expect(r.store.live.has(String(p?.secret_ref))).toBe(false);
    expect(await picks(s)).toEqual([]);
  });

  it('a crash between the reference and the store leaves only a row naming nothing, which goes too', async () => {
    const s = await r.side('crash');
    r.store.before.putAt = () => {
      throw new Error('crash');
    };
    try {
      expect(await pick(s)).toBe('/ads/connections?google=failed');
    } finally {
      r.store.before.putAt = undefined;
    }
    for (const row of await picks(s)) expect(r.store.live.has(String(row.secret_ref))).toBe(false);
    r.clock.advance(33 * MINUTE);
    await finishGooglePicks({
      run: (fn) => r.t.db.withTenant(s.tn.tenantId, fn),
      secrets: r.store,
      clock: r.clock,
    });
    expect(await picks(s)).toEqual([]);
  });

  it('the purge of schema 98 (no reference in its statement) is refused for a row that names a secret; a superuser is not held', async () => {
    const s = await r.side('old-purge');
    expect(await pick(s)).toBe('/ads/connections?google=pick');
    const [p] = await picks(s);
    r.clock.advance(11 * MINUTE);
    const now = r.clock.now();
    const old = r.t.db.withTenant(s.tn.tenantId, (tx) =>
      tx.db.deleteFrom('adresult.google_sign_in').where('expires_at', '<=', now).execute(),
    );
    await expect(old).rejects.toMatchObject({ code: '23514' });
    expect(await picks(s)).toHaveLength(1);
    expect(r.store.live.has(String(p?.secret_ref))).toBe(true);
    expect(
      await finishGooglePicks({ run: inTenant(s), secrets: r.store, clock: r.clock }, { all: true }),
    ).toBe(1);
    expect(r.store.live.has(String(p?.secret_ref))).toBe(false);
    expect(await rows(r, 'adresult.google_sign_in', s.tn.tenantId, `id = '${p?.id}'`)).toEqual([]);
  });

  it.each([
    ['the secret removed', 2],
    ['the reference emptied', 3],
  ] as const)('a crash after %s is taken up again by the clean-up', async (_what, crashAt) => {
    const s = await r.side(`crash-after-${crashAt}`);
    expect(await pick(s)).toBe('/ads/connections?google=pick');
    const [p] = await picks(s);
    let calls = 0;
    const crashing: ConnectionRun = (fn) => {
      calls++;
      if (calls === crashAt) return Promise.reject(new Error('crash'));
      return inTenant(s)(fn);
    };
    await expect(
      finishGooglePicks({ run: crashing, secrets: r.store, clock: r.clock }, { all: true }),
    ).rejects.toThrow('crash');
    expect(r.store.live.has(String(p?.secret_ref)), 'the secret went first').toBe(false);
    r.clock.advance(33 * MINUTE);
    await cleanUp(r, s);
    await finishGooglePicks({ run: inTenant(s), secrets: r.store, clock: r.clock });
    expect(await rows(r, 'adresult.google_sign_in', s.tn.tenantId, `id = '${p?.id}'`)).toEqual([]);
  });

  it('cancel ends it now', async () => {
    const s = await r.side('cancel-pick');
    expect(await pick(s)).toBe('/ads/connections?google=pick');
    const [p] = await picks(s);
    const x = await r.call(s.admin, 'DELETE', `${G}/pick`);
    expect(x.status, x.text).toBe(200);
    expect(r.store.live.has(String(p?.secret_ref))).toBe(false);
    expect((await asProd(() => r.call(s.admin, 'GET', `${G}/accounts`))).status).toBe(400);
  });

  it('two picks at once: one stays open, the other’s token is gone', async () => {
    const s = await r.side('two-picks');
    const a = await signIn(s, { wider: true });
    const b = await signIn(s, { wider: true });
    await Promise.all([back(s.admin, a), back(s.admin, b)]);
    const all = await picks(s);
    const open = all.filter((x) => x.pick_ended_at === null);
    expect(open.length).toBeLessThanOrEqual(1);
    const live = all.filter((x) => r.store.live.has(String(x.secret_ref)));
    expect(live.length).toBeLessThanOrEqual(1);
    if (live[0]) expect(live[0].pick_ended_at).toBeNull();
  });
});

describe('the limits', () => {
  it('a guard per business and a share of the day; the next day starts at UTC midnight (not proven to be Google’s)', () => {
    const clock = new TestClock(new Date('2031-03-04T23:00:00Z'));
    const q = new GoogleListsQuota({ clock, dayBudget: 100 });
    const one = Array.from({ length: 20 }, () => q.take('t-one', 1));
    expect(one.every((x) => x.ok)).toBe(true);
    expect(one.at(-1)).toEqual({ ok: true, near: true });
    const over = q.take('t-one', 1);
    expect(over).toEqual({ ok: false, retryAt: new Date('2031-03-05T00:00:00Z') });
    for (const t of ['t2', 't3', 't4', 't5']) expect(q.take(t, 20).ok).toBe(true);
    expect(q.take('t6', 1).ok, 'the day’s share is used up').toBe(false);
    clock.advance(61 * MINUTE);
    expect(q.take('t-one', 1).ok, 'a new day').toBe(true);
    expect(q.usedUp(null)).toEqual(new Date('2031-03-06T00:00:00Z'));
    expect(q.take('t7', 1).ok, 'Google said used up').toBe(false);
  });
});

describe('the day share over the routes (box 904)', () => {
  // 250 copies of the API: this copy's day is 10 reads and one business's share 2 (`GoogleListsQuota`). The helpers above use
  // `r`, so this block swaps in its own rig and puts the shared one back after.
  let shared: Rig;
  let small: Rig;
  beforeAll(async () => {
    shared = r;
    small = await startRig({ google: true, lists: true, copies: 250 });
    r = small;
  }, 240_000);
  afterAll(async () => {
    r = shared;
    await small?.stop();
  });

  it('a business over its share gets 429 with Retry-After at the next day; another business still reads; typing the numbers still works; the next day it reads again', async () => {
    const a = await r.side('share-a');
    const b = await r.side('share-b');
    expect(await pick(a)).toBe('/ads/connections?google=pick');
    expect(await pick(b)).toBe('/ads/connections?google=pick');
    const reads: number[] = [];
    let refused: Awaited<ReturnType<Rig['call']>> | undefined;
    for (let i = 0; i < 6 && refused === undefined; i++) {
      const x = await asProd(() => r.call(a.admin, 'GET', `${G}/accounts`));
      if (x.status === 429) refused = x;
      else reads.push(x.status);
    }
    expect(reads, 'its share first').toEqual(reads.map(() => 200));
    expect(reads.length).toBeGreaterThan(0);
    expect(refused?.status, 'then refused').toBe(429);
    expect(refused?.json).toMatchObject({ code: 'rate_limited' });
    const wait = Number(refused?.headers.get('retry-after'));
    const now = r.clock.now();
    const nextDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    expect(wait, 'Retry-After points at the next day').toBe(Math.ceil((nextDay - now.getTime()) / 1000));
    const other = await asProd(() => r.call(b.admin, 'GET', `${G}/accounts`));
    expect(other.status, `the other business keeps its own share: ${other.text}`).toBe(200);
    const typed = await r.call(a.admin, 'POST', `${G}/sign-in`, { body: { account_id: acct() } });
    expect(typed.status, `typing the numbers needs no read: ${typed.text}`).toBe(200);
    r.clock.set(new Date(nextDay + MINUTE));
    // the sessions of yesterday have ended: a person of the same business signs in again
    const today = (await a.as(a.every)).cookie;
    expect(await pick(a, today)).toBe('/ads/connections?google=pick');
    const again = await asProd(() => r.call(today, 'GET', `${G}/accounts`));
    expect(again.status, `a new day: ${again.text}`).toBe(200);
  });
});

describe('lists off', () => {
  it('no header, the list routes are unknown, `wider` is refused, typing still works', async () => {
    const s = await off.side('off');
    const plat = await off.call(s.admin, 'GET', PATHS.platforms);
    expect(plat.headers.get('ad-result-lists')).toBeNull();
    expect((await off.call(s.admin, 'GET', `${G}/accounts`)).status).toBe(404);
    expect(
      (await off.call(s.admin, 'PUT', `${G}/account`, { body: { account_id: '1000000003' } })).status,
    ).toBe(404);
    const w = await off.call(s.admin, 'POST', `${G}/sign-in`, { body: { wider: true } });
    expect(w.status).toBe(400);
    expect(w.json.errors).toContainEqual({ field: 'wider', code: 'not_available' });
    expect((await off.call(s.admin, 'POST', `${G}/sign-in`, { body: { account_id: acct() } })).status).toBe(
      200,
    );
  });
});
