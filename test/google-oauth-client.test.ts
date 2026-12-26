// M16-14a-1: the Google sign-in client for the Data Manager API (src/platform/adresults/google-oauth.ts) and its
// platform settings. Only the rules that can hurt: the address asks for one scope with state and PKCE, a code works once,
// a missing scope connects nothing, no token or code leaks, the hosts are fixed, nothing is revoked, and the client
// secret never shows. Google is played by a local fake; nothing reaches Google. Synthetic values only.
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Concealed,
  createGoogleOAuthClient,
  DATAMANAGER_SCOPE,
  type GoogleOAuthClient,
  pkceChallenge,
} from '../src/platform/adresults/google-oauth.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { InMemorySecretStore, newSecretRef } from '../src/platform/secrets/index.ts';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, GoogleOAuthFake, PLANTED } from './support/google-oauth-fake.ts';

/** A made-up value in the form of a token or key; built here so that no key-like text stands in the file. */
const madeUp = (name: string): string => `synthetic-${name}-`.padEnd(32, '0');

const TENANT = '00000000-0000-4000-8000-0000000014a1';
const REDIRECT = 'https://crm.example.com/oauth/google/callback';
const fake = new GoogleOAuthFake();
const clock = new TestClock('2026-12-24T10:00:00Z');
let client: GoogleOAuthClient;

const make = (o: { timeoutMs?: number; secret?: string } = {}) =>
  createGoogleOAuthClient({
    clientId: FAKE_CLIENT_ID,
    clientSecret: () => o.secret ?? FAKE_CLIENT_SECRET,
    redirectUri: REDIRECT,
    clock,
    localBaseUrl: fake.baseUrl,
    ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
  });

beforeAll(async () => {
  await fake.start();
  client = make();
});
afterAll(async () => {
  // Remove deletes our token only: Google's revoke would end the access of every business of that Google person
  expect(fake.requests.filter((r) => r.path === '/revoke')).toEqual([]);
  await fake.stop();
});

/** Every text an answer or error could show when printed, logged or serialised. */
const shown = (v: unknown): string =>
  `${JSON.stringify(v)} ${inspect(v, { depth: 10 })} ${v instanceof Error ? `${v.message} ${v.stack}` : String(v)}`;

async function signIn(c = client) {
  const s = c.start();
  const back = await fake.consent(s.address);
  return { s, back };
}

describe('the sign-in address', () => {
  it('asks Google for the datamanager scope only, offline, with consent, state and PKCE S256; no verifier in it', () => {
    const s = make().start();
    const live = createGoogleOAuthClient({
      clientId: FAKE_CLIENT_ID,
      clientSecret: () => FAKE_CLIENT_SECRET,
      redirectUri: REDIRECT,
      clock,
    }).start();
    const u = new URL(live.address);
    expect(`${u.origin}${u.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: FAKE_CLIENT_ID,
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: DATAMANAGER_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state: live.state.expose(),
      code_challenge: pkceChallenge(live.verifier.expose()),
      code_challenge_method: 'S256',
    });
    expect(live.verifier.expose()).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
    expect(live.address).not.toContain(live.verifier.expose());
    // every start is new
    expect(s.state.expose()).not.toBe(live.state.expose());
    expect(s.verifier.expose()).not.toBe(live.verifier.expose());
    expect(shown(live.state) + shown(live.verifier)).not.toMatch(
      new RegExp(`${live.state.expose()}|${live.verifier.expose()}`),
    );
  });
});

describe('the code exchange', () => {
  it('connects with the verifier of the same sign-in, and the refresh token gives a new access token', async () => {
    const { s, back } = await signIn();
    expect(back.state).toBe(s.state.expose());
    const a = await client.exchange({ code: back.code, verifier: s.verifier });
    expect(a.kind).toBe('connected');
    if (a.kind !== 'connected') return;
    expect(a.accessExpiresAt.toISOString()).toBe('2026-12-24T10:59:59.000Z');
    expect(a.refreshExpiresAt).toBeNull();
    // whitelist reading: the planted extra field is gone; tokens print as [concealed]
    expect(shown(a)).not.toContain(PLANTED.extraField);
    expect(shown(a)).not.toContain(a.refreshToken.expose());
    expect(shown(a)).not.toContain(a.accessToken.expose());

    const token = fake.requests.findLast((r) => r.path === '/token');
    expect(token?.form).toMatchObject({
      grant_type: 'authorization_code',
      code_verifier: s.verifier.expose(),
      redirect_uri: REDIRECT,
    });

    const secrets = new InMemorySecretStore();
    const ref = newSecretRef('google_ads_refresh');
    await secrets.putAt(TENANT, ref, a.refreshToken.expose());
    const r = await client.refresh({ secrets, secretRef: ref, tenantId: TENANT });
    expect(r.kind).toBe('ok');
    expect(fake.requests.findLast((x) => x.path === '/token')?.form).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: a.refreshToken.expose(),
    });
  });

  it('a reused code, a wrong verifier or a forged code connects nothing', async () => {
    const { s, back } = await signIn();
    expect((await client.exchange({ code: back.code, verifier: s.verifier })).kind).toBe('connected');
    expect(await client.exchange({ code: back.code, verifier: s.verifier })).toEqual({
      kind: 'refused',
      reason: 'code_rejected',
    });

    const other = await signIn();
    const wrong = client.start().verifier;
    expect(await client.exchange({ code: other.back.code, verifier: wrong })).toEqual({
      kind: 'refused',
      reason: 'code_rejected',
    });
    // the code was used up by the wrong try: the right verifier cannot rescue it
    expect((await client.exchange({ code: other.back.code, verifier: other.s.verifier })).kind).toBe(
      'refused',
    );

    const sent = fake.requests.length;
    expect(await client.exchange({ code: 'forged code\n', verifier: wrong })).toEqual({
      kind: 'refused',
      reason: 'code_rejected',
    });
    expect(await client.exchange({ code: 'x', verifier: new Concealed('short') })).toEqual({
      kind: 'refused',
      reason: 'code_rejected',
    });
    expect(fake.requests.length).toBe(sent); // nothing that cannot be ours is sent to Google
  });

  it('a missing datamanager scope connects nothing, even with tokens in the answer', async () => {
    fake.grantScope = 'openid https://www.googleapis.com/auth/datamanager.partnerlink';
    try {
      const { s, back } = await signIn();
      expect(await client.exchange({ code: back.code, verifier: s.verifier })).toEqual({
        kind: 'scope_missing',
      });
    } finally {
      fake.grantScope = null;
    }
    const { s, back } = await signIn();
    fake.trouble({
      kind: 'body',
      json: {
        access_token: madeUp('access-one'),
        expires_in: 3599,
        refresh_token: '1//synthetic-r-0001',
        token_type: 'Bearer',
      },
    });
    expect(await client.exchange({ code: back.code, verifier: s.verifier })).toEqual({
      kind: 'scope_missing',
    });
  });

  it('an answer without a refresh token connects nothing', async () => {
    fake.omitRefreshToken = true;
    try {
      const { s, back } = await signIn();
      expect(await client.exchange({ code: back.code, verifier: s.verifier })).toEqual({
        kind: 'refused',
        reason: 'no_refresh_token',
      });
    } finally {
      fake.omitRefreshToken = false;
    }
  });

  it('Google errors map to a closed answer; our wrong client secret is ours to fix', async () => {
    const cases: [Parameters<GoogleOAuthFake['trouble']>[0], string][] = [
      [{ kind: 'status', status: 400, error: 'admin_policy_enforced' }, 'refused'],
      [{ kind: 'status', status: 400, error: 'redirect_uri_mismatch' }, 'unusable'],
      [{ kind: 'status', status: 503 }, 'no_answer'],
      [{ kind: 'status', status: 429 }, 'no_answer'],
      [{ kind: 'redirect' }, 'no_answer'],
      [{ kind: 'huge' }, 'no_answer'],
      [{ kind: 'not_json' }, 'no_answer'],
    ];
    for (const [t, kind] of cases) {
      const { s, back } = await signIn();
      fake.trouble(t);
      expect((await client.exchange({ code: back.code, verifier: s.verifier })).kind, JSON.stringify(t)).toBe(
        kind,
      );
    }
    const bad = make({ secret: madeUp('wrong') });
    const { s, back } = await signIn(bad);
    expect(await bad.exchange({ code: back.code, verifier: s.verifier })).toEqual({ kind: 'unusable' });
  });

  it('one deadline ends a call that hangs', async () => {
    const quick = make({ timeoutMs: 300 });
    const { s, back } = await signIn(quick);
    fake.trouble({ kind: 'hang' });
    const t0 = Date.now();
    expect(await quick.exchange({ code: back.code, verifier: s.verifier })).toEqual({ kind: 'no_answer' });
    expect(Date.now() - t0).toBeLessThan(5_000);
    // after the caller's deadline nothing is asked at all
    const sent = fake.requests.length;
    const late = await quick.exchange(
      { code: back.code, verifier: s.verifier },
      { deadline: new Date(clock.now().getTime() - 1) },
    );
    expect(late).toEqual({ kind: 'no_answer' });
    expect(fake.requests.length).toBe(sent);
  });
});

describe('the refresh', () => {
  async function stored() {
    const { s, back } = await signIn();
    const a = await client.exchange({ code: back.code, verifier: s.verifier });
    if (a.kind !== 'connected') throw new Error('not connected');
    const secrets = new InMemorySecretStore();
    const secretRef = newSecretRef('google_ads_refresh');
    await secrets.putAt(TENANT, secretRef, a.refreshToken.expose());
    return { secrets, secretRef, tenantId: TENANT, token: a.refreshToken.expose() };
  }

  it('an ended refresh token or a deleted secret is "reconnect", never a crash', async () => {
    const src = await stored();
    fake.endRefreshToken(src.token);
    expect(await client.refresh(src)).toEqual({ kind: 'access_expired', code: 'expired' });

    const gone = await stored();
    await gone.secrets.remove(gone.secretRef);
    const sent = fake.requests.length;
    expect(await client.refresh(gone)).toEqual({ kind: 'access_expired', code: 'expired' });
    expect(fake.requests.length).toBe(sent);
  });

  it('policy, scope, busy and our own fault each have their answer', async () => {
    const src = await stored();
    fake.trouble({ kind: 'status', status: 400, error: 'admin_policy_enforced' });
    expect(await client.refresh(src)).toEqual({ kind: 'access_expired', code: 'no_permission' });
    fake.trouble({
      kind: 'body',
      json: {
        access_token: madeUp('access-two'),
        expires_in: 3599,
        token_type: 'Bearer',
        scope: 'openid',
      },
    });
    expect(await client.refresh(src)).toEqual({ kind: 'access_expired', code: 'no_permission' });
    fake.trouble({ kind: 'status', status: 429, headers: { 'retry-after': '120' } });
    expect(await client.refresh(src)).toEqual({ kind: 'busy', retryAt: new Date('2026-12-24T10:02:00Z') });
    fake.trouble({ kind: 'status', status: 500 });
    expect(await client.refresh(src)).toEqual({ kind: 'busy', retryAt: null });
    fake.trouble({ kind: 'status', status: 401, error: 'invalid_client' });
    expect(await client.refresh(src)).toEqual({ kind: 'unusable' });
    expect((await client.refresh(src)).kind).toBe('ok');
  });
});

describe('nothing leaks', () => {
  it('no code, token, state, verifier, client secret or Google text in any answer or error', async () => {
    const { s, back } = await signIn();
    fake.trouble({ kind: 'status', status: 400, error: 'invalid_grant' });
    const answers: unknown[] = [await client.exchange({ code: back.code, verifier: s.verifier })];
    const src = {
      secrets: new InMemorySecretStore(),
      secretRef: newSecretRef('google_ads_refresh'),
      tenantId: TENANT,
    };
    await src.secrets.putAt(TENANT, src.secretRef, '1//synthetic-refresh-unknown-0001');
    answers.push(await client.refresh(src));
    for (const t of [{ kind: 'status', status: 503 }, { kind: 'not_json' }] as const) {
      fake.trouble(t);
      answers.push(await client.refresh(src));
    }
    const errors: unknown[] = [];
    for (const bad of [
      { clientId: 'not-a-client-id', redirectUri: REDIRECT },
      { clientId: FAKE_CLIENT_ID, redirectUri: `${REDIRECT}?code=${back.code}` },
      { clientId: FAKE_CLIENT_ID, redirectUri: REDIRECT, localBaseUrl: 'https://evil.example.com' },
    ])
      try {
        createGoogleOAuthClient({ clientSecret: () => FAKE_CLIENT_SECRET, clock, ...bad });
      } catch (e) {
        errors.push(e);
      }
    expect(errors).toHaveLength(3);
    const text = [...answers, ...errors, client].map(shown).join(' ');
    for (const secret of [
      back.code,
      s.state.expose(),
      s.verifier.expose(),
      FAKE_CLIENT_SECRET,
      '1//synthetic-refresh-unknown-0001',
      PLANTED.errorText,
    ])
      expect(text).not.toContain(secret);
  });
});

describe('fixed hosts', () => {
  it('the token call goes to oauth2.googleapis.com only, without following a redirect (no network: a spy answers)', async () => {
    const seen: { url: string; redirect: RequestInit['redirect'] }[] = [];
    const spy = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), redirect: init?.redirect });
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    }) as typeof fetch;
    const live = createGoogleOAuthClient({
      clientId: FAKE_CLIENT_ID,
      clientSecret: () => FAKE_CLIENT_SECRET,
      redirectUri: REDIRECT,
      clock,
      fetch: spy,
    });
    const s = live.start();
    await live.exchange({ code: '4/synthetic-code-0001', verifier: s.verifier });
    expect(seen).toEqual([{ url: 'https://oauth2.googleapis.com/token', redirect: 'error' }]);
  });

  it('nothing but a local fake may stand in for Google', () => {
    for (const localBaseUrl of ['https://evil.example.com', 'http://10.0.0.5:80', 'http://127.0.0.1:80/x'])
      expect(() =>
        createGoogleOAuthClient({
          clientId: FAKE_CLIENT_ID,
          clientSecret: () => FAKE_CLIENT_SECRET,
          redirectUri: REDIRECT,
          clock,
          localBaseUrl,
        }),
      ).toThrow(/only a local fake/);
  });

  it('the fake is refused in production', () => {
    expect(() => new GoogleOAuthFake({ NODE_ENV: 'production' })).toThrow(/development and test only/);
    expect(() => new GoogleOAuthFake({})).toThrow(/development and test only/);
  });
});

describe('the platform settings', () => {
  const ID = '000000000002-synthetic0conf.apps.googleusercontent.com';
  const SECRET = 'GOCSPX-synthetic-config-secret-02';

  it('missing means "not available"; given, the secret never shows in a printed config', () => {
    expect(loadConfig({}).googleOAuth).toBeUndefined();
    const c = loadConfig({ CRM_GOOGLE_OAUTH_CLIENT_ID: ID, CRM_GOOGLE_OAUTH_CLIENT_SECRET: SECRET });
    expect(c.googleOAuth?.clientId).toBe(ID);
    expect(c.googleOAuth?.clientSecret()).toBe(SECRET);
    expect(JSON.stringify(c)).not.toContain(SECRET);
    expect(inspect(c, { depth: null })).not.toContain(SECRET);
  });

  it('a wrong setting stops the start and names the setting, never a value', () => {
    for (const env of [
      { CRM_GOOGLE_OAUTH_CLIENT_SECRET: SECRET },
      { CRM_GOOGLE_OAUTH_CLIENT_ID: ID },
      { CRM_GOOGLE_OAUTH_CLIENT_ID: `x${SECRET}`, CRM_GOOGLE_OAUTH_CLIENT_SECRET: SECRET },
      { CRM_GOOGLE_OAUTH_CLIENT_ID: ID, CRM_GOOGLE_OAUTH_CLIENT_SECRET: `${SECRET} x` },
      { CRM_GOOGLE_OAUTH_CLIENT_ID: ID, CRM_GOOGLE_OAUTH_CLIENT_SECRET: 'short' },
    ]) {
      let err: unknown;
      try {
        loadConfig(env);
      } catch (e) {
        err = e;
      }
      expect(err, JSON.stringify(Object.keys(env))).toBeInstanceOf(Error);
      const text = shown(err);
      expect(text).toMatch(/CRM_GOOGLE_OAUTH_CLIENT_(ID|SECRET)/);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain('short');
    }
  });
});
