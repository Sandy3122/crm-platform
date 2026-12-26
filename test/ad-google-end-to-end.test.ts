// M16-14b part 2 joined with M16-14a part 2: the whole Google path on made-up Google. The real API (sign-in routes, production
// configuration), the product's own sign-in client on the local OAuth fake (support/ad-google-product.ts), the product's sender kind on
// real worker pools with the real Google adapter, and the made-up Data Manager (support/google-ads-fake.ts) behind its test seam.
// No byte reaches Google. Synthetic data only; time from the TestClock.
//   * the one condition: with the sign-in client the page says "sending available" AND the worker holds a Google sender; without, neither
//   * connect by sign-in -> the account is stored -> a result is sent to that account with an access token refreshed from THAT
//     connection's refresh token
//   * a Swap to other account numbers ends the open status question of the old numbers
//   * a revoked sign-in (invalid_grant): the connection says access expired, the admins are told once, the result waits
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { googleOAuthClientOf } from '../src/app/ad-results.ts';
import { googleAdSenders, workerAdSenders } from '../src/app/google-ad-senders.ts';
import { GoogleTokens } from '../src/app/google-tokens.ts';
import { GooglePace, GoogleShareRate } from '../src/platform/adresults/index.ts';
import { SESSION_COOKIE } from '../src/platform/http/auth.ts';
import { mode } from './support/ad-events.ts';
import { type GoogleWorld, googleWorld } from './support/ad-google-product.ts';
import {
  connectionRows,
  GOOGLE_PUBLIC_BASE,
  HOUR,
  PATHS,
  platformEntry,
  type Rig,
  type Side,
  startRig,
} from './support/ad-result-routes-rig.ts';
import {
  admin,
  MINUTE,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  tick,
  until,
} from './support/ad-sender.ts';
import { GOOGLE_FAKE_BASE, GOOGLE_TOKEN, type GoogleFake, googleFake } from './support/google-ads-fake.ts';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET } from './support/google-oauth-fake.ts';

const PKCE = '__Host-crm_google_pkce';
let fake: GoogleFake;
let g: GoogleWorld;
let r: Rig;
let sr: SenderRig;
let open: ReturnType<typeof googleAdSenders>;
/** the access tokens the adapter sent to the made-up Data Manager */
const used: string[] = [];

beforeAll(async () => {
  fake = googleFake(undefined as never); // the Data Manager fake (reached only through the adapter's seam)
  g = await googleWorld(); // the sign-in fake; before the API: its client takes this `fetch`
  r = await startRig({ production: true, google: true, simulator: false });
  const oauth = googleOAuthClientOf(
    {
      googleOAuth: { clientId: FAKE_CLIENT_ID, clientSecret: () => FAKE_CLIENT_SECRET },
      http: { publicBaseUrl: GOOGLE_PUBLIC_BASE },
    },
    r.clock,
  );
  if (!oauth) throw new Error('no client');
  // only the refresh runs as production runs it (the client calls Google's token address from production only; the router
  // answers it from the fake); the adapter keeps its test seam
  const tokens = new GoogleTokens({
    refresh: (s) => g.during('production', () => oauth.refresh(s)),
    secrets: r.store,
    clock: r.clock,
  });
  // the made-up Data Manager accepts a token the made-up Google issued, and nothing else
  const dataFetch: typeof fetch = (input, init) => {
    const h = new Headers(init?.headers);
    const token = (h.get('authorization') ?? '').replace(/^Bearer /, '');
    used.push(token);
    if (g.issued.has(token)) h.set('authorization', `Bearer ${GOOGLE_TOKEN}`);
    return fake.fetch(input, { ...init, headers: h });
  };
  open = googleAdSenders({
    db: r.t.db,
    clock: r.clock,
    pace: new GooglePace({ waitMs: 0 }),
    tokens,
    testSeams: { fetch: dataFetch, baseUrl: GOOGLE_FAKE_BASE },
  });
  sr = senderRig(r.t, r.root, r.clock, { openSender: (o) => open(o), rate: new GoogleShareRate() });
}, 180_000);
afterAll(async () => {
  expect(g?.strays, 'nothing but the fakes and this machine was asked').toEqual([]);
  expect(g?.fake.requests.filter((q) => q.path === '/revoke')).toEqual([]);
  await r?.stop();
  await g?.stop();
});

async function signIn(s: Side, body: Record<string, unknown>, etag?: string): Promise<string> {
  const x = await r.call(s.admin, 'POST', `${PATHS.connections}/google/sign-in`, {
    body,
    ...(etag ? { etag } : {}),
  });
  expect(x.status, x.text).toBe(200);
  const verifier = new RegExp(`${PKCE}=([^;,\\s]+)`).exec(x.headers.get('set-cookie') ?? '')?.[1];
  const { code, state } = await g.consent(String((x.json as { address?: string }).address ?? ''));
  const res = await g.during('production', () =>
    fetch(`${r.base}/oauth/google/callback?${new URLSearchParams({ code, state })}`, {
      redirect: 'manual',
      headers: { cookie: `${SESSION_COOKIE}=${s.admin}; ${PKCE}=${verifier}` },
    }),
  );
  return res.headers.get('location') ?? '';
}
const activeGoogle = async (s: Side) =>
  (await connectionRows(r, s)).filter((c) => c.platform === 'google' && c.status === 'active') as {
    id: string;
    account_id: string;
    secret_ref: string;
    version: number;
    health: string;
  }[];
const refreshTokensAsked = () =>
  g.fake.requests
    .filter((q) => q.path === '/token' && q.form.grant_type === 'refresh_token')
    .map((q) => q.form.refresh_token);
let action = 7_200_000_000;

describe('the one condition: the page and the worker', () => {
  it('with the sign-in client: available and a Google sender; without: neither', async () => {
    const s = await r.side('g-wiring');
    expect((await platformEntry(r, s.admin, 'google')).sending_available).toBe(true);
    const base = { db: r.t.db, secrets: r.store, clock: r.clock };
    const withClient = workerAdSenders({
      ...base,
      config: {
        production: true,
        googleOAuth: { clientId: FAKE_CLIENT_ID, clientSecret: () => FAKE_CLIENT_SECRET },
        http: { publicBaseUrl: GOOGLE_PUBLIC_BASE },
      },
    });
    expect(withClient?.google).toBeDefined();
    const without = workerAdSenders({
      ...base,
      config: { production: true, googleOAuth: undefined, http: { publicBaseUrl: GOOGLE_PUBLIC_BASE } },
    });
    expect(without?.meta).toBeDefined();
    expect(without?.google, 'no client: the worker holds no Google sender').toBeUndefined();
    const plain = await startRig({ production: true, simulator: false });
    try {
      const p = await plain.side('g-wiring-none');
      expect((await platformEntry(plain, p.admin, 'google')).sending_available, 'and the page says so').toBe(
        false,
      );
    } finally {
      await plain.stop();
    }
  });
});

describe('sign-in, send, Swap, revoke', () => {
  it('the whole path on made-up Google', async () => {
    const s = await r.side('g-e2e');
    // 1. connect by sign-in: the account is stored
    expect(await signIn(s, { account_id: '1111111111' })).toBe('/ads/connections?google=connected');
    const [first] = await activeGoogle(s);
    expect(first?.account_id).toBe('1111111111');
    await mode(sr, s.w, 'google', 'live');
    r.clock.advance(MINUTE);
    open({ tenantId: s.tn.tenantId, platform: 'google' }); // made outside the production moments of the refresh

    // 2. a result goes to that account, with a token refreshed from THAT connection's refresh token
    const x = await ready(sr, 'g-e2e', { kind: 'google', w: s.w, target: String(++action) });
    await settle(sr);
    await until(sr, async () => (await rowOf(sr, x.rowId)).state === 'checking');
    const sent = fake.calls.filter((c) => c.method === 'POST' && (c.body ?? '').includes(x.eventId));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toContain('"accountId":"1111111111"');
    expect(refreshTokensAsked()).toContain(r.store.given.get(String(first?.secret_ref)));
    expect(used.length).toBeGreaterThan(0);
    expect(
      used.every((t) => g.issued.has(t)),
      'only tokens the made-up Google issued',
    ).toBe(true);

    // 3. a Swap to other numbers ends the open status question of the old numbers
    const etag = `"${first?.version}"`;
    expect(await signIn(s, { account_id: '3333333333' }, etag)).toBe('/ads/connections?google=connected');
    expect(await rowOf(sr, x.rowId)).toMatchObject({ state: 'unknown', reason: 'no_answer' });
    const [second] = await activeGoogle(s);
    expect(second?.account_id).toBe('3333333333');

    const boss = await admin(sr, s.w, 'g-e2e');
    // 4. the sign-in is revoked at Google: access expired, the admins told once, the next result waits without an attempt
    g.fake.endRefreshToken(String(r.store.given.get(String(second?.secret_ref))));
    open({ tenantId: s.tn.tenantId, platform: 'google' });
    const y = await ready(sr, 'g-e2e-2', { kind: 'google', w: s.w, target: String(++action) });
    await settle(sr);
    const [after] = await activeGoogle(s);
    expect(after?.health).toBe('access_expired');
    const told = () =>
      sr.mail.adminNotices.filter((m) => m.to === boss && m.kind === 'ad_results_access_expired').length;
    expect(told()).toBe(1);
    expect(await rowOf(sr, y.rowId)).toMatchObject({ state: 'waiting', attempts: 0 });
    await tick(sr, 2 * HOUR);
    expect(told(), 'told once').toBe(1);
    expect(fake.calls.filter((c) => (c.body ?? '').includes(y.eventId))).toHaveLength(0);
  });
});
