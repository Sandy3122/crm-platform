// M16-14a part 2: Google's OAuth endpoints for the tests of the product's sign-in routes. The product's own client (made by the
// composed API from config `googleOAuth` and `http.publicBaseUrl`) is used as it is; only the network is replaced: the global `fetch`
// is a router that sends Google's token address to the local fake (google-oauth-fake.ts), lets the API's own local requests through,
// and records anything else as a stray (which fails the test). No byte reaches Google. Install it BEFORE the API is composed: the
// client takes the global `fetch` of that moment.
import { vi } from 'vitest';
import { GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL } from '../../src/platform/adresults/google-oauth.ts';
import { GoogleOAuthFake } from './google-oauth-fake.ts';

const realFetch: typeof fetch = globalThis.fetch;
const urlOf = (input: Parameters<typeof fetch>[0]): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

export interface GoogleWorld {
  readonly fake: GoogleOAuthFake;
  /** requests to anything but the fake and this machine */
  readonly strays: string[];
  /** every access and refresh token the fake gave out (to look for them where they must not be) */
  readonly issued: Set<string>;
  /** runs just before the next token requests reach the fake (the world changes while a return is half done); undefined: none */
  onToken(fn: (() => Promise<void>) | undefined): void;
  /** the token requests that reached the fake */
  tokenRequests(): number;
  /** plays the browser's consent at Google for a sign-in address of the product; answers the code and the state */
  consent(address: string): Promise<{ code: string; state: string }>;
  /**
   * Runs `fn` as the process is run in production (NODE_ENV `production`: the product's client may reach Google's host, which the
   * router answers from the fake) or as `test` or with no NODE_ENV (where the client must not call out at all). Calls may overlap.
   */
  during<T>(env: 'production' | 'test' | 'unset', fn: () => Promise<T>): Promise<T>;
  stop(): Promise<void>;
}

export async function googleWorld(): Promise<GoogleWorld> {
  const fake = new GoogleOAuthFake();
  await fake.start();
  const strays: string[] = [];
  const issued = new Set<string>();
  let beforeToken: (() => Promise<void>) | undefined;
  const route: typeof fetch = async (input, init) => {
    const url = urlOf(input);
    if (url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:'))
      return realFetch(input, init);
    if (url === GOOGLE_TOKEN_URL) {
      await beforeToken?.();
      const res = await realFetch(`${fake.baseUrl}/token`, init);
      try {
        const body = JSON.parse(await res.clone().text()) as Record<string, unknown>;
        for (const k of ['access_token', 'refresh_token'])
          if (typeof body[k] === 'string') issued.add(body[k] as string);
      } catch {
        // an answer that is not JSON has no tokens
      }
      return res;
    }
    strays.push(url.split('?')[0] ?? url);
    throw new TypeError('fetch failed');
  };
  vi.stubGlobal('fetch', route);
  const wasEnv = process.env.NODE_ENV;
  let inside = 0;
  const set = (env: 'production' | 'test' | 'unset') => {
    if (env === 'unset') delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  };
  return {
    fake,
    strays,
    issued,
    onToken(fn) {
      beforeToken = fn;
    },
    tokenRequests: () => fake.requests.filter((r) => r.path === '/token').length,
    consent(address) {
      if (!address.startsWith(`${GOOGLE_AUTH_URL}?`))
        throw new Error('the address is not Google’s sign-in address');
      return fake.consent(`${fake.baseUrl}/o/oauth2/v2/auth${address.slice(GOOGLE_AUTH_URL.length)}`);
    },
    async during(env, fn) {
      if (inside++ === 0) set(env);
      try {
        return await fn();
      } finally {
        if (--inside === 0) {
          if (wasEnv === undefined) set('unset');
          else process.env.NODE_ENV = wasEnv;
        }
      }
    },
    async stop() {
      vi.unstubAllGlobals();
      await fake.stop();
    },
  };
}
