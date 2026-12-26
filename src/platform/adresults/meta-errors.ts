// Meta's error answers for the Conversions API, as answers of the ad results port (M16-13a part 1; decisions m16-13a item 5,
// facts sections 6 and 7). Classified by the numeric code, subcode and HTTP status only: Meta's texts (`message`,
// `error_user_msg`, `messages[]`) are never read, kept or logged, and the HTTP headers are read only for a time to wait.
//
// "Certainly not counted" (the attempt is given back): access, block, rate limit, a refusal. "Not known" (the repeat rule
// decides): codes 1 and 2, any other 5xx, a lost answer.
import type { AdResultAnswer } from './types.ts';

export type MetaErrorClass =
  | { readonly kind: 'expired' }
  | { readonly kind: 'no_permission' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'blocked' }
  /** the platform refused the call because of a limit: not counted */
  | { readonly kind: 'rate_limited' }
  /** temporary on Meta's side: Meta may have counted it */
  | { readonly kind: 'temporary'; readonly certainlyNot: boolean }
  | { readonly kind: 'refused'; readonly code: string };

const MAX_WAIT_MS = 24 * 3_600_000;
const BLOCKED_CODES = new Set([368, 1404078, 2859015, 1404163]);
const RATE_CODES = new Set([4, 17, 32, 341, 613]);

/** A refusal code made only of numbers we read (never Meta's text). */
function refusalCode(status: number, code: number | undefined, subcode: number | undefined): string {
  if (code === undefined) return `http_${status}`;
  return subcode === undefined ? String(code) : `${code}_${subcode}`;
}

/**
 * The class of one error answer. `code` and `subcode` are the integers of `error.code` and `error.error_subcode` (undefined when
 * missing or not an integer); `retryAfterGiven` is whether a Retry-After header was present.
 */
export function classifyMetaError(
  status: number,
  code: number | undefined,
  subcode: number | undefined,
  retryAfterGiven = false,
): MetaErrorClass {
  if (code === 190 || code === 102) return { kind: 'expired' };
  if (code === 200 && subcode === 5258005) return { kind: 'blocked' }; // "API access blocked": the app, never a health reason
  if (code !== undefined && BLOCKED_CODES.has(code)) return { kind: 'blocked' };
  if (code === 3 || code === 10 || (code !== undefined && code >= 200 && code <= 299))
    return { kind: 'no_permission' };
  if (code === 100 && subcode === 33) return { kind: 'no_permission' };
  if (code === 803) return { kind: 'not_found' };
  if ((code !== undefined && RATE_CODES.has(code)) || (code !== undefined && code >= 80000 && code <= 80014))
    return { kind: 'rate_limited' };
  if (code === 1 || code === 2) return { kind: 'temporary', certainlyNot: false };
  if (code === undefined) {
    if (status === 401) return { kind: 'expired' };
    if (status === 403) return { kind: 'no_permission' };
    if (status === 404) return { kind: 'not_found' };
    if (status === 429) return { kind: 'rate_limited' };
    if (status === 503 && retryAfterGiven) return { kind: 'temporary', certainlyNot: true };
  }
  if (status >= 500) return { kind: 'temporary', certainlyNot: false };
  return { kind: 'refused', code: refusalCode(status, code, subcode) };
}

/** The port's answer for a class; `retryAt` from `metaRetryAt` (null: the engine's own wait). */
export function metaAnswerOf(c: MetaErrorClass, retryAt: Date | null): AdResultAnswer {
  switch (c.kind) {
    case 'expired':
      return { kind: 'access_expired', code: 'expired' };
    case 'no_permission':
      return { kind: 'access_expired', code: 'no_permission' };
    case 'not_found':
      return { kind: 'access_expired', code: 'not_found' };
    case 'blocked':
      return { kind: 'blocked' };
    case 'rate_limited':
      return { kind: 'busy', retryAt, taken: 'no' };
    case 'temporary':
      return { kind: 'busy', retryAt, taken: c.certainlyNot ? 'no' : 'maybe' };
    case 'refused':
      return { kind: 'refused', code: c.code };
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const positive = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;

/** Retry-After as milliseconds: seconds or an HTTP date; undefined when absent or unreadable. */
function retryAfterMs(raw: string | null, now: Date): number | undefined {
  if (raw === null) return undefined;
  const v = raw.trim();
  if (/^\d{1,9}$/.test(v)) return Number(v) * 1000;
  if (v.length > 64) return undefined;
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : positive(at - now.getTime());
}

/** The JSON of a usage header, or undefined (never thrown). */
function header(h: Headers, ...names: string[]): unknown {
  for (const n of names) {
    const raw = h.get(n);
    if (raw === null || raw.length > 16_384) continue;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * When to try again, from Meta's headers: Retry-After, the business use case header (`estimated_time_to_regain_access`, minutes;
 * both of its names) and the ad account header (`reset_time_duration`, seconds). The largest, at most 24 hours; null when none.
 */
export function metaRetryAt(h: Headers, now: Date): Date | null {
  const waits: number[] = [];
  const ra = retryAfterMs(h.get('retry-after'), now);
  if (ra !== undefined) waits.push(ra);
  const buc = header(h, 'x-business-use-case-usage', 'x-business-use-case');
  if (isObj(buc))
    for (const list of Object.values(buc))
      if (Array.isArray(list))
        for (const o of list) {
          const m = isObj(o) ? positive(o.estimated_time_to_regain_access) : undefined;
          if (m !== undefined) waits.push(m * 60_000);
        }
  const acc = header(h, 'x-ad-account-usage');
  const reset = isObj(acc) ? positive(acc.reset_time_duration) : undefined;
  if (reset !== undefined) waits.push(reset * 1000);
  if (waits.length === 0) return null;
  return new Date(now.getTime() + Math.min(Math.max(...waits), MAX_WAIT_MS));
}
