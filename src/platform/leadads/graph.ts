// The Meta Graph adapter of LeadAdsChannel (PADR-045; M5-02). The only place that knows Graph's URLs and field names
// for lead ads. Wire names come from docs/status/META-LEADADS-FACTS.md; nothing was called live.
//
// Rules that hold for every call:
//   * The Page token goes in the Authorization header only, never in a URL. Graph's `paging.next` links are never
//     followed (they are full URLs chosen by the answer); the next page is asked for with our own URL and the cursor.
//   * Every answer is read through a whitelist of named fields; the raw body is dropped in the same function.
//   * Errors are classified by the numeric Graph error code and HTTP status only; the error text is never read out,
//     quoted or kept.
//   * Every call is a read or an idempotent subscription, so nothing here is "maybe sent"; it is never retried here.
//   * Nothing is logged here. There is no logger in this file on purpose.
import type { Clock } from '../clock/index.ts';
import type { SecretStore } from '../secrets/index.ts';
import { SecretError } from '../secrets/index.ts';
import { LeadAdsError, type LeadAdsErrorCode } from './errors.ts';
import type {
  FormQuestion,
  FormStatus,
  Lead,
  LeadAdsChannel,
  LeadAnswer,
  LeadConsent,
  LeadForm,
  LeadPage,
  LeadPointer,
  UsageObserver,
} from './types.ts';

export const GRAPH_BASE_URL = 'https://graph.facebook.com';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 50;
const MAX_ANSWER_BYTES = 1_048_576;
const MAX_ANSWERS = 200;
const MAX_VALUES = 50;
const MAX_VALUE_CHARS = 2_000;
/** The lead access check tries at most this many listed forms past stale ones (each try is one call). */
const MAX_ACCESS_FORMS = 25;
const ID = /^[0-9A-Za-z_]{1,64}$/;
const VERSION = /^v\d{1,3}\.\d{1,2}$/;
/** Graph's multi-id read (`?ids=`) takes at most 50 ids per call. */
export const MAX_AD_NAME_IDS = 50;
/** A list asks only for what a pointer needs: no answers, no consents (data minimisation, M5-02 review). */
const POINTER_FIELDS = 'id,created_time,form_id,ad_id';
// M15-S111: `campaign_name`, `adset_name` and `ad_name` are fields of the Lead node (Meta's UserLeadGenInfo reference: "Campaign
// name for the Lead Ad", "Ad Set name for the Lead Ad", "Ad name for the Lead Ad"); read in the same call, no new one
const LEAD_FIELDS =
  'id,created_time,form_id,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,is_organic,field_data,custom_disclaimer_responses';
/**
 * The same read without the three names (the fields before M15-S111). The names must never stop a lead coming in: when the
 * read with them is refused as a permission error (Graph #10, #200-#299) or an invalid request (#100, e.g. a field that
 * does not exist on this version), it is asked once more without them and the lead comes in with its ids only.
 */
const LEAD_FIELDS_IDS_ONLY =
  'id,created_time,form_id,ad_id,adset_id,campaign_id,is_organic,field_data,custom_disclaimer_responses';
const NAMES_REFUSED: ReadonlySet<LeadAdsErrorCode> = new Set(['permission_missing', 'invalid_request']);
/** the longest ad name kept (inquiry.first_touch's check, schema 111); a longer one is left out, never cut */
const MAX_AD_NAME = 400;

export interface GraphOptions {
  /** The Graph API version, from configuration (v27.0 on 2026-11-23; Meta moves it about yearly). */
  readonly version: string;
  /** The platform's own Meta app id: a Page subscription to another app is not ours. */
  readonly appId: string;
  /** Resolved on each call, so the stored token is read only when it is used and never held. */
  readonly token: () => Promise<string>;
  readonly clock: Clock;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly pageSize?: number;
  /** A list stops after this many pages: leads report `complete: false`, forms are refused as unavailable. */
  readonly maxPages?: number;
  readonly onUsage?: UsageObserver;
  /**
   * M15-S111: told the error code (ours, never Graph's text) when a lead read with the ad names was refused and was asked
   * again without them; the caller logs it. An observer that throws changes nothing.
   */
  readonly onAdNamesRefused?: (code: LeadAdsErrorCode) => void;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 255): string | undefined =>
  typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined;
/** A campaign, ad set or ad name: trimmed, 1-400 characters, no control character; anything else is null. */
const adNameOf = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  return t.length > 0 && t.length <= MAX_AD_NAME && !/[\u0000-\u001f\u007f]/.test(t) ? t : null;
};
const named = <K extends string>(key: K, v: unknown): Partial<Record<K, string>> => {
  const n = adNameOf(v);
  return n === null ? {} : ({ [key]: n } as Record<K, string>);
};
const idOf = (v: unknown): string | undefined => {
  const s = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : str(v, 64);
  return s !== undefined && ID.test(s) ? s : undefined;
};

/** Graph's times: ISO 8601 with a `+0000` offset (no colon), or Unix seconds. */
export function parseGraphTime(v: unknown): Date | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Date(v * 1000);
  if (typeof v !== 'string' || v.length > 40) return undefined;
  const iso = v.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(iso)) return undefined;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Graph error codes to ours (Graph's error handling and rate limiting references). */
export function classifyGraphError(
  status: number,
  code: number | undefined,
  subcode: number | undefined,
): LeadAdsErrorCode {
  if (code === 190 || code === 102) return 'auth_failed';
  if (code === 10 || (code !== undefined && code >= 200 && code <= 299)) return 'permission_missing';
  if (
    code === 4 ||
    code === 17 ||
    code === 32 ||
    code === 341 ||
    code === 613 ||
    (code !== undefined && code >= 80000 && code <= 80099)
  )
    return 'rate_limited';
  if (code === 803 || (code === 100 && subcode === 33)) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status === 401) return 'auth_failed';
  if (status === 403) return 'permission_missing';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'unavailable';
  return 'invalid_request';
}

interface CallOptions {
  readonly query?: Readonly<Record<string, string>>;
  readonly form?: Readonly<Record<string, string>>;
  /** no request starts after it, and none runs past it */
  readonly deadline?: Date | undefined;
  /** a token already read for this operation (several calls, one read of the secret) */
  readonly token?: string;
}

export function createGraphLeadAds(opts: GraphOptions): LeadAdsChannel {
  const base = (opts.baseUrl ?? GRAPH_BASE_URL).replace(/\/+$/, '');
  // the token goes to this address only: https, or plain http to the local machine for tests; never named in an error
  if (!/^https:\/\/[^/]+$/.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base))
    throw new Error('leadads: the base address must be https');
  if (!VERSION.test(opts.version)) throw new Error('leadads: the Graph version must look like v27.0');
  if (!ID.test(opts.appId)) throw new Error('leadads: the app id is not a Graph id');
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pageSize = opts.pageSize ?? DEFAULT_PAGE_SIZE;
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;

  const checkId = (v: string): string => {
    if (!ID.test(v)) throw new LeadAdsError('invalid_request');
    return v;
  };

  async function readToken(): Promise<string> {
    try {
      return await opts.token();
    } catch {
      throw new LeadAdsError('auth_failed'); // the stored token could not be read: nothing was asked
    }
  }

  /** One HTTP call. Returns the parsed JSON (never kept by the caller) or throws a LeadAdsError. */
  async function call(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    o: CallOptions = {},
  ): Promise<unknown> {
    // the caller's time comes first: after its deadline nothing is asked and the secret is not even read
    let budget = timeoutMs;
    if (o.deadline) {
      budget = Math.min(timeoutMs, o.deadline.getTime() - opts.clock.now().getTime());
      if (budget <= 0) throw new LeadAdsError('unavailable');
    }
    const token = o.token ?? (await readToken());
    const url = new URL(`${base}/${opts.version}/${path}`);
    for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json' };
    let body: string | undefined;
    if (o.form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(o.form).toString();
    }

    // ONE deadline for the whole exchange, reading the answer included
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), budget);
    try {
      let res: Response;
      try {
        res = await doFetch(url, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          signal: ctl.signal,
          redirect: 'error', // a redirect could carry the token elsewhere
        });
      } catch {
        throw new LeadAdsError('unavailable');
      }
      observe(res.headers);
      const ok = res.status >= 200 && res.status < 300;
      let parsed: unknown;
      try {
        const text = await readCapped(res, MAX_ANSWER_BYTES);
        parsed = text === '' ? undefined : (JSON.parse(text) as unknown);
      } catch {
        // an unreadable success is unavailable; an unreadable error is still classified by its status below
        if (ok) throw new LeadAdsError('unavailable');
        parsed = undefined;
      }
      if (ok) return parsed;
      const err = isObj(parsed) && isObj(parsed.error) ? parsed.error : undefined;
      const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : undefined);
      const code = classifyGraphError(res.status, num(err?.code), num(err?.error_subcode));
      throw new LeadAdsError(code, code === 'rate_limited' ? { retryAt: retryAt(res.headers) } : {});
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

  /** Graph's usage headers: percent of the app's limit (`x-app-usage`) and of the business use case. */
  function usagePercent(h: Headers): number | undefined {
    let max: number | undefined;
    const take = (o: unknown) => {
      if (!isObj(o)) return;
      for (const k of ['call_count', 'total_time', 'total_cputime']) {
        const n = o[k];
        if (typeof n === 'number' && Number.isFinite(n)) max = Math.max(max ?? 0, n);
      }
    };
    try {
      const app = h.get('x-app-usage');
      if (app) take(JSON.parse(app));
      const buc = h.get('x-business-use-case-usage');
      if (buc) {
        const all = JSON.parse(buc) as unknown;
        if (isObj(all)) for (const list of Object.values(all)) if (Array.isArray(list)) list.forEach(take);
      }
    } catch {
      return max;
    }
    return max;
  }
  function observe(h: Headers): void {
    if (!opts.onUsage) return;
    const percent = usagePercent(h);
    if (percent === undefined) return;
    try {
      opts.onUsage({ percent });
    } catch {
      // an observer that fails must never turn an answer we already have into an error
    }
  }
  function retryAt(h: Headers): Date {
    let minutes = 0;
    try {
      const buc = h.get('x-business-use-case-usage');
      const all = buc ? (JSON.parse(buc) as unknown) : undefined;
      if (isObj(all))
        for (const list of Object.values(all))
          if (Array.isArray(list))
            for (const o of list) {
              const m = isObj(o) ? o.estimated_time_to_regain_access : undefined;
              if (typeof m === 'number' && Number.isFinite(m) && m > minutes) minutes = Math.min(m, 24 * 60);
            }
    } catch {
      minutes = 0;
    }
    return new Date(opts.clock.now().getTime() + Math.max(minutes, 1) * 60_000);
  }

  // --- whitelist parsers: each returns new objects made only of named fields -------------------------------------
  function parseLead(v: unknown): Lead {
    if (!isObj(v)) throw new LeadAdsError('unavailable');
    const leadId = idOf(v.id);
    const formId = idOf(v.form_id);
    const createdAt = parseGraphTime(v.created_time);
    if (!leadId || !formId || !createdAt) throw new LeadAdsError('unavailable');
    const answers: LeadAnswer[] = [];
    for (const f of Array.isArray(v.field_data) ? v.field_data.slice(0, MAX_ANSWERS) : []) {
      const key = isObj(f) ? str(f.name, 200) : undefined;
      if (!key || !isObj(f)) continue;
      const values = (Array.isArray(f.values) ? f.values : [])
        .slice(0, MAX_VALUES)
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.slice(0, MAX_VALUE_CHARS));
      answers.push({ key, values });
    }
    const consents: LeadConsent[] = [];
    for (const c of Array.isArray(v.custom_disclaimer_responses)
      ? v.custom_disclaimer_responses.slice(0, 50)
      : []) {
      const key = isObj(c) ? str(c.checkbox_key, 200) : undefined;
      if (!key || !isObj(c)) continue;
      const raw = c.is_checked;
      consents.push({ key, checked: raw === true || raw === 1 || raw === '1' || raw === 'true' });
    }
    return {
      leadId,
      formId,
      createdAt,
      adId: idOf(v.ad_id) ?? null,
      adsetId: idOf(v.adset_id) ?? null,
      campaignId: idOf(v.campaign_id) ?? null,
      // only the names Meta gave (a lead with none reads exactly as before)
      ...named('campaignName', v.campaign_name),
      ...named('adsetName', v.adset_name),
      ...named('adName', v.ad_name),
      isOrganic: typeof v.is_organic === 'boolean' ? v.is_organic : null,
      answers,
      consents,
    };
  }
  const formStatus = (v: unknown): FormStatus =>
    v === 'ACTIVE' ? 'active' : v === 'ARCHIVED' || v === 'DELETED' ? 'archived' : 'other';

  /** Reads every page of a list edge with our own URL and the `after` cursor; `complete` is false at the cap. */
  async function pages(
    path: string,
    query: Record<string, string>,
    deadline?: Date,
  ): Promise<{ items: unknown[]; complete: boolean }> {
    const items: unknown[] = [];
    let after: string | undefined;
    for (let i = 0; i < maxPages; i += 1) {
      const res = await call('GET', path, {
        query: { ...query, limit: String(pageSize), ...(after ? { after } : {}) },
        deadline,
      });
      if (!isObj(res) || !Array.isArray(res.data)) throw new LeadAdsError('unavailable');
      items.push(...res.data);
      const paging = isObj(res.paging) ? res.paging : undefined;
      // no `next`: the list has ended. A `next` we cannot follow with a cursor is NOT the end: the list is incomplete
      if (!paging?.next) return { items, complete: true };
      const cursor = isObj(paging.cursors) ? str(paging.cursors.after, 1_000) : undefined;
      if (!cursor || res.data.length === 0) return { items, complete: false };
      after = cursor;
    }
    return { items, complete: false };
  }

  return {
    async readLead(leadId) {
      const id = checkId(leadId);
      try {
        return parseLead(await call('GET', id, { query: { fields: LEAD_FIELDS } }));
      } catch (e) {
        if (!(e instanceof LeadAdsError) || !NAMES_REFUSED.has(e.code)) throw e;
        try {
          opts.onAdNamesRefused?.(e.code);
        } catch {
          // an observer never changes the read
        }
        // once, without the names; a second refusal is the answer
        return parseLead(await call('GET', id, { query: { fields: LEAD_FIELDS_IDS_ONLY } }));
      }
    },
    async listForms(pageId, o) {
      const { items, complete } = await pages(
        `${checkId(pageId)}/leadgen_forms`,
        { fields: 'id,status' },
        o?.deadline,
      );
      // an incomplete form list would make the sweep miss forms without saying so: refuse it instead
      if (!complete) throw new LeadAdsError('unavailable');
      const out: LeadForm[] = [];
      for (const f of items) {
        const formId = isObj(f) ? idOf(f.id) : undefined;
        if (formId && isObj(f)) out.push({ formId, status: formStatus(f.status) });
      }
      return out;
    },
    async listLeads({ formId, since, deadline }): Promise<LeadPage> {
      if (Number.isNaN(since.getTime())) throw new LeadAdsError('invalid_request');
      const sinceSeconds = Math.floor(since.getTime() / 1000);
      const filtering = JSON.stringify([
        { field: 'time_created', operator: 'GREATER_THAN', value: sinceSeconds },
      ]);
      const { items, complete } = await pages(
        `${checkId(formId)}/leads`,
        { fields: POINTER_FIELDS, filtering },
        deadline,
      );
      // one malformed item must not stop the whole Page: it cannot be stored anyway, so it is counted and skipped
      const leads: LeadPointer[] = [];
      let skipped = 0;
      for (const item of items) {
        const leadId = isObj(item) ? idOf(item.id) : undefined;
        const itemForm = isObj(item) ? idOf(item.form_id) : undefined;
        const createdAt = isObj(item) ? parseGraphTime(item.created_time) : undefined;
        if (!leadId || !createdAt || (itemForm !== undefined && itemForm !== formId) || !isObj(item)) {
          skipped += 1;
          continue;
        }
        if (createdAt.getTime() <= since.getTime()) continue;
        leads.push({ leadId, formId, adId: idOf(item.ad_id) ?? null, createdAt });
      }
      return { leads, complete, skipped };
    },
    async formQuestions(formId) {
      const res = await call('GET', checkId(formId), { query: { fields: 'id,questions' } });
      if (!isObj(res)) throw new LeadAdsError('unavailable');
      const out: FormQuestion[] = [];
      for (const q of Array.isArray(res.questions) ? res.questions.slice(0, MAX_ANSWERS) : []) {
        if (!isObj(q)) continue;
        const key = str(q.key, 200);
        if (key) out.push({ key, label: str(q.label, 500) ?? key, type: str(q.type, 50) ?? 'CUSTOM' });
      }
      return out;
    },
    async checkLeadAccess(pageId) {
      try {
        // reading forms is not reading leads (Leads Access Manager): read one lead pointer of a listed form. The
        // forms list itself is never swallowed: an unknown Page stays `not_found`.
        const { items } = await pages(`${checkId(pageId)}/leadgen_forms`, { fields: 'id' });
        const formIds: string[] = [];
        for (const f of items) {
          const id = isObj(f) ? idOf(f.id) : undefined;
          if (id !== undefined) formIds.push(id);
        }
        if (formIds.length === 0) return true; // no form yet: nothing can be refused
        // a STALE form (listed, but its leads answer `not_found`) is tried past (M5-02 review condition c); a real
        // refusal (`permission_missing`) and a dead token (`auth_failed`) are never swallowed by that
        for (const formId of formIds.slice(0, MAX_ACCESS_FORMS)) {
          try {
            await call('GET', `${formId}/leads`, { query: { fields: 'id', limit: '1' } });
            return true;
          } catch (e) {
            if (e instanceof LeadAdsError && e.code === 'not_found') continue;
            throw e;
          }
        }
        // every form tried was stale: access cannot be confirmed, so the Page answers as Meta did (`not_found`)
        throw new LeadAdsError('not_found');
      } catch (e) {
        if (e instanceof LeadAdsError && e.code === 'permission_missing') return false;
        throw e;
      }
    },
    async subscribePage(pageId) {
      const res = await call('POST', `${checkId(pageId)}/subscribed_apps`, {
        form: { subscribed_fields: 'leadgen' },
      });
      if (!isObj(res) || (res.success !== true && res.success !== 'true'))
        throw new LeadAdsError('unavailable');
    },
    async unsubscribePage(pageId) {
      // `not_found` is NOT swallowed: at Meta it also means "no permission", and Meta would keep delivering
      const res = await call('DELETE', `${checkId(pageId)}/subscribed_apps`);
      if (!isObj(res) || (res.success !== true && res.success !== 'true'))
        throw new LeadAdsError('unavailable');
    },
    async adNames(adIds, o) {
      if (adIds.length > MAX_AD_NAME_IDS) throw new LeadAdsError('invalid_request');
      const ids = [...new Set(adIds.map(checkId))];
      const out = new Map<string, string>();
      if (ids.length === 0) return out;
      const deadline = o?.deadline;
      if (deadline && opts.clock.now().getTime() >= deadline.getTime()) throw new LeadAdsError('unavailable');
      const token = await readToken(); // once for the whole operation, not once per id
      // UNVERIFIED against live Meta: that a Page token may read an ad's name (`ads_read`). A token that may not is
      // refused on the first call and nothing more is asked (the report shows ids; the lookup pauses the tenant), so it
      // never spends Meta's rate budget, which lead intake shares.
      // The root node with `ids` answers an object keyed by id; only `name` is read, the rest is dropped here.
      let res: unknown;
      try {
        res = await call('GET', '', { query: { ids: ids.join(','), fields: 'name' }, deadline, token });
      } catch (e) {
        // Graph refuses the whole `ids` read when ONE id is unknown: ask one id at a time instead, so the others still
        // get their names. A refusal of the token (permission_missing) and a provider-wide failure (down, throttled,
        // dead token, deadline) are not retried.
        if (!(e instanceof LeadAdsError) || !['not_found', 'invalid_request'].includes(e.code)) throw e;
        for (const [n, id] of ids.entries()) {
          try {
            const one = await call('GET', id, { query: { fields: 'name' }, deadline, token });
            const name = isObj(one) ? str(one.name, 400) : undefined;
            if (name !== undefined) out.set(id, name);
          } catch (err) {
            // the first id refused for permission: the token cannot read ads at all, so stop here
            if (err instanceof LeadAdsError && err.code === 'permission_missing' && n === 0) throw err;
            if (
              err instanceof LeadAdsError &&
              ['not_found', 'permission_missing', 'invalid_request'].includes(err.code)
            )
              continue; // this id is simply not named
            throw err;
          }
        }
        return out;
      }
      if (!isObj(res)) throw new LeadAdsError('unavailable');
      for (const id of ids) {
        const ad = res[id];
        const name = isObj(ad) ? str(ad.name, 400) : undefined;
        if (name !== undefined) out.set(id, name);
      }
      return out;
    },
    async pageSubscribed(pageId) {
      const res = await call('GET', `${checkId(pageId)}/subscribed_apps`);
      if (!isObj(res) || !Array.isArray(res.data)) throw new LeadAdsError('unavailable');
      return res.data.some(
        (a) =>
          isObj(a) &&
          idOf(a.id) === opts.appId &&
          Array.isArray(a.subscribed_fields) &&
          a.subscribed_fields.includes('leadgen'),
      );
    },
  };
}

/**
 * A Graph channel whose Page token is read from the secret store on each call. This is the one place in lead ads
 * that reveals a secret (boundary test). The stored value is the token itself.
 */
export function graphLeadAdsFromSecret(
  secrets: SecretStore,
  secretRef: string,
  rest: Omit<GraphOptions, 'token'>,
  /** the business of the Page: its token must carry that business's tag (M15) */
  tenantId?: string,
): LeadAdsChannel {
  return createGraphLeadAds({
    ...rest,
    token: async () => {
      let token: string;
      try {
        token = await secrets.reveal(secretRef as Parameters<SecretStore['reveal']>[0], tenantId);
      } catch (e) {
        if (e instanceof SecretError) throw e;
        throw new SecretError('invalid');
      }
      if (token.length < 10 || /\s/.test(token)) throw new SecretError('invalid');
      return token;
    },
  });
}
