// Google Data Manager's answers, as answers of the ad results port (M16-14b part 1; decisions .local/m16-plans/m16-14b-decisions.md
// item 4, facts m16-14b-facts.md sections 2 and 3). Decided by `reason` first (BadRequest `fieldViolations[].reason`, then
// ErrorInfo `reason`), then by the HTTP status and `error.status`. Google's texts (`message`, `description`) are never read, kept or
// logged; of `metadata` only `quota_limit` is read, to tell a per-minute limit from a per-day one.
//
// "Certainly not counted" (the attempt is given back): "If a request fails, none of the data is processed" (ERR), so every answer
// with a readable Google error body. "Not known" (the repeat rule decides): a 5xx without a readable body, a lost answer.
import { safeRefusalCode } from './errors.ts';
import type { AdResultAnswer, DailyLimitScope } from './types.ts';

const HOUR = 3_600_000;
const MAX_WAIT_MS = 24 * HOUR;
/** Google: a new conversion action or destination, or a click younger than 6 hours: "retry after 6 hours have passed". */
export const GOOGLE_TOO_NEW_WAIT_MS = 6 * HOUR;
/** INTERNAL_ERROR in a later status: asked again after an hour (the engine ends the row after 24 hours of questions). */
export const GOOGLE_INTERNAL_WAIT_MS = HOUR;

const TOO_NEW = new Set(['CONVERSION_ACTION_TOO_RECENTLY_CREATED', 'DESTINATION_TOO_RECENTLY_CREATED']);
/** Google will not take this account's data at all: sending stops until Google clears it (plan section 7). */
const BLOCKED = new Set([
  'NOT_ALLOWLISTED',
  'DESTINATION_ACCOUNT_DATA_POLICY_PROHIBITS_ENHANCED_CONVERSIONS',
]);
/** The status question cannot be answered any more: the result is not known (decision 3). */
const STATUS_GONE = new Set(['REQUEST_TOO_OLD', 'INVALID_REQUEST_ID']);
const RETRYABLE_STATUS = new Set(['UNAVAILABLE', 'INTERNAL', 'UNKNOWN', 'ABORTED', 'DEADLINE_EXCEEDED']);

export type GoogleErrorClass =
  | { readonly kind: 'expired' }
  | { readonly kind: 'no_permission' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'blocked' }
  /** our own Google Cloud project (the API is not switched on): an operations matter, the business is not told to reconnect */
  | { readonly kind: 'ours' }
  | { readonly kind: 'daily_limit'; readonly scope: DailyLimitScope }
  /** a per-minute limit or Google's own trouble with a readable error: certainly not counted */
  | { readonly kind: 'busy' }
  /** a 5xx without a readable Google error: Google may have taken it */
  | { readonly kind: 'maybe' }
  | { readonly kind: 'later' }
  /** the status question cannot be answered any more */
  | { readonly kind: 'not_known' }
  | { readonly kind: 'refused'; readonly code: string };

/** What is read of a Google error body: codes only. */
export interface GoogleErrorFacts {
  /** `error.status`, e.g. PERMISSION_DENIED; undefined when there is no readable Google error */
  readonly errorStatus: string | undefined;
  /** fieldViolations reasons first, then the ErrorInfo reason */
  readonly reasons: readonly string[];
  /** ErrorInfo `metadata.quota_limit`, e.g. IngestionMutateRequestsPerDayPerProject */
  readonly quotaLimit: string | undefined;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const code = (v: unknown): string | undefined =>
  typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(v) ? v : undefined;

/** Reads only the named codes of a parsed error body; nothing else of it leaves this function. */
export function googleErrorFacts(parsed: unknown): GoogleErrorFacts {
  const err = isObj(parsed) && isObj(parsed.error) ? parsed.error : undefined;
  const violations: string[] = [];
  let infoReason: string | undefined;
  let quotaLimit: string | undefined;
  const details = err && Array.isArray(err.details) ? err.details.slice(0, 20) : [];
  for (const d of details) {
    if (!isObj(d)) continue;
    const type = typeof d['@type'] === 'string' ? d['@type'] : '';
    if (type.endsWith('google.rpc.BadRequest') && Array.isArray(d.fieldViolations))
      for (const v of d.fieldViolations.slice(0, 20)) {
        const r = isObj(v) ? v.reason : undefined;
        // a reason that is not a plain code is kept as itself, so it becomes `unreadable` and never the free text
        if (typeof r === 'string' && r !== '') violations.push(r);
      }
    if (type.endsWith('google.rpc.ErrorInfo')) {
      if (typeof d.reason === 'string' && d.reason !== '') infoReason = d.reason;
      quotaLimit = isObj(d.metadata) ? code(d.metadata.quota_limit) : undefined;
    }
  }
  return {
    errorStatus: code(err?.status),
    reasons: infoReason === undefined ? violations : [...violations, infoReason],
    quotaLimit,
  };
}

/**
 * The class of one error answer (decision 4). `status` is the HTTP status. Every per-day limit is our whole app's: Google documents
 * only per-project limits (facts 6), and scope `account` waits for its engine items (TASKS-M16, M16-14b) before any adapter says it.
 * `question`: the answer to a status question (a bare 404 there is `not_known`, never a broken connection).
 */
export function classifyGoogleError(status: number, f: GoogleErrorFacts, question = false): GoogleErrorClass {
  const has = (set: Set<string>) => f.reasons.some((r) => set.has(r));
  if (f.reasons.includes('SERVICE_DISABLED')) return { kind: 'ours' };
  if (has(STATUS_GONE)) return { kind: 'not_known' };
  if (status === 401 || f.errorStatus === 'UNAUTHENTICATED') return { kind: 'expired' };
  if (status === 429 || f.errorStatus === 'RESOURCE_EXHAUSTED') {
    if (f.quotaLimit && /PerDay/.test(f.quotaLimit)) return { kind: 'daily_limit', scope: 'app' };
    return { kind: 'busy' };
  }
  if (has(TOO_NEW)) return { kind: 'later' };
  if (has(BLOCKED)) return { kind: 'blocked' };
  if (status === 403 || f.errorStatus === 'PERMISSION_DENIED') return { kind: 'no_permission' };
  if (status === 404 || f.errorStatus === 'NOT_FOUND')
    // a status question that finds nothing, with no reason given: the request is unknown, not the access gone
    return question && f.reasons.length === 0 ? { kind: 'not_known' } : { kind: 'not_found' };
  if (status >= 500 || status === 409 || (f.errorStatus !== undefined && RETRYABLE_STATUS.has(f.errorStatus)))
    return f.errorStatus === undefined ? { kind: 'maybe' } : { kind: 'busy' };
  const first = f.reasons[0];
  return { kind: 'refused', code: first === undefined ? `http_${status}` : safeRefusalCode(first) };
}

/**
 * The port's answer for a class. `retryAt` from Retry-After (Google documents none; read when present). The class `ours` has no
 * answer: the caller throws AdResultsError('unusable') for it.
 */
export function googleAnswerOf(
  c: Exclude<GoogleErrorClass, { kind: 'ours' }>,
  now: Date,
  retryAt: Date | null,
): AdResultAnswer {
  switch (c.kind) {
    case 'expired':
      return { kind: 'access_expired', code: 'expired' };
    case 'no_permission':
      return { kind: 'access_expired', code: 'no_permission' };
    case 'not_found':
      return { kind: 'access_expired', code: 'not_found' };
    case 'blocked':
      return { kind: 'blocked' };
    case 'daily_limit':
      return { kind: 'daily_limit', scope: c.scope };
    case 'busy':
      return { kind: 'busy', retryAt, taken: 'no' };
    case 'maybe':
      return { kind: 'busy', retryAt, taken: 'maybe' };
    case 'later':
      return { kind: 'later', retryAt: new Date(now.getTime() + GOOGLE_TOO_NEW_WAIT_MS) };
    case 'not_known':
      return { kind: 'not_known' };
    case 'refused':
      return { kind: 'refused', code: c.code };
  }
}

/** Retry-After as a time: seconds or an HTTP date, at most 24 hours; null when absent or unreadable. */
export function googleRetryAt(h: Headers, now: Date): Date | null {
  const raw = h.get('retry-after')?.trim();
  if (!raw || raw.length > 64) return null;
  let ms: number | undefined;
  if (/^\d{1,9}$/.test(raw)) ms = Number(raw) * 1000;
  else {
    const at = Date.parse(raw);
    if (!Number.isNaN(at)) ms = at - now.getTime();
  }
  if (ms === undefined || ms <= 0) return null;
  return new Date(now.getTime() + Math.min(ms, MAX_WAIT_MS));
}

const PREFIX = 'PROCESSING_ERROR_REASON_';

/**
 * The answer of a later status (`requestStatus:retrieve`), from the first destination's status and error reasons (decision 3):
 * SUCCESS accepted; PROCESSING and REQUEST_STATUS_UNKNOWN ask again (`taken`); FAILED or PARTIAL_SUCCESS by reason: too new
 * `later`, a duplicate `not_known` (an earlier send may count), any other reason `refused` (without the long prefix), none
 * `refused unreadable`. Anything unreadable: `no_answer` (asked again).
 */
export function googleStatusAnswer(parsed: unknown, requestId: string, now: Date): AdResultAnswer {
  const list =
    isObj(parsed) && Array.isArray(parsed.requestStatusPerDestination)
      ? parsed.requestStatusPerDestination
      : [];
  const first = list[0];
  if (!isObj(first)) return { kind: 'no_answer' };
  switch (first.requestStatus) {
    case 'SUCCESS':
      return { kind: 'accepted' };
    case 'PROCESSING':
    case 'REQUEST_STATUS_UNKNOWN':
      return { kind: 'taken', requestId };
    case 'FAILED':
    case 'PARTIAL_SUCCESS': {
      const counts =
        isObj(first.errorInfo) && Array.isArray(first.errorInfo.errorCounts)
          ? first.errorInfo.errorCounts
          : [];
      const reasons: string[] = [];
      for (const c of counts.slice(0, 20)) {
        const r = isObj(c) ? c.reason : undefined;
        if (typeof r === 'string' && r !== '')
          reasons.push(r.startsWith(PREFIX) ? r.slice(PREFIX.length) : r);
      }
      if (reasons.some((r) => r === 'TOO_RECENT_CLICK' || r === 'DESTINATION_TOO_RECENTLY_CREATED'))
        return { kind: 'later', retryAt: new Date(now.getTime() + GOOGLE_TOO_NEW_WAIT_MS) };
      if (reasons.includes('INTERNAL_ERROR'))
        return { kind: 'later', retryAt: new Date(now.getTime() + GOOGLE_INTERNAL_WAIT_MS) };
      if (reasons.some((r) => r === 'DUPLICATE_TRANSACTION_ID' || r === 'DUPLICATE_GCLID'))
        return { kind: 'not_known' };
      const r = reasons[0];
      return { kind: 'refused', code: r === undefined ? 'unreadable' : safeRefusalCode(r) };
    }
    default:
      return { kind: 'no_answer' };
  }
}
