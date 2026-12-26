// The one fetch client of the operator console (PADR-102 points 2 and 5; contract: .local/m17-plans/ops-api-contract.md,
// later api/ops-openapi.yaml). Same origin only, under /ops/v1, with the session cookie the browser keeps (HttpOnly: this
// code never sees it). What it adds to every request:
// - `X-Ops-CSRF` on every request that is not a read, equal to the `csrfToken` of the last answer that carried one
//   (GET /auth/start before a session, the code check, GET /me and the sign-in answers after);
// - a 401 outside sign-in means the session ended (idle, 8 hours, disabled, signed out elsewhere): `onSessionEnded`;
// - a 403 `step_up_required` opens the one authenticator prompt (`requestStepUp`) and repeats the request ONCE after a
//   good code. Refused again, or the prompt cancelled: the refusal goes back to the caller, never a loop.
// Nothing is retried otherwise: a sign-in code or an action is never sent twice by this client on its own.

export const OPS_BASE = '/ops/v1';
export const CSRF_HEADER = 'X-Ops-CSRF';

const SAFE = new Set(['GET', 'HEAD']);
/** Here a 401 means "not signed in yet" or "the sign-in took too long", not "the session ended". */
const SIGN_IN_PATHS = new Set([
  '/auth/start',
  '/auth/code-request',
  '/auth/code-verify',
  '/auth/totp/enrol/start',
  '/auth/totp/enrol/confirm',
  '/auth/totp/verify',
  '/auth/sign-out',
]);
const STEP_UP_PATH = '/auth/step-up';

export interface FieldProblem {
  field: string;
  code: string;
}

/** A refusal or a failure, by its stable code (the words come from the screen, never from the server). */
export class OpsError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds: number | null;
  readonly errors: FieldProblem[];
  /** the ids a refusal is about (connections, visits, Locations), when it names some (M17-09) */
  readonly ids: string[];
  /** how many records a refusal is about, when it gives a count in place of ids (erasures_not_copied) */
  readonly count: number | null;
  constructor(
    status: number,
    code: string,
    extra: {
      retryAfterSeconds?: number | null;
      errors?: FieldProblem[];
      ids?: string[];
      count?: number | null;
    } = {},
  ) {
    super(code);
    this.name = 'OpsError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = extra.retryAfterSeconds ?? null;
    this.errors = extra.errors ?? [];
    this.ids = extra.ids ?? [];
    this.count = extra.count ?? null;
  }
}

/** The answer of a network failure (no answer at all). */
export const NETWORK = 'network';
/** The person closed the authenticator prompt without a good code. */
export const STEP_UP_CANCELLED = 'step_up_cancelled';

export interface OpsClientDeps {
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  /** the token sent as X-Ops-CSRF; null before the first answer that carried one */
  getCsrf: () => string | null;
  setCsrf: (token: string) => void;
  /** a request outside sign-in was refused 401: the session has ended */
  onSessionEnded: () => void;
  /** opens the authenticator prompt; true after a good code, false when the person cancelled */
  requestStepUp: () => Promise<boolean>;
}

export interface OpsClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
}

async function readJson(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const text = await res.text();
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function problemOf(status: number, body: unknown): OpsError {
  const code = isObject(body) && typeof body.code === 'string' ? body.code : `http_${status}`;
  const retry = isObject(body) && typeof body.retryAfterSeconds === 'number' ? body.retryAfterSeconds : null;
  const errors =
    isObject(body) && Array.isArray(body.errors)
      ? body.errors.filter(
          (e): e is FieldProblem => isObject(e) && typeof e.field === 'string' && typeof e.code === 'string',
        )
      : [];
  const ids =
    isObject(body) && Array.isArray(body.ids)
      ? body.ids.filter((i): i is string => typeof i === 'string').slice(0, 100)
      : [];
  const count =
    isObject(body) && typeof body.count === 'number' && Number.isSafeInteger(body.count) && body.count >= 0
      ? body.count
      : null;
  return new OpsError(status, code, { retryAfterSeconds: retry, errors, ids, count });
}

export function createOpsClient(deps: OpsClientDeps): OpsClient {
  const once = async (
    method: string,
    path: string,
    body: unknown,
  ): Promise<{ res: Response; json: unknown }> => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (!SAFE.has(method)) {
      const token = deps.getCsrf();
      if (token) headers[CSRF_HEADER] = token;
    }
    let res: Response;
    try {
      res = await deps.fetch(`${OPS_BASE}${path}`, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new OpsError(0, NETWORK);
    }
    const json = await readJson(res);
    if (res.ok && isObject(json) && typeof json.csrfToken === 'string') deps.setCsrf(json.csrfToken);
    return { res, json };
  };

  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const verb = method.toUpperCase();
    let { res, json } = await once(verb, path, body);
    if (res.status === 403 && path !== STEP_UP_PATH && isObject(json) && json.code === 'step_up_required') {
      const done = await deps.requestStepUp();
      if (!done) throw new OpsError(403, STEP_UP_CANCELLED);
      ({ res, json } = await once(verb, path, body)); // the one repeat; a second refusal goes to the caller
    }
    if (res.ok) return json as T;
    if (res.status === 401 && !SIGN_IN_PATHS.has(path)) deps.onSessionEnded();
    throw problemOf(res.status, json);
  };

  return {
    request,
    get: <T>(path: string) => request<T>('GET', path),
    post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  };
}
