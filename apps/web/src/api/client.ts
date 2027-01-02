// The one API client (PADR-070 §1): typed from api/openapi.yaml with openapi-fetch, same-origin only. One
// middleware adds what PADR-013 and 039 require of a staff client on every request:
// - Idempotency-Key on every create, edit, action and unlink (POST, PATCH, DELETE), kept across retries so the
//   server runs the write once; a caller that submits a form picks one key per submit (a different body under
//   the same key is 422 idempotency_key_reused);
// - If-Match on PATCH (a missing one is a programming error, caught here before the request; no DELETE takes one);
// - X-CSRF-Token on every state change made with the session cookie.
// Retries (PADR-013): only 409 request_in_progress and 429, after Retry-After, and only for reads and keyed
// writes; a network failure of a keyed write is retried with the same key, because a timeout means "unknown",
// not "failed". No other 4xx is retried, and unkeyed actions (sign-in) are never retried.
import createClient, { type Middleware } from 'openapi-fetch';
import { ApiError, apiErrorFrom } from './errors';
import type { paths } from './schema.gen';
import { sessionStore } from './session';
import { isChange, noteAccepted, noteRefusal } from './standing';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
/**
 * POSTs that take no Idempotency-Key: the auth actions (their answers carry a session secret, which is never stored for
 * replay) and search (a read: it only uses POST so the text travels in the body, never in the address). The held-records
 * search is one too, and is never retried: every use is an audit entry, so a retry would write a second one.
 */
const NO_KEY = new Set([
  '/v1/auth/code',
  '/v1/auth/session',
  '/v1/auth/logout',
  '/v1/auth/switch',
  '/v1/auth/invite',
  // M17-16/17: the operator hand-off; its answer carries a session secret, like a sign-in
  '/v1/auth/handoff',
  // self-serve signup (M11-15/16): like sign-in, an e-mailed code, and the answer to /verify carries a session secret
  '/v1/signup/start',
  '/v1/signup/verify',
  // the invite route declares no key: repeating it is safe by design (a newer invite voids the older link)
  '/v1/memberships/invites',
  '/v1/search',
  '/v1/search/held',
  // M15-IX-5: the inbox search, a read that only uses POST so the words travel in the body
  '/v1/conversations/search',
  // M15-L6: the lead log search, a read that only uses POST so a phone or a name travels in the body
  '/v1/lead-log/search',
  // M15-IX group C: an AI answer is never stored, and the idempotency store must never keep a fingerprint of a saved AI key
  '/v1/conversations/{id}/ai/summary',
  '/v1/conversations/{id}/ai/reply-draft',
  '/v1/conversations/{id}/ai/assist',
  '/v1/ai/keys/{provider}',
  // a try reads and writes nothing (M16-08e): like a search it takes no key, so a 429 is simply asked again
  '/v1/workflows/{id}/try',
]);
/** Here a 401 means "wrong code", "link not valid" or "not signed in yet", not "the session ended". */
const SIGN_IN = new Set([
  '/v1/auth/code',
  '/v1/auth/session',
  '/v1/auth/invite',
  '/v1/auth/handoff',
  '/v1/signup/start',
  '/v1/signup/verify',
]);

export const IDEMPOTENCY_HEADER = 'Idempotency-Key';
export const CSRF_HEADER = 'X-CSRF-Token';
const MAX_ATTEMPTS = 4;
const MAX_WAIT_S = 30;

export interface ApiClientOptions {
  fetch?: (req: Request) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  /** a request was refused 401 outside sign-in: the session has ended */
  onSessionEnded?: () => void;
  /**
   * `true`: a read was refused 403 `second_factor_required`, which on a read can only be the sign-in policy hold (the
   * few writes that use the same code as a ten-minute step-up are worded by their own screens). `false`: the session
   * just verified a second factor, so the hold is over (the screens then read again).
   */
  onPolicyHold?: (held: boolean) => void;
}

/** The answers that prove a second factor for this session (the hold ends when one of them succeeds). */
const VERIFY = new Set(['/v1/me/second-factor/verify', '/v1/me/second-factor/passkey/authenticate/verify']);
/** Reads that stay allowed while a session is held: a refusal there is not the hold. */
const HELD_OK = ['/v1/me/second-factor/', '/v1/auth/'];

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Exponential backoff with full jitter, for network failures that carry no Retry-After. */
const backoffMs = (attempt: number) => Math.random() * Math.min(8_000, 250 * 2 ** attempt);

function retryingFetch(base: (req: Request) => Promise<Response>, sleep: (ms: number) => Promise<void>) {
  return async (req: Request): Promise<Response> => {
    const keyed = req.headers.has(IDEMPOTENCY_HEADER);
    const retryNetwork = SAFE.has(req.method) || keyed;
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await base(req.clone());
      } catch (e) {
        if (!retryNetwork || attempt >= MAX_ATTEMPTS) throw e;
        await sleep(backoffMs(attempt));
        continue;
      }
      // an unkeyed action (sign-in) is answered at once: the person sees "try again in N seconds" (S2)
      if (!retryNetwork || attempt >= MAX_ATTEMPTS || !(await isRetryable(res))) return res;
      const after = Number(res.headers.get('retry-after'));
      // told to wait longer than we would (a day's limit, say): answer now, so the person sees how long, instead of four waits first
      if (Number.isFinite(after) && after > MAX_WAIT_S) return res;
      await sleep(
        Number.isFinite(after) && after > 0 ? Math.min(after, MAX_WAIT_S) * 1000 : backoffMs(attempt),
      );
    }
  };
}

async function isRetryable(res: Response): Promise<boolean> {
  if (res.status === 429) return true;
  if (res.status !== 409) return false;
  return (await apiErrorFrom(res)).code === 'request_in_progress';
}

export function createApiClient(opts: ApiClientOptions = {}) {
  const client = createClient<paths>({
    baseUrl: globalThis.location.origin, // same origin only (PADR-070 §7): the paths already start with /v1
    fetch: retryingFetch(opts.fetch ?? ((r) => globalThis.fetch(r)), opts.sleep ?? defaultSleep),
    credentials: 'same-origin',
  });

  const rules: Middleware = {
    onRequest({ request, schemaPath }) {
      const method = request.method;
      if (SAFE.has(method)) return request;
      // every create, edit, action and unlink is one idempotent write on the server, so each carries a key
      if (!NO_KEY.has(schemaPath) && !request.headers.has(IDEMPOTENCY_HEADER))
        request.headers.set(IDEMPOTENCY_HEADER, crypto.randomUUID());
      // only an edit (merge patch) is version-checked; no DELETE in api/openapi.yaml takes If-Match
      if (method === 'PATCH' && !request.headers.has('If-Match'))
        throw new Error(`${method} ${schemaPath} needs If-Match: pass the version the person was editing`);
      const csrf = sessionStore.get()?.csrfToken;
      if (csrf) request.headers.set(CSRF_HEADER, csrf);
      return request;
    },
    async onResponse({ request, response, schemaPath }) {
      if (response.status === 401 && !SIGN_IN.has(schemaPath)) opts.onSessionEnded?.();
      if (response.ok && VERIFY.has(schemaPath)) opts.onPolicyHold?.(false);
      // the workspace's standing (suspended, maintenance): a refused change shows the bar, an accepted one removes it
      if (response.ok && isChange(request.method, schemaPath)) noteAccepted();
      if ((response.status === 403 || response.status === 503) && !SAFE.has(request.method)) {
        const refused = await apiErrorFrom(response);
        noteRefusal(response.status, refused.code, refused.retryAfter);
      }
      // a read that is answered means the session is not held (any more): another tab verified, or an admin loosened
      // the policy. Without this a late or polling read could keep the dialog open after the hold is over.
      if (response.ok && request.method === 'GET' && !HELD_OK.some((p) => schemaPath.startsWith(p)))
        opts.onPolicyHold?.(false);
      if (
        response.status === 403 &&
        request.method === 'GET' &&
        !HELD_OK.some((p) => schemaPath.startsWith(p))
      ) {
        // read from a clone, so the caller can still read the answer
        if ((await apiErrorFrom(response)).code === 'second_factor_required') opts.onPolicyHold?.(true);
      }
      return undefined;
    },
  };
  client.use(rules);
  return client;
}

export type ApiClient = ReturnType<typeof createApiClient>;

/**
 * Turns an openapi-fetch result into its data or a thrown ApiError, the shape TanStack Query expects.
 * Use for every call: `api.GET('/v1/locations').then(unwrap)`.
 */
export async function unwrap<T>(r: { data?: T; error?: unknown; response: Response }): Promise<T> {
  if (r.response.ok) return r.data as T;
  throw await apiErrorFrom(r.response, r.error);
}

/** The strong ETag the server sent with a record, for If-Match on the next edit. */
export const etagOf = (res: Response): string | null => res.headers.get('etag');

let shared: ApiClient | null = null;
let sessionEnded: () => void = () => {};
let policyHold: (held: boolean) => void = () => {};

/** The app's client; main.tsx sets what happens when the session ends or is held by the sign-in policy. */
export function api(): ApiClient {
  shared ??= createApiClient({
    onSessionEnded: () => sessionEnded(),
    onPolicyHold: (held) => policyHold(held),
  });
  return shared;
}
export function onSessionEnded(fn: () => void): void {
  sessionEnded = fn;
}
export function onPolicyHold(fn: (held: boolean) => void): void {
  policyHold = fn;
}

export { ApiError };
