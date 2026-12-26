// M16 closing review: a planted-value scan for the Google paths, in the shape of test/ad-result-routes-privacy.test.ts. A sign-in
// with the wider access, the lists, the save, a connected send through the business's own sign-in, and Remove. The sign-in codes,
// every access token and every refresh token the made-up Google gave out (the pick's too) must be in no answer (body or header),
// log line, audit row, Idempotency record or table (the change feed and the audit included). Each planted value is shown to be real
// first (Google issued it and the product used it), so the scan can fail. No byte reaches Google; synthetic data only.
// Not covered: the worker in this rig has no logger of its own (the API's log lines are scanned).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { googleOAuthClientOf } from '../src/app/ad-results.ts';
import { googleAdSenders } from '../src/app/google-ad-senders.ts';
import { GoogleTokens } from '../src/app/google-tokens.ts';
import { GooglePace, GoogleShareRate } from '../src/platform/adresults/index.ts';
import { SESSION_COOKIE } from '../src/platform/http/auth.ts';
import { scanTables } from './support/ad-connection-rig.ts';
import { mode } from './support/ad-events.ts';
import { type GoogleWorld, googleWorld } from './support/ad-google-product.ts';
import {
  connectionRows,
  GOOGLE_PUBLIC_BASE,
  PATHS,
  type Rig,
  type Side,
  startRig,
} from './support/ad-result-routes-rig.ts';
import { MINUTE, ready, rowOf, type SenderRig, senderRig, settle, until } from './support/ad-sender.ts';
import { GOOGLE_FAKE_BASE, GOOGLE_TOKEN, type GoogleFake, googleFake } from './support/google-ads-fake.ts';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET } from './support/google-oauth-fake.ts';

const PKCE = '__Host-crm_google_pkce';
const G = `${PATHS.connections}/google`;
let fake: GoogleFake;
let g: GoogleWorld;
let r: Rig;
let sr: SenderRig;
let open: ReturnType<typeof googleAdSenders>;
const used: string[] = [];

beforeAll(async () => {
  fake = googleFake(undefined as never);
  g = await googleWorld(); // before the API: its client takes this `fetch`
  r = await startRig({ google: true, lists: true }); // the lists from the reading simulator
  const oauth = googleOAuthClientOf(
    {
      googleOAuth: { clientId: FAKE_CLIENT_ID, clientSecret: () => FAKE_CLIENT_SECRET },
      http: { publicBaseUrl: GOOGLE_PUBLIC_BASE },
    },
    r.clock,
  );
  if (!oauth) throw new Error('no client');
  const tokens = new GoogleTokens({
    refresh: (s) => g.during('production', () => oauth.refresh(s)),
    secrets: r.store,
    clock: r.clock,
  });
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
}, 240_000);
afterAll(async () => {
  expect(g?.strays, 'nothing but the fakes and this machine was asked').toEqual([]);
  await r?.stop();
  await g?.stop();
});

const asProd = <T>(fn: () => Promise<T>) => g.during('production', fn);
const hits = (text: string, needles: Record<string, string>) =>
  Object.entries(needles)
    .filter(([, v]) => v && text.toLowerCase().includes(v.toLowerCase()))
    .map(([k]) => k);

describe('nothing secret of a Google sign-in is kept or shown', () => {
  it('sign-in, lists, save, a connected send and Remove: no code or token in an answer, log line, audit row, Idempotency record or table', async () => {
    const s: Side = await r.side('g-privacy');
    const texts: string[] = [];
    const codes: string[] = [];
    const take = async <T extends { text: string; headers: Headers }>(x: Promise<T>): Promise<T> => {
      const a = await x;
      texts.push(a.text, JSON.stringify([...a.headers.entries()]));
      return a;
    };
    const signIn = async (body: Record<string, unknown>, etag?: string) => {
      const x = await take(r.call(s.admin, 'POST', `${G}/sign-in`, { body, ...(etag ? { etag } : {}) }));
      expect(x.status, x.text).toBe(200);
      const verifier = new RegExp(`${PKCE}=([^;,\\s]+)`).exec(x.headers.get('set-cookie') ?? '')?.[1];
      const { code, state } = await g.consent(String(x.json.address));
      codes.push(code);
      const res = await asProd(() =>
        fetch(`${r.base}/oauth/google/callback?${new URLSearchParams({ code, state })}`, {
          redirect: 'manual',
          headers: { cookie: `${SESSION_COOKIE}=${s.admin}; ${PKCE}=${verifier}` },
        }),
      );
      texts.push(await res.text(), JSON.stringify([...res.headers.entries()]));
      return res.headers.get('location') ?? '';
    };

    // 1. sign-in with the wider access, the lists, the save
    expect(await signIn({ wider: true })).toBe('/ads/connections?google=pick');
    const list = await take(asProd(() => r.call(s.admin, 'GET', `${G}/accounts`)));
    expect(list.status, list.text).toBe(200);
    const acts = await take(
      asProd(() =>
        r.call(s.admin, 'GET', `${G}/accounts/1000000002/conversion-actions`, {
          query: '?login_account_id=1000000001',
        }),
      ),
    );
    expect(acts.status, acts.text).toBe(200);
    const saved = await take(
      asProd(() =>
        r.call(s.admin, 'PUT', `${G}/account`, {
          body: { account_id: '1000000002', login_account_id: '1000000001' },
        }),
      ),
    );
    expect(saved.status, saved.text).toBe(200);

    // 2. a connected send through the business's own sign-in
    await mode(sr, s.w, 'google', 'live');
    r.clock.advance(MINUTE);
    open({ tenantId: s.tn.tenantId, platform: 'google' });
    const x = await ready(sr, 'g-privacy-send', { kind: 'google', w: s.w, target: '7300000001' });
    await settle(sr);
    await until(sr, async () => (await rowOf(sr, x.rowId)).state === 'checking');

    // 3. Remove
    const [c] = (await connectionRows(r, s)).filter(
      (y) => y.platform === 'google' && y.status === 'active',
    ) as {
      id: string;
      version: number;
    }[];
    const gone = await take(
      r.call(s.admin, 'DELETE', `${PATHS.connections}/${c?.id}`, { etag: `"${c?.version}"` }),
    );
    expect(gone.status, gone.text).toBe(200);

    // the planted values are real: Google issued them, the sign-in used its codes, the send used an access token
    const issued = [...g.issued];
    expect(issued.length, 'access and refresh tokens were given out').toBeGreaterThanOrEqual(2);
    expect(codes.length).toBe(1);
    expect(
      used.some((t) => g.issued.has(t)),
      'the send carried an access token Google issued',
    ).toBe(true);
    const watched: Record<string, string> = Object.fromEntries([
      ...codes.map((v, i) => [`code${i}`, v]),
      ...issued.map((v, i) => [`token${i}`, v]),
    ]);

    expect(hits(texts.join('\n'), watched), 'answers and their headers').toEqual([]);
    expect(hits(r.logs.join('\n'), watched), 'log lines').toEqual([]);
    const audit = (
      await r.root.query('select to_jsonb(x)::text as j from platform.audit_log x where tenant_id = $1', [
        s.tn.tenantId,
      ])
    ).rows
      .map((y: { j: string }) => y.j)
      .join('\n');
    expect(audit.length, 'the audit has the sign-in and the remove').toBeGreaterThan(0);
    expect(hits(audit, watched), 'audit').toEqual([]);
    const stored = (
      await r.root.query(
        'select to_jsonb(x)::text as j from platform.idempotency_record x where tenant_id = $1',
        [s.tn.tenantId],
      )
    ).rows
      .map((y: { j: string }) => y.j)
      .join('\n');
    expect(hits(stored, watched), 'idempotency').toEqual([]);
    // every table, the change feed and the audit included: no code and no token anywhere
    expect(await scanTables(r.root, Object.values(watched))).toEqual({});
  });
});
