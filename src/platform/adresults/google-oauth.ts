// The Google sign-in client of ad results (M16-14a-1; PADR-101). OAuth 2.0 for web server apps, for the Data Manager API
// only. It makes the sign-in address, exchanges the one-time code and refreshes an access token. It stores nothing:
// keeping the state, the verifier, the refresh token and the connection is the caller's (M16-14a-2).
//
// Facts read on 2026-12-24 (nothing was called live):
//   * Endpoints, parameters, the answer's fields, `scope` as a space-delimited list to check, `prompt=consent` for a new
//     refresh token, the error codes: https://developers.google.com/identity/protocols/oauth2/web-server
//   * PKCE (S256, verifier of 43 to 128 unreserved characters): https://developers.google.com/identity/protocols/oauth2/native-app
//     The web server page does not name PKCE; if Google refuses it at the first real sign-in, `state` and the client
//     secret remain (plan 2.3 point 11).
//   * The scope: https://developers.google.com/data-manager/api/devguides/concepts/oauth-verification
//
// Rules that hold for every call:
//   * Two fixed hosts: accounts.google.com (the address a person opens) and oauth2.googleapis.com (the token call). Only
//     a local fake on this machine may stand in for both, for tests. The token call to the real host is made from production
//     only (M16-14a part 2, as Meta's): elsewhere it throws, unless a test gives its own `fetch`.
//   * There is NO revoke call here, on purpose: Google's revoke removes every scope given to our project, for every
//     client, so one business's "Remove" would end the access of every other business the same Google person connected.
//   * One deadline per call (reading the answer included), redirects refused, the answer capped and read through a
//     whitelist of named fields; Google's own error text is never read out.
//   * What Google answers is never an error: it is a closed answer type. An Error is thrown only for our own wrong setup
//     (a bad client id or address) and its text never holds a code, a token, a state, a verifier or the client secret.
//   * Tokens, the state and the verifier travel as `Concealed`: printed, logged or turned into JSON they read "[concealed]".
//   * Nothing is logged here. There is no logger in this file on purpose.
import { createHash, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import type { Clock } from '../clock/index.ts';
import { GOOGLE_CLIENT_ID, isProductionEnv } from '../config/index.ts';
import type { SecretRef, SecretStore } from '../secrets/index.ts';
import { SecretError } from '../secrets/index.ts';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** The one scope we ask for: sending conversions through the Data Manager API. */
export const DATAMANAGER_SCOPE = 'https://www.googleapis.com/auth/datamanager';
/**
 * M16-14c: the Google Ads API scope, asked only by "Pick from a list" (a second sign-in with include_granted_scopes). Google has no
 * read-only one: it allows writing, so reading only is held by google-ads-read.ts (two reading calls, nothing else).
 */
export const ADWORDS_SCOPE = 'https://www.googleapis.com/auth/adwords';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 65_536;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;
const LOCAL_BASE = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/;
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
/** An authorization code as it may be sent on: printable ASCII without spaces. */
const CODE = /^[\x21-\x7e]{1,2048}$/;
const TOKEN = /^[\x21-\x7e]{10,4096}$/;

/** A value that must not show up when printed, logged or serialised. `expose()` is the one way to read it. */
export class Concealed {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  expose(): string {
    return this.#value;
  }
  toString(): string {
    return '[concealed]';
  }
  toJSON(): string {
    return '[concealed]';
  }
  [inspect.custom](): string {
    return '[concealed]';
  }
}

export interface GoogleOAuthOptions {
  /** CRM_GOOGLE_OAUTH_CLIENT_ID (config `googleOAuth`). */
  readonly clientId: string;
  /** CRM_GOOGLE_OAUTH_CLIENT_SECRET, read only when a token call is made. */
  readonly clientSecret: () => string;
  /** Our return address, exactly as registered with the client at Google (https). */
  readonly redirectUri: string;
  readonly clock: Clock;
  /** TESTS ONLY: a local fake (`http://127.0.0.1:<port>`) in place of both Google hosts. */
  readonly localBaseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/** What `start` gives: the address to send the person to, and what the caller must keep for the answer. */
export interface GoogleSignInStart {
  /** Holds the state and the challenge, never the verifier. Sent to the browser only; never logged or stored. */
  readonly address: string;
  /** Compared with the `state` Google sends back (the caller keeps only its hash). */
  readonly state: Concealed;
  /** Kept for the exchange (in a short `__Host-` cookie, plan section 5); never sent to the browser in an address. */
  readonly verifier: Concealed;
}

/** The answer of the code exchange. Closed: every Google answer ends in exactly one of these. */
export type GoogleExchangeAnswer =
  | {
      readonly kind: 'connected';
      readonly refreshToken: Concealed;
      readonly accessToken: Concealed;
      readonly accessExpiresAt: Date;
      /** Set only when the person granted time-limited access. */
      readonly refreshExpiresAt: Date | null;
      /** M16-14c: the person also granted the Google Ads scope (only a "Pick from a list" sign-in asks for it) */
      readonly grantsAdwords: boolean;
    }
  /** The person did not grant the datamanager scope (or Google did not say it was granted): nothing to keep. */
  | { readonly kind: 'scope_missing' }
  /** The code, the verifier or the person's access was refused, or the answer could not be used: start again. */
  | {
      readonly kind: 'refused';
      readonly reason: 'code_rejected' | 'policy' | 'no_refresh_token' | 'unreadable';
    }
  /** Google did not answer in time or was busy. The code may be used up: start again. */
  | { readonly kind: 'no_answer' }
  /** Our own client is refused (wrong secret, deleted client, wrong return address): an operations matter. */
  | { readonly kind: 'unusable' };

/**
 * The stored refresh token itself, for the one step that moves a pick's token to its connection (google-list-routes.ts save).
 * Read here, the sign-in client being the one Google place that reveals it; with the business (M15: its tag must match).
 * Throws the store's error unchanged (the caller answers it as one refusal).
 */
export function readGoogleRefreshToken(source: GoogleRefreshSource): Promise<string> {
  return source.secrets.reveal(source.secretRef, source.tenantId);
}

/** The answer of a refresh. Closed. In the words of the ad results port where they match (`access_expired`, `busy`). */
export type GoogleRefreshAnswer =
  | { readonly kind: 'ok'; readonly accessToken: Concealed; readonly expiresAt: Date }
  /** Reconnect needed. `expired`: the refresh token is dead or gone; `no_permission`: the scope or a policy is missing. */
  | { readonly kind: 'access_expired'; readonly code: 'expired' | 'no_permission' }
  /** Nothing was sent; try again later (`retryAt` when Google gave a Retry-After). */
  | { readonly kind: 'busy'; readonly retryAt: Date | null }
  /** Our own client is refused: an operations matter, never the business's. */
  | { readonly kind: 'unusable' };

export interface GoogleRefreshSource {
  readonly secrets: SecretStore;
  /** The reference under which the caller stored the refresh token itself. */
  readonly secretRef: SecretRef;
  /** the business of the connection: its token must carry that business's tag (M15) */
  readonly tenantId: string;
}

export interface GoogleCallOptions {
  /** No request starts after it, and none runs past it. */
  readonly deadline?: Date | undefined;
}

export interface GoogleOAuthClient {
  /**
   * A fresh state and verifier and the address with them. No request is made. M16-14c: `wider` also asks for the Google Ads scope,
   * with include_granted_scopes (the new token holds both).
   */
  start(o?: { readonly wider?: boolean }): GoogleSignInStart;
  /** Exchanges the code from the return address once, with the verifier of the same sign-in. */
  exchange(
    input: { readonly code: string; readonly verifier: Concealed },
    o?: GoogleCallOptions,
  ): Promise<GoogleExchangeAnswer>;
  /** A new access token from the stored refresh token. The refresh token is read here, used once and dropped. */
  refresh(source: GoogleRefreshSource, o?: GoogleCallOptions): Promise<GoogleRefreshAnswer>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const b64url = (b: Buffer): string => b.toString('base64url');

/** The PKCE S256 challenge of a verifier: BASE64URL(SHA256(verifier)), without padding. */
export function pkceChallenge(verifier: string): string {
  return b64url(createHash('sha256').update(verifier, 'ascii').digest());
}

/** Whether a `scope` answer (space-delimited, case-sensitive) holds the datamanager scope. */
export function grantsDataManager(scope: unknown): boolean {
  return grantsScope(scope, DATAMANAGER_SCOPE);
}

/** Whether a `scope` answer (space-delimited, case-sensitive) holds this scope. */
export function grantsScope(scope: unknown, wanted: string): boolean {
  return typeof scope === 'string' && scope.length <= 4_096 && scope.split(' ').includes(wanted);
}

/** Token-endpoint error codes we act on (RFC 6749 section 5.2 and Google's web server page). Anything else: unknown. */
type TokenError =
  | 'invalid_grant'
  | 'admin_policy_enforced'
  | 'invalid_client'
  | 'unauthorized_client'
  | 'deleted_client'
  | 'redirect_uri_mismatch'
  | 'unsupported_grant_type'
  | 'invalid_scope'
  | 'invalid_request'
  | 'org_internal'
  | 'unknown';
const KNOWN_ERRORS = new Set<string>([
  'invalid_grant',
  'admin_policy_enforced',
  'invalid_client',
  'unauthorized_client',
  'deleted_client',
  'redirect_uri_mismatch',
  'unsupported_grant_type',
  'invalid_scope',
  'invalid_request',
  'org_internal',
]);
/** Errors that say our own client or request is wrong, never the business's access. */
const OUR_FAULT = new Set<TokenError>([
  'invalid_client',
  'unauthorized_client',
  'deleted_client',
  'redirect_uri_mismatch',
  'unsupported_grant_type',
  'invalid_scope',
  'invalid_request',
  'org_internal',
]);

/** One token call, reduced to what the mapping needs. The raw body never leaves `post`. */
type Outcome =
  | { readonly t: 'ok'; readonly body: Obj }
  | { readonly t: 'error'; readonly status: number; readonly error: TokenError }
  | { readonly t: 'busy'; readonly retryAt: Date | null }
  | { readonly t: 'no_answer' };

export function createGoogleOAuthClient(opts: GoogleOAuthOptions): GoogleOAuthClient {
  if (!GOOGLE_CLIENT_ID.test(opts.clientId))
    throw new Error('google-oauth: the client id is not a Google web client id');
  if (opts.localBaseUrl !== undefined && !LOCAL_BASE.test(opts.localBaseUrl))
    throw new Error('google-oauth: only a local fake on this machine may stand in for Google');
  const redirect = URL.parse(opts.redirectUri);
  const localRedirect =
    redirect?.protocol === 'http:' &&
    (redirect.hostname === '127.0.0.1' || redirect.hostname === 'localhost');
  if (
    !redirect ||
    (redirect.protocol !== 'https:' && !localRedirect) ||
    redirect.hash !== '' ||
    redirect.search !== '' ||
    redirect.username !== '' ||
    redirect.password !== ''
  )
    throw new Error('google-oauth: the return address must be https, without query or fragment');
  const authUrl = opts.localBaseUrl ? `${opts.localBaseUrl}/o/oauth2/v2/auth` : GOOGLE_AUTH_URL;
  const tokenUrl = opts.localBaseUrl ? `${opts.localBaseUrl}/token` : GOOGLE_TOKEN_URL;
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = (): number => opts.clock.now().getTime();

  async function post(form: Record<string, string>, o: GoogleCallOptions | undefined): Promise<Outcome> {
    // M16-14a part 2: Google's real host only from production, as Meta's (a local fake or a test's own fetch may stand in)
    if (!opts.localBaseUrl && !opts.fetch && !isProductionEnv())
      throw new Error('google-oauth: the real Google host is called from production only');
    let budget = timeoutMs;
    if (o?.deadline) budget = Math.min(timeoutMs, o.deadline.getTime() - now());
    if (budget <= 0) return { t: 'busy', retryAt: null }; // after the deadline nothing is asked
    let secret: string;
    try {
      secret = opts.clientSecret();
    } catch {
      return { t: 'error', status: 0, error: 'invalid_client' }; // our setup, not Google's answer
    }
    const body = new URLSearchParams({ ...form, client_id: opts.clientId, client_secret: secret }).toString();

    // ONE deadline for the whole exchange, reading the answer included
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), budget);
    try {
      let res: Response;
      try {
        res = await doFetch(tokenUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body,
          signal: ctl.signal,
          redirect: 'error', // a redirect could carry the code or the refresh token elsewhere
        });
      } catch {
        return { t: 'no_answer' };
      }
      let parsed: unknown;
      try {
        const text = await readCapped(res, MAX_ANSWER_BYTES);
        parsed = text === '' ? undefined : (JSON.parse(text) as unknown);
      } catch {
        parsed = undefined; // too large, cut off by the deadline or not JSON: classified by the status below
      }
      if (res.status === 200) return isObj(parsed) ? { t: 'ok', body: parsed } : { t: 'no_answer' };
      if (res.status === 429) return { t: 'busy', retryAt: retryAfter(res.headers) };
      if (res.status >= 500) return { t: 'busy', retryAt: retryAfter(res.headers) };
      const raw = isObj(parsed) ? parsed.error : undefined;
      const error: TokenError =
        typeof raw === 'string' && KNOWN_ERRORS.has(raw) ? (raw as TokenError) : 'unknown';
      return { t: 'error', status: res.status, error };
    } finally {
      clearTimeout(timer);
    }
  }

  async function readCapped(res: Response, max: number): Promise<string> {
    const reader = res.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        throw new Error('answer too large');
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  function retryAfter(h: Headers): Date | null {
    const v = h.get('retry-after');
    if (v === null || v.length > 64) return null;
    let ms: number | undefined;
    if (/^\d{1,9}$/.test(v)) ms = Number(v) * 1000;
    else {
      const at = Date.parse(v);
      if (!Number.isNaN(at)) ms = at - now();
    }
    if (ms === undefined) return null;
    return new Date(now() + Math.min(Math.max(ms, 1000), MAX_RETRY_AFTER_MS));
  }

  /** Whitelist reading of a token answer: only these fields, each checked. */
  function readTokens(b: Obj): {
    access: string;
    expiresIn: number;
    refresh: string | undefined;
    refreshExpiresIn: number | undefined;
  } | null {
    const access =
      typeof b.access_token === 'string' && TOKEN.test(b.access_token) ? b.access_token : undefined;
    const type = typeof b.token_type === 'string' ? b.token_type.toLowerCase() : undefined;
    const expiresIn = seconds(b.expires_in, 86_400);
    if (access === undefined || type !== 'bearer' || expiresIn === undefined) return null;
    const refresh =
      typeof b.refresh_token === 'string' && TOKEN.test(b.refresh_token) ? b.refresh_token : undefined;
    return {
      access,
      expiresIn,
      refresh,
      refreshExpiresIn: seconds(b.refresh_token_expires_in, 400 * 86_400),
    };
  }
  const seconds = (v: unknown, max: number): number | undefined =>
    typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max ? v : undefined;

  return {
    start(so) {
      const state = b64url(randomBytes(32)); // 43 characters
      const verifier = b64url(randomBytes(48)); // 64 unreserved characters
      const url = new URL(authUrl);
      const q = url.searchParams;
      q.set('client_id', opts.clientId);
      q.set('redirect_uri', opts.redirectUri);
      q.set('response_type', 'code');
      q.set('scope', so?.wider ? `${DATAMANAGER_SCOPE} ${ADWORDS_SCOPE}` : DATAMANAGER_SCOPE);
      if (so?.wider) q.set('include_granted_scopes', 'true');
      q.set('access_type', 'offline');
      q.set('prompt', 'consent');
      q.set('state', state);
      q.set('code_challenge', pkceChallenge(verifier));
      q.set('code_challenge_method', 'S256');
      return { address: url.toString(), state: new Concealed(state), verifier: new Concealed(verifier) };
    },

    async exchange(input, o) {
      const verifier = input.verifier instanceof Concealed ? input.verifier.expose() : '';
      if (typeof input.code !== 'string' || !CODE.test(input.code) || !VERIFIER.test(verifier))
        return { kind: 'refused', reason: 'code_rejected' }; // nothing asked: it could not be a code of ours
      const out = await post(
        {
          grant_type: 'authorization_code',
          code: input.code,
          code_verifier: verifier,
          redirect_uri: opts.redirectUri,
        },
        o,
      );
      if (out.t === 'busy' || out.t === 'no_answer') return { kind: 'no_answer' };
      if (out.t === 'error') {
        if (out.error === 'invalid_grant') return { kind: 'refused', reason: 'code_rejected' };
        if (out.error === 'admin_policy_enforced') return { kind: 'refused', reason: 'policy' };
        if (OUR_FAULT.has(out.error) || out.status === 401) return { kind: 'unusable' };
        return { kind: 'refused', reason: 'code_rejected' };
      }
      // the granted scope first: without it nothing of this answer is kept
      if (!grantsDataManager(out.body.scope)) return { kind: 'scope_missing' };
      const t = readTokens(out.body);
      if (t === null) return { kind: 'refused', reason: 'unreadable' };
      if (t.refresh === undefined) return { kind: 'refused', reason: 'no_refresh_token' };
      const at = now();
      return {
        kind: 'connected',
        refreshToken: new Concealed(t.refresh),
        accessToken: new Concealed(t.access),
        accessExpiresAt: new Date(at + t.expiresIn * 1000),
        refreshExpiresAt: t.refreshExpiresIn === undefined ? null : new Date(at + t.refreshExpiresIn * 1000),
        grantsAdwords: grantsScope(out.body.scope, ADWORDS_SCOPE),
      };
    },

    async refresh(source, o) {
      if (o?.deadline && o.deadline.getTime() <= now()) return { kind: 'busy', retryAt: null };
      let refreshToken: string;
      try {
        refreshToken = await source.secrets.reveal(source.secretRef, source.tenantId);
      } catch (e) {
        // a row that names a deleted secret: reconnect, never a crash (plan section 10)
        if (e instanceof SecretError && e.code === 'not_found')
          return { kind: 'access_expired', code: 'expired' };
        if (e instanceof SecretError) return { kind: 'unusable' };
        return { kind: 'busy', retryAt: null }; // the store did not answer: nothing was sent
      }
      if (!TOKEN.test(refreshToken)) return { kind: 'unusable' };
      const out = await post({ grant_type: 'refresh_token', refresh_token: refreshToken }, o);
      if (out.t === 'busy') return { kind: 'busy', retryAt: out.retryAt };
      if (out.t === 'no_answer') return { kind: 'busy', retryAt: null }; // a refresh changes nothing at Google
      if (out.t === 'error') {
        if (out.error === 'invalid_grant') return { kind: 'access_expired', code: 'expired' };
        if (out.error === 'admin_policy_enforced') return { kind: 'access_expired', code: 'no_permission' };
        return { kind: 'unusable' };
      }
      // a refresh answer may leave `scope` out; when it names scopes, datamanager must be among them
      if (out.body.scope !== undefined && !grantsDataManager(out.body.scope))
        return { kind: 'access_expired', code: 'no_permission' };
      const t = readTokens(out.body);
      if (t === null) return { kind: 'busy', retryAt: null };
      return {
        kind: 'ok',
        accessToken: new Concealed(t.access),
        expiresAt: new Date(now() + t.expiresIn * 1000),
      };
    },
  };
}
