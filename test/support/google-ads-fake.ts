// A local fake of Google's Data Manager API for the tests of the Google adapter (M16-14b part 1). It stands in for `fetch` through
// the adapter's test seams and keeps what Google would keep (facts m16-14b-facts.md sections 1 to 4): every request as it arrived,
// the events it counted by account, conversion action and transaction id (a repeat is an adjustment, never a second count), the
// requests whose status can be asked, and the requests that hang. Validate-only requests are counted apart and get no status.
// It NEVER touches the network: a request to any other host, a followed redirect or a use of the global `fetch` is recorded in
// `strays`, and `assertClean()` fails the test. Synthetic data only: numbers and tokens are made up; Google's own words are a
// planted marker that must never show up in an answer, an error or a log line.
import { expect, vi } from 'vitest';
import type { AccessProblem, SimBehaviour, SimCheckBehaviour } from '../../src/platform/adresults/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';

export const GOOGLE_FAKE_BASE = 'https://datamanager-fake.example.invalid';
/** a made-up access token (letters, digits, a dot) */
export const GOOGLE_TOKEN = 'ya29.synthetic-access-token-0000000001';
export const CUSTOMER = '1234567890';
export const MANAGER = '9876543210';
/** a conversion action number */
export const ACTION = '7000000001';
/** Google's own words in an error answer: planted, expected nowhere in anything the adapter returns, throws or logs */
export const GOOGLE_TEXT = 'GooglePlantedTextShouldNeverLeak';

export interface GoogleFakeCall {
  readonly method: string;
  readonly url: string;
  /** lower-case header names */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  readonly redirect: string | undefined;
}

export type GoogleReply =
  /** ingest: counted (live) or counted apart (validate-only), 200 with a request id (live) */
  | { readonly kind: 'ok' }
  /** any status and body (an object as JSON, a string as it is); counted only when `counts` */
  | {
      readonly kind: 'reply';
      readonly status: number;
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
      readonly counts?: boolean;
    }
  /** counted, then the connection breaks (the answer is lost) */
  | { readonly kind: 'lose' }
  /** the connection breaks before anything was counted */
  | { readonly kind: 'drop' }
  /** counted; waits for `release` (answers ok) or for the signal */
  | { readonly kind: 'hang' };

/** How the next status question is answered (instead of PROCESSING or SUCCESS). */
export type GoogleStatusReply =
  /** FAILED with these reasons (none: errorCounts missing); `uncount`: Google did not keep the event */
  | { readonly kind: 'failed'; readonly reasons: readonly string[]; readonly uncount: boolean }
  | { readonly kind: 'status'; readonly requestStatus: string }
  | {
      readonly kind: 'reply';
      readonly status: number;
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
    };

/** Google's error body (ERR): `code`, `status`, planted texts, ErrorInfo and BadRequest details. */
export function googleError(
  code: number,
  status: string,
  o: { infoReason?: string; quotaLimit?: string; violations?: readonly string[] } = {},
): unknown {
  const details: unknown[] = [];
  if (o.infoReason !== undefined || o.quotaLimit !== undefined)
    details.push({
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: o.infoReason ?? 'RATE_LIMIT_EXCEEDED',
      domain: 'datamanager.googleapis.com',
      metadata: { ...(o.quotaLimit ? { quota_limit: o.quotaLimit } : {}), note: GOOGLE_TEXT },
    });
  if (o.violations)
    details.push({
      '@type': 'type.googleapis.com/google.rpc.BadRequest',
      fieldViolations: o.violations.map((reason) => ({
        field: 'events[0].ad_identifiers.gclid',
        description: `${GOOGLE_TEXT} description`,
        reason,
      })),
    });
  details.push({
    '@type': 'type.googleapis.com/google.rpc.RequestInfo',
    requestId: `${GOOGLE_TEXT}-request`,
  });
  return { error: { code, message: `${GOOGLE_TEXT} message`, status, details } };
}

export const errorReply = (
  code: number,
  status: string,
  o: Parameters<typeof googleError>[2] = {},
  headers?: Record<string, string>,
): GoogleReply => ({
  kind: 'reply',
  status: code,
  body: googleError(code, status, o),
  ...(headers ? { headers } : {}),
});

const ACCESS: Record<AccessProblem, () => unknown> = {
  expired: () => googleError(401, 'UNAUTHENTICATED'),
  no_permission: () => googleError(403, 'PERMISSION_DENIED', { infoReason: 'PERMISSION_DENIED' }),
  not_found: () => googleError(404, 'NOT_FOUND'),
};
const ACCESS_STATUS: Record<AccessProblem, number> = { expired: 401, no_permission: 403, not_found: 404 };

export interface GoogleFake {
  readonly fetch: typeof fetch;
  readonly calls: GoogleFakeCall[];
  readonly strays: string[];
  will(...replies: GoogleReply[]): void;
  statusWill(...replies: GoogleStatusReply[]): void;
  expireAccess(code?: AccessProblem): void;
  reconnect(): void;
  block(on: boolean): void;
  release(): void;
  hanging(): number;
  /** every request that reached the fake (ingest and status) */
  requests(): number;
  ingests(): number;
  counted(action: string, transactionId: string, mode?: 'live' | 'test'): number;
  /** every taken request is done: its status answers SUCCESS */
  settleTaken(): void;
  /** the click id of the last ingested event, as Google read it */
  lastId(): string | null;
  /** the last ingest body, parsed */
  lastBody(): Record<string, unknown>;
  assertClean(): void;
}

const lower = (h: ConstructorParameters<typeof Headers>[0] | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!h) return out;
  new Headers(h).forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
};
const abortError = () => new DOMException('The operation was aborted', 'AbortError');
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Also puts a trap on the global `fetch` for as long as the fake lives: a use of it is a stray, never a real call. */
export function googleFake(_clock: TestClock): GoogleFake {
  const calls: GoogleFakeCall[] = [];
  const strays: string[] = [];
  const queue: GoogleReply[] = [];
  const statusQueue: GoogleStatusReply[] = [];
  let access: AccessProblem | null = null;
  let blocked = false;
  const counts = new Map<string, number>();
  const testCounts = new Map<string, number>();
  /** request id -> the event key, whether this request counted it, and whether Google has finished */
  const taken = new Map<string, { key: string; first: boolean; done: boolean }>();
  const hangs: { release: () => void }[] = [];
  let last: Record<string, unknown> | null = null;
  let seq = 0;

  const trap = vi.fn(async (input: unknown) => {
    strays.push(`the global fetch was used: ${String(input)}`);
    throw new Error('the global fetch is trapped in tests');
  });
  vi.stubGlobal('fetch', trap);

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  /** Counts a live event once per account, action and transaction id; answers whether this one counted it. */
  const count = (key: string, test: boolean): boolean => {
    const map = test ? testCounts : counts;
    const had = map.get(key) ?? 0;
    if (had > 0) return false; // a repeat is an adjustment, never a second count (facts 4)
    map.set(key, 1);
    return true;
  };
  const okIngest = (key: string, test: boolean, counted: boolean): Response => {
    if (test) return json(200, {}); // validate-only: nothing stored, no status to ask for
    seq += 1;
    const requestId = `req-synthetic-${seq}`;
    taken.set(requestId, { key, first: counted, done: false });
    return json(200, { requestId, extra: GOOGLE_TEXT });
  };

  const fake: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = lower(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : null;
    if (!url.startsWith(`${GOOGLE_FAKE_BASE}/`)) {
      strays.push(`another host: ${url}`);
      throw new Error('another host than the fake');
    }
    calls.push({ method, url, headers, body, redirect: init?.redirect });
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw abortError();
    if (headers.authorization !== `Bearer ${GOOGLE_TOKEN}`)
      return json(401, googleError(401, 'UNAUTHENTICATED'));
    const u = new URL(url);

    if (method === 'GET' && u.pathname === '/v1/requestStatus:retrieve') {
      if (access) return json(ACCESS_STATUS[access], ACCESS[access]());
      const id = u.searchParams.get('requestId') ?? '';
      const t = taken.get(id);
      const r = statusQueue.shift();
      if (r?.kind === 'reply') return json(r.status, r.body ?? {}, r.headers ?? {});
      if (!t) return json(400, googleError(400, 'INVALID_ARGUMENT', { violations: ['INVALID_REQUEST_ID'] }));
      const per = (requestStatus: string, extra: Obj = {}) =>
        json(200, { requestStatusPerDestination: [{ destination: {}, requestStatus, ...extra }] });
      if (r?.kind === 'status') return per(r.requestStatus);
      if (r?.kind === 'failed') {
        if (r.uncount) {
          taken.delete(id);
          if (t.first) counts.delete(t.key);
        }
        return per(
          'FAILED',
          r.reasons.length === 0
            ? {}
            : { errorInfo: { errorCounts: r.reasons.map((reason) => ({ reason, recordCount: '1' })) } },
        );
      }
      return per(t.done ? 'SUCCESS' : 'PROCESSING');
    }

    if (method !== 'POST' || u.pathname !== '/v1/events:ingest')
      return json(404, googleError(404, 'NOT_FOUND'));
    if (headers['content-type'] !== 'application/json')
      return json(400, googleError(400, 'INVALID_ARGUMENT'));
    let req: unknown;
    try {
      req = JSON.parse(body ?? '');
    } catch {
      return json(400, googleError(400, 'INVALID_ARGUMENT'));
    }
    const dest = isObj(req) && Array.isArray(req.destinations) ? req.destinations : [];
    const events = isObj(req) && Array.isArray(req.events) ? req.events : [];
    const d = dest[0];
    const e = events[0];
    if (
      dest.length !== 1 ||
      events.length !== 1 ||
      !isObj(d) ||
      !isObj(e) ||
      typeof e.transactionId !== 'string'
    )
      return json(400, googleError(400, 'INVALID_ARGUMENT'));
    last = req as Record<string, unknown>;
    const test = isObj(req) && req.validateOnly === true;
    const op = isObj(d.operatingAccount) ? String(d.operatingAccount.accountId) : '';
    const key = `${op}|${String(d.productDestinationId)}|${e.transactionId}`;

    let reply = queue.shift();
    if (!reply && access) return json(ACCESS_STATUS[access], ACCESS[access]());
    if (!reply && blocked) reply = errorReply(400, 'FAILED_PRECONDITION', { infoReason: 'NOT_ALLOWLISTED' });
    reply ??= { kind: 'ok' };
    switch (reply.kind) {
      case 'ok':
        return okIngest(key, test, count(key, test));
      case 'lose':
        count(key, test);
        throw new TypeError('fetch failed');
      case 'drop':
        throw new TypeError('fetch failed', { cause: new Error('socket closed') });
      case 'hang': {
        const counted = count(key, test);
        return await new Promise<Response>((resolve, reject) => {
          const entry = { release: () => resolve(okIngest(key, test, counted)) };
          hangs.push(entry);
          signal?.addEventListener('abort', () => {
            hangs.splice(hangs.indexOf(entry), 1);
            reject(abortError());
          });
        });
      }
      case 'reply': {
        if (reply.counts) count(key, test);
        if (reply.status >= 300 && reply.status < 400) {
          if (init?.redirect === 'error') throw new TypeError('redirect mode is set to error');
          strays.push('a redirect was followed');
          throw new Error('a redirect must not be followed');
        }
        return json(reply.status, reply.body ?? {}, reply.headers ?? {});
      }
    }
  };

  const total = (map: Map<string, number>, action: string, id: string) => {
    let n = 0;
    for (const [k, v] of map) {
      const [, a, t] = k.split('|');
      if (a === action && t === id) n += v;
    }
    return n;
  };

  return {
    fetch: fake,
    calls,
    strays,
    will: (...r) => queue.push(...r),
    statusWill: (...r) => statusQueue.push(...r),
    expireAccess: (code = 'expired') => {
      access = code;
    },
    reconnect: () => {
      access = null;
    },
    block: (on) => {
      blocked = on;
    },
    release: () => {
      for (const h of hangs.splice(0)) h.release();
    },
    hanging: () => hangs.length,
    requests: () => calls.length,
    ingests: () => calls.filter((c) => c.method === 'POST').length,
    counted: (action, id, mode = 'live') => total(mode === 'test' ? testCounts : counts, action, id),
    settleTaken: () => {
      for (const t of taken.values()) t.done = true;
    },
    lastId: () => {
      const e = last && Array.isArray(last.events) ? last.events[0] : undefined;
      const ids = isObj(e) && isObj(e.adIdentifiers) ? Object.values(e.adIdentifiers) : [];
      return typeof ids[0] === 'string' ? ids[0] : null;
    },
    lastBody: () => {
      if (!last) throw new Error('no ingest request reached the fake');
      return last;
    },
    assertClean: () => {
      expect(strays, 'nothing went anywhere but the fake').toEqual([]);
      expect(trap).not.toHaveBeenCalled();
    },
  };
}

/** The fake's reply for each behaviour of the simulator (for the shared contract). */
export function replyOf(b: SimBehaviour, now: Date): GoogleReply {
  switch (b.kind) {
    case 'accept':
    case 'take':
      return { kind: 'ok' };
    case 'lose':
      return { kind: 'lose' };
    case 'hang':
      return { kind: 'hang' };
    case 'busy': {
      // a 5xx without a readable Google error: Google may have taken it
      if (b.taken === 'maybe')
        return { kind: 'reply', status: 502, body: '<html>bad gateway</html>', counts: true };
      const seconds = b.retryAt ? Math.round((b.retryAt.getTime() - now.getTime()) / 1000) : 0;
      return errorReply(
        429,
        'RESOURCE_EXHAUSTED',
        { quotaLimit: 'IngestionMutateRequestsPerMinutePerProject' },
        b.retryAt ? { 'retry-after': String(seconds) } : undefined,
      );
    }
    case 'later':
      return errorReply(400, 'INVALID_ARGUMENT', {
        infoReason: 'INVALID_ARGUMENT',
        violations: ['CONVERSION_ACTION_TOO_RECENTLY_CREATED'],
      });
    case 'refuse':
      return errorReply(400, 'INVALID_ARGUMENT', { infoReason: 'INVALID_ARGUMENT', violations: [b.code] });
    case 'daily_limit':
      // Google documents only per-project limits: it has no daily limit of one account to play
      if (b.scope === 'account') throw new Error('Google has no daily limit per account');
      return errorReply(429, 'RESOURCE_EXHAUSTED', { quotaLimit: 'IngestionMutateRequestsPerDayPerProject' });
  }
}

/** The fake's status answer for each check behaviour of the simulator. */
export function statusReplyOf(b: SimCheckBehaviour): GoogleStatusReply {
  switch (b.kind) {
    case 'later':
      return { kind: 'failed', reasons: ['PROCESSING_ERROR_REASON_TOO_RECENT_CLICK'], uncount: true };
    case 'refuse':
      return { kind: 'failed', reasons: [b.code], uncount: true };
    case 'not_known':
      return {
        kind: 'failed',
        reasons: ['PROCESSING_ERROR_REASON_DUPLICATE_TRANSACTION_ID'],
        uncount: false,
      };
    case 'busy':
      return {
        kind: 'reply',
        status: 429,
        body: googleError(429, 'RESOURCE_EXHAUSTED', {
          quotaLimit: 'RequestStatusRequestsPerMinutePerProject',
        }),
      };
  }
}
