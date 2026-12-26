// M16-14c: the Google Ads API, for "Pick from a list" only: READING account names and conversion actions, nothing else
// (facts .local/m16-plans/m16-14c-google-facts.md, read 2026-12-26; outline m16-14c section 3).
//
// Google has no read-only scope: the `adwords` scope a person grants allows writing. So reading only is held HERE, by code:
//   * exactly two calls exist: GET /v26/customers:listAccessibleCustomers and POST /v26/customers/{10 digits}/googleAds:search;
//     every address is built by `pathOf` from that list and checked again before the request. No `:mutate`, no upload, no other
//     service, no free query text: `search` takes the NAME of one of three fixed queries (GOOGLE_ADS_QUERIES).
//   * one fixed host (googleads.googleapis.com), the version in one constant (v26 ends November 2027; v27 is due January 2027),
//     no developer-token header (it ended 2026-09-09), `login-customer-id` only when a manager is named.
//   * Google's real host from production only (as meta.ts and google.ts); a test seam only in development and test; a simulator
//     for development (`createSimulatedGoogleAdsRead`).
//   * one deadline per call, redirects refused, the answer capped and read through a whitelist of named fields. Google's own
//     error text is never read out, logged or answered: every answer is one of the closed kinds below.
//   * Nothing is stored and nothing is logged here (no logger in this file): ids and names are a business's data.
import type { Clock } from '../clock/index.ts';
import { isDevelopmentEnv, isProductionEnv } from '../config/index.ts';
import { AdResultsError } from './errors.ts';

export const GOOGLE_ADS_HOST = 'https://googleads.googleapis.com';
export const GOOGLE_ADS_API_VERSION = 'v26';
const TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 2_000_000;
/** pages of one search followed at most (10,000 rows each; next pages cost no operation) */
const MAX_PAGES = 3;

/** The three questions we ever ask (facts 3b-3d). The text is fixed; a caller names one. */
export const GOOGLE_ADS_QUERIES = {
  clients:
    'SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, customer_client.level, ' +
    'customer_client.status, customer_client.test_account, customer_client.hidden FROM customer_client ' +
    "WHERE customer_client.status = 'ENABLED'",
  conversion_owner:
    'SELECT customer.conversion_tracking_setting.google_ads_conversion_customer, ' +
    'customer.conversion_tracking_setting.conversion_tracking_status FROM customer',
  conversion_actions:
    'SELECT conversion_action.id, conversion_action.name, conversion_action.status, conversion_action.type, ' +
    'conversion_action.category, conversion_action.counting_type, conversion_action.click_through_lookback_window_days ' +
    "FROM conversion_action WHERE conversion_action.status = 'ENABLED'",
} as const;
export type GoogleAdsQueryName = keyof typeof GOOGLE_ADS_QUERIES;

const DIGITS10 = /^[0-9]{10}$/;
/** The only two addresses: anything else is refused before a request is made. */
export function pathOf(
  call: { readonly kind: 'accessible' } | { readonly kind: 'search'; readonly customerId: string },
): string {
  if (call.kind === 'accessible') return `/${GOOGLE_ADS_API_VERSION}/customers:listAccessibleCustomers`;
  if (!DIGITS10.test(call.customerId)) throw new AdResultsError('invalid_message');
  return `/${GOOGLE_ADS_API_VERSION}/customers/${call.customerId}/googleAds:search`;
}
const ALLOWED_PATH = new RegExp(
  `^/${GOOGLE_ADS_API_VERSION}/customers(:listAccessibleCustomers|/[0-9]{10}/googleAds:search)$`,
);

export interface GoogleAdsClient {
  readonly id: string;
  readonly name: string;
  readonly manager: boolean;
  readonly level: number;
  readonly testAccount: boolean;
}
export interface GoogleConversionOwner {
  /** the account that owns the conversion actions (a manager with cross-account tracking), or null when none is set */
  readonly ownerId: string | null;
}
export interface GoogleConversionAction {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly category: string;
  readonly countingType: string;
  readonly clickWindowDays: number | null;
}

/** Closed: every Google answer ends in one of these. */
export type GoogleAdsReadAnswer<T> =
  | { readonly kind: 'ok'; readonly value: T; readonly truncated: boolean }
  /** the token lacks the Google Ads scope, or the person may not see that account */
  | { readonly kind: 'access_missing' }
  /** a manager account demands 2-step verification of the person (TWO_STEP_VERIFICATION_NOT_ENROLLED) */
  | { readonly kind: 'two_step_needed' }
  /** the project's operations of the day are used up (RESOURCE_EXHAUSTED, 429) */
  | { readonly kind: 'used_up'; readonly retryAt: Date | null }
  | { readonly kind: 'no_answer' }
  /** our own project or request is refused (not approved for real accounts, a bad query): an operations matter */
  | { readonly kind: 'unusable' };

export interface GoogleAdsRead {
  accessibleCustomers(accessToken: string): Promise<GoogleAdsReadAnswer<string[]>>;
  clients(accessToken: string, customerId: string): Promise<GoogleAdsReadAnswer<GoogleAdsClient[]>>;
  conversionOwner(
    accessToken: string,
    customerId: string,
    loginCustomerId: string | null,
  ): Promise<GoogleAdsReadAnswer<GoogleConversionOwner>>;
  conversionActions(
    accessToken: string,
    customerId: string,
    loginCustomerId: string | null,
  ): Promise<GoogleAdsReadAnswer<GoogleConversionAction[]>>;
}

/** TESTS ONLY, refused unless NODE_ENV is development or test. */
export interface GoogleAdsReadSeams {
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, max = 255): string => (typeof v === 'string' ? v.slice(0, max) : '');
const digitsOf = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
  const m = /^(?:customers\/)?([0-9]{10})$/.exec(s);
  return m?.[1] ?? null;
};
const idOf = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
  return /^[0-9]{1,20}$/.test(s) ? s : null;
};
const ENUM = /^[A-Z_]{1,64}$/;
const enumOf = (v: unknown): string => (typeof v === 'string' && ENUM.test(v) ? v : 'UNKNOWN');

function way(seams: GoogleAdsReadSeams | undefined): { base: string; doFetch: typeof fetch } {
  if (seams === undefined) {
    if (!isProductionEnv()) throw new AdResultsError('refused_outside_production');
    return { base: GOOGLE_ADS_HOST, doFetch: fetch };
  }
  if (!isDevelopmentEnv()) throw new AdResultsError('refused_in_production');
  const base = (seams.baseUrl ?? GOOGLE_ADS_HOST).replace(/\/+$/, '');
  if (!/^https:\/\/[^/]+$/.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base))
    throw new AdResultsError('unusable');
  return { base, doFetch: seams.fetch ?? fetch };
}

async function readCapped(res: Response): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ANSWER_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function retryAfter(h: Headers, now: number): Date | null {
  const v = h.get('retry-after');
  if (!v || !/^[0-9]{1,6}$/.test(v)) return null;
  return new Date(now + Number(v) * 1000);
}

type Failure = Exclude<GoogleAdsReadAnswer<never>, { kind: 'ok' }>;
/** Google's error answer, classified by its status and named codes only; its text never leaves this function. */
function failureOf(status: number, raw: string | null, headers: Headers, now: Date): Failure {
  const named = (code: string) => raw?.includes(code) === true;
  if (status === 429 || named('RESOURCE_EXHAUSTED'))
    return { kind: 'used_up', retryAt: retryAfter(headers, now.getTime()) };
  if (status >= 500) return { kind: 'no_answer' };
  if (named('TWO_STEP_VERIFICATION_NOT_ENROLLED')) return { kind: 'two_step_needed' };
  if (named('CLOUD_PROJECT_NOT_APPROVED') || named('DEVELOPER_TOKEN')) return { kind: 'unusable' };
  if (status === 401 || status === 403 || status === 404) return { kind: 'access_missing' };
  if (named('CUSTOMER_NOT_FOUND') || named('INVALID_CUSTOMER_ID')) return { kind: 'access_missing' };
  return { kind: 'unusable' };
}

/** `clock`: Google's Retry-After is counted from the platform clock. */
export function createGoogleAdsRead(o: {
  readonly clock: Clock;
  readonly testSeams?: GoogleAdsReadSeams;
}): GoogleAdsRead {
  async function call(
    path: string,
    init: { method: 'GET' | 'POST'; token: string; login?: string | null; body?: Obj },
  ): Promise<{ ok: true; body: Obj } | { ok: false; failure: Failure }> {
    if (!ALLOWED_PATH.test(path)) throw new AdResultsError('invalid_message'); // never a call but the two
    if (!/^[\x21-\x7e]{10,4096}$/.test(init.token)) return { ok: false, failure: { kind: 'access_missing' } };
    const { base, doFetch } = way(o.testSeams);
    const headers: Record<string, string> = {
      authorization: `Bearer ${init.token}`,
      accept: 'application/json',
    };
    if (init.body) headers['content-type'] = 'application/json';
    if (init.login) headers['login-customer-id'] = init.login;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      let res: Response;
      try {
        res = await doFetch(`${base}${path}`, {
          method: init.method,
          headers,
          ...(init.body ? { body: JSON.stringify(init.body) } : {}),
          signal: ctl.signal,
          redirect: 'error',
        });
      } catch {
        return { ok: false, failure: { kind: 'no_answer' } };
      }
      const raw = await readCapped(res);
      if (res.status !== 200)
        return { ok: false, failure: failureOf(res.status, raw, res.headers, o.clock.now()) };
      try {
        const body = raw === null || raw === '' ? undefined : (JSON.parse(raw) as unknown);
        return isObj(body) ? { ok: true, body } : { ok: false, failure: { kind: 'no_answer' } };
      } catch {
        return { ok: false, failure: { kind: 'no_answer' } };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** One fixed query, its pages followed up to MAX_PAGES; the rows as Google gave them, read by the caller's whitelist. */
  async function search(
    token: string,
    customerId: string,
    name: GoogleAdsQueryName,
    login: string | null,
  ): Promise<{ ok: true; rows: Obj[]; truncated: boolean } | { ok: false; failure: Failure }> {
    const rows: Obj[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body: Obj = { query: GOOGLE_ADS_QUERIES[name], ...(pageToken ? { pageToken } : {}) };
      const r = await call(pathOf({ kind: 'search', customerId }), { method: 'POST', token, login, body });
      if (!r.ok) return r;
      const results = Array.isArray(r.body.results) ? r.body.results : [];
      for (const x of results) if (isObj(x)) rows.push(x);
      const next = r.body.nextPageToken;
      if (typeof next !== 'string' || next === '' || next.length > 2048)
        return { ok: true, rows, truncated: false };
      pageToken = next;
    }
    return { ok: true, rows, truncated: true };
  }

  return {
    async accessibleCustomers(token) {
      const r = await call(pathOf({ kind: 'accessible' }), { method: 'GET', token });
      if (!r.ok) return r.failure;
      const names = Array.isArray(r.body.resourceNames) ? r.body.resourceNames : [];
      const ids = names.map(digitsOf).filter((x): x is string => x !== null);
      return { kind: 'ok', value: [...new Set(ids)], truncated: false };
    },
    async clients(token, customerId) {
      // the account itself is the one asked through (login-customer-id = the same account, facts 3b)
      const r = await search(token, customerId, 'clients', customerId);
      if (!r.ok) return r.failure;
      const value: GoogleAdsClient[] = [];
      for (const row of r.rows) {
        const c = isObj(row.customerClient) ? row.customerClient : {};
        const id = digitsOf(c.id);
        if (!id || c.hidden === true) continue;
        value.push({
          id,
          name: text(c.descriptiveName),
          manager: c.manager === true,
          level: typeof c.level === 'number' ? c.level : Number(c.level ?? 0) || 0,
          testAccount: c.testAccount === true,
        });
      }
      return { kind: 'ok', value, truncated: r.truncated };
    },
    async conversionOwner(token, customerId, login) {
      const r = await search(token, customerId, 'conversion_owner', login);
      if (!r.ok) return r.failure;
      const c = isObj(r.rows[0]?.customer) ? (r.rows[0]?.customer as Obj) : {};
      const s = isObj(c.conversionTrackingSetting) ? c.conversionTrackingSetting : {};
      return { kind: 'ok', value: { ownerId: digitsOf(s.googleAdsConversionCustomer) }, truncated: false };
    },
    async conversionActions(token, customerId, login) {
      const r = await search(token, customerId, 'conversion_actions', login);
      if (!r.ok) return r.failure;
      const value: GoogleConversionAction[] = [];
      for (const row of r.rows) {
        const a = isObj(row.conversionAction) ? row.conversionAction : {};
        const id = idOf(a.id);
        if (!id) continue;
        const days = Number(a.clickThroughLookbackWindowDays);
        value.push({
          id,
          name: text(a.name),
          type: enumOf(a.type),
          category: enumOf(a.category),
          countingType: enumOf(a.countingType),
          clickWindowDays: Number.isInteger(days) && days > 0 ? days : null,
        });
      }
      return { kind: 'ok', value, truncated: r.truncated };
    },
  };
}

/**
 * Development and tests: Google's lists made up, no request at all. A manager 1000000001 over 1000000002 (whose conversions it owns,
 * cross-account tracking) and a direct account 1000000003 with its own. A token that reads `sim_no_adwords...` lacks the scope.
 */
export function createSimulatedGoogleAdsRead(): GoogleAdsRead {
  const missing = (t: string) => t.startsWith('sim_no_adwords');
  const ok = <T>(value: T) => ({ kind: 'ok' as const, value, truncated: false });
  const CLIENTS: Record<string, GoogleAdsClient[]> = {
    '1000000001': [
      { id: '1000000001', name: 'Synthetic manager', manager: true, level: 0, testAccount: false },
      { id: '1000000002', name: 'Synthetic branch', manager: false, level: 1, testAccount: false },
    ],
    '1000000003': [
      { id: '1000000003', name: 'Synthetic direct', manager: false, level: 0, testAccount: false },
    ],
  };
  const OWNER: Record<string, string> = {
    '1000000001': '1000000001',
    '1000000002': '1000000001',
    '1000000003': '1000000003',
  };
  return {
    accessibleCustomers: async (t) =>
      missing(t) ? { kind: 'access_missing' } : ok(['1000000001', '1000000003']),
    clients: async (t, id) => (missing(t) ? { kind: 'access_missing' } : ok(CLIENTS[id] ?? [])),
    conversionOwner: async (t, id) =>
      missing(t) || !OWNER[id] ? { kind: 'access_missing' } : ok({ ownerId: OWNER[id] ?? null }),
    conversionActions: async (t, id) =>
      missing(t) || !OWNER[id]
        ? { kind: 'access_missing' }
        : ok([
            {
              id: `7${id.slice(1)}`,
              name: 'Synthetic lead',
              type: 'UPLOAD_CLICKS',
              category: 'QUALIFIED_LEAD',
              countingType: 'ONE_PER_CLICK',
              clickWindowDays: 90,
            },
            {
              id: `8${id.slice(1)}`,
              name: 'Synthetic page view',
              type: 'WEBPAGE',
              category: 'PAGE_VIEW',
              countingType: 'MANY_PER_CLICK',
              clickWindowDays: 30,
            },
          ]),
  };
}
