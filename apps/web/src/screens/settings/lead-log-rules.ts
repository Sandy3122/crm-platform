// The pure rules of the Lead log (M15-L5), without React or words. The shapes follow GET /v1/lead-log and
// GET /v1/lead-log/{id} (api/openapi.yaml, tag Integrations); the server decides what a row says and who may see it.
// Nothing here holds a lead's value: a code, a count and a time at most.

import type { components } from '@/api/schema.gen';

type S = components['schemas'];
export type SourceKind = S['LeadLogSourceKind'];
export type LogResult = S['LeadLogResult'];
export type LeadLogRow = S['LeadLogRow'];
export type LeadLogDetail = S['LeadLogDetail'];
export type LogStep = NonNullable<LeadLogRow['step']>;
export type SendAgainResult = S['LeadLogSendAgain']['result'];
export type DismissResult = S['LeadLogDismiss']['result'];

export const SOURCE_KINDS: readonly SourceKind[] = [
  'website_form',
  'server_form',
  'incoming_webhook',
  'meta_lead_ad',
  'whatsapp',
  'website_tracking',
];

export const RESULTS: readonly LogResult[] = [
  'lead_made',
  'no_lead',
  'lead_linked',
  'processing',
  'waiting',
  'failed',
  'refused',
  'spam',
  'erased',
  'dismissed',
];

/** The screen shows the last 7, 30 or 90 days; the server keeps 90. */
export const RANGES = [7, 30, 90] as const;
export type Range = (typeof RANGES)[number];

export interface LeadLogFilter {
  sourceKind: '' | SourceKind;
  /** one source (an id), set only by a "See in Lead log" link */
  sourceId: string;
  result: '' | LogResult;
  days: Range;
}

export const NO_FILTER: LeadLogFilter = { sourceKind: '', sourceId: '', result: '', days: 7 };

/** How many filters differ from the default (the "Filters" button on a phone says it). */
export const filterCount = (f: LeadLogFilter): number =>
  [f.sourceKind !== '', f.sourceId !== '', f.result !== '', f.days !== NO_FILTER.days].filter(Boolean).length;

export const isFiltered = (f: LeadLogFilter): boolean =>
  f.sourceKind !== '' || f.sourceId !== '' || f.result !== '' || f.days !== NO_FILTER.days;

/** `from` and `to` of a range ending now. A minute inside the span, so "at most 90 days apart" always holds. */
export function rangeOf(days: Range, now: number): { from: string; to: string } {
  return {
    from: new Date(now - days * 86_400_000 + 60_000).toISOString(),
    to: new Date(now).toISOString(),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isIn = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (list as readonly string[]).includes(value);

/** What a "See in Lead log" link sends in the router state: codes and an id, never a name or a value. */
export interface LeadLogLinkState {
  leadLog: { sourceKind?: SourceKind; sourceId?: string; result?: LogResult };
}

export const linkState = (filter: LeadLogLinkState['leadLog']): LeadLogLinkState => ({ leadLog: filter });

/** The filter a link opened the page with; anything that is not a known code or an id is ignored. */
export function filterFromState(state: unknown): LeadLogFilter {
  const raw = state && typeof state === 'object' ? (state as { leadLog?: unknown }).leadLog : undefined;
  if (!raw || typeof raw !== 'object') return NO_FILTER;
  const r = raw as Record<string, unknown>;
  return {
    ...NO_FILTER,
    sourceKind: isIn(SOURCE_KINDS, r.sourceKind) ? r.sourceKind : '',
    sourceId: typeof r.sourceId === 'string' && UUID.test(r.sourceId) ? r.sourceId : '',
    result: isIn(RESULTS, r.result) ? r.result : '',
  };
}

/** The query of one page. */
export function queryOf(f: LeadLogFilter, now: number) {
  return {
    ...(f.sourceKind ? { source_kind: f.sourceKind } : {}),
    ...(f.sourceId ? { source_id: f.sourceId } : {}),
    ...(f.result ? { result: f.result } : {}),
    ...rangeOf(f.days, now),
  };
}

/** A row that counts many drops in one hour (spam, refusals) has no entry of its own to open. */
export const hasDetail = (r: LeadLogRow): boolean => r.kind === 'attempt';

export const LEAD_LOG_PATH = '/settings/data/lead-log';

/** The search takes 2 to 100 signs (the server says the same); a shorter text searches nothing. */
export const searchText = (typed: string): string | null => {
  const v = typed.trim();
  return v.length >= 2 && v.length <= 100 ? v : null;
};

/** The body of one search page: the filter codes with the text. The text is only ever in a POST body. */
export function searchBodyOf(f: LeadLogFilter, q: string, now: number) {
  return { q, ...queryOf(f, now) };
}

/** Rows a page shows, and the numbers of "Showing 26 to 50". */
export function pageSpan(
  pageIndex: number,
  pageSize: number,
  onPage: number,
): { first: number; last: number } {
  const first = onPage === 0 ? 0 : pageIndex * pageSize + 1;
  return { first, last: onPage === 0 ? 0 : pageIndex * pageSize + onPage };
}

/** Where it came from, in short: "google / cpc · spring_sale", or null when nothing came. */
export function trackingLine(t: LeadLogRow['tracking']): string | null {
  if (!t) return null;
  const head = [t.utm_source, t.utm_medium].filter(Boolean).join(' / ');
  const parts = [head, t.utm_campaign ?? t.ad_campaign].filter((x): x is string => Boolean(x));
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** The pretty text of what arrived: two spaces, as people read JSON. */
export const prettyPayload = (data: unknown): string => JSON.stringify(data, null, 2) ?? '';
