// The pure rules of the Ads pages (M16-07, pages Websites and URL values), without React or words so they run in plain node
// (rules.test.ts). They mirror what the server checks (src/platform/inbound/websites.ts, src/modules/inquiry/tracking.ts) so
// a person is told before a send; the server still decides. Nothing here holds a visitor's value: a URL name is a word
// the business chose or a visitor's link carried, never what the visitor typed.
import { checkOrigins, type OriginsCheck, originLines } from '../settings/lead-forms-rules';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The `?website=` value is an id and nothing else: anything else is ignored and the list is shown. */
export const isWebsiteId = (value: string | null | undefined): value is string =>
  typeof value === 'string' && UUID.test(value);

/** The address parameter that opens one website in place (an id only: never a name or a key). */
export const WEBSITE_PARAM = 'website';
export const WEBSITES_PATH = '/ads/websites';
export const URL_VALUES_PATH = '/ads/url-values';
export const MEANING_PATH = '/ads/meaning';

export const NAME_MAX = 120;
export const LABEL_MAX = 120;
/** above this many rows a search box shows (the API has no paging, so the search runs in the browser) */
export const SEARCH_ABOVE = 20;
export const needsSearch = (rows: number): boolean => rows > SEARCH_ABOVE;

/** The same pattern the API holds a URL name to (`TrackingUrlValueCreate.name`). */
const URL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** Names the server refuses: the three click ids that come from cookies or messages, not from an address. */
const RESERVED = new Set(['fbc', 'fbp', 'ctwa_clid']);

export type NameCheck = 'ok' | 'required' | 'format' | 'reserved';

/** A URL name as the API takes it: lower case letters, digits and `_`, starting with a letter, up to 64 characters. */
export function checkUrlName(text: string): NameCheck {
  const name = text.trim();
  if (name === '') return 'required';
  if (!URL_NAME.test(name)) return 'format';
  return RESERVED.has(name) ? 'reserved' : 'ok';
}

/* ---- websites ---- */

export type ConsentMode = 'immediate' | 'wait';
export type WebsiteState = 'working' | 'never_seen' | 'paused';

/** What a website is doing, from what the API reports: paused wins, then never seen, then working. */
export function websiteState(w: { status: string; last_seen_at: string | null }): WebsiteState {
  if (w.status === 'paused') return 'paused';
  return w.last_seen_at ? 'working' : 'never_seen';
}

/** Whether a new visit is saved: only an active website keeps visits. */
export const keepsVisits = (w: { status: string }): boolean => w.status === 'active';

/** `If-Match` for a row: the list and the one-website read carry the version, which the API accepts as a strong ETag. */
export const etagOfVersion = (version: number): string => `"${version}"`;

/** One address to a line (or separated by spaces and commas); a trailing slash is dropped, blanks and repeats leave. */
export function tidyOrigins(text: string): string[] {
  const seen = new Set<string>();
  for (const line of originLines(text)) seen.add(line.replace(/\/+$/, ''));
  return [...seen];
}

export interface WebsiteValues {
  name: string;
  /** one address to a line, as typed */
  origins: string;
  mode: ConsentMode;
}

export function valuesOf(w: {
  name: string;
  allowed_origins: readonly string[];
  consent_mode: string;
}): WebsiteValues {
  return {
    name: w.name,
    origins: w.allowed_origins.join('\n'),
    mode: w.consent_mode === 'wait' ? 'wait' : 'immediate',
  };
}

export type WebsiteProblem =
  | { field: 'name'; kind: 'required' | 'tooLong' }
  | { field: 'allowed_origins'; kind: OriginsCheck };

/** The first thing wrong with the form, by field, or null. */
export function checkWebsite(v: WebsiteValues): WebsiteProblem[] {
  const out: WebsiteProblem[] = [];
  const name = v.name.trim();
  if (name === '') out.push({ field: 'name', kind: 'required' });
  else if ([...name].length > NAME_MAX) out.push({ field: 'name', kind: 'tooLong' });
  const origins = checkOrigins(tidyOrigins(v.origins));
  if (origins.kind !== 'ok') out.push({ field: 'allowed_origins', kind: origins });
  return out;
}

export interface WebsitePatch {
  name?: string;
  allowed_origins?: string[];
  consent_mode?: ConsentMode;
}

/** Only what the person changed since the version they started from: a field they left alone is never sent. */
export function patchOf(next: WebsiteValues, base: WebsiteValues): WebsitePatch | null {
  const patch: WebsitePatch = {};
  if (next.name.trim() !== base.name.trim()) patch.name = next.name.trim();
  const a = tidyOrigins(next.origins);
  const b = tidyOrigins(base.origins);
  if (a.length !== b.length || a.some((o, i) => o !== b[i])) patch.allowed_origins = a;
  if (next.mode !== base.mode) patch.consent_mode = next.mode;
  return Object.keys(patch).length === 0 ? null : patch;
}

/**
 * After "Reload" (a 412: somebody saved first): what the person typed stays, and a field they did not touch takes the
 * newest value. `base` is the version they started from, `latest` the one just read.
 */
export function mergeReloaded(
  typed: WebsiteValues,
  base: WebsiteValues,
  latest: WebsiteValues,
): WebsiteValues {
  const same = (a: string, b: string) => a.trim() === b.trim();
  return {
    name: same(typed.name, base.name) ? latest.name : typed.name,
    origins: same(typed.origins, base.origins) ? latest.origins : typed.origins,
    mode: typed.mode === base.mode ? latest.mode : typed.mode,
  };
}

/**
 * The website a form most likely sits on: the only one when there is one, else the only one that shares an allowed
 * address with the form. Null when it cannot be told (the person chooses).
 */
export function guessWebsite<W extends { id: string; allowed_origins: readonly string[] }>(
  websites: readonly W[],
  formOrigins: readonly string[],
): W | null {
  if (websites.length === 1) return websites[0] ?? null;
  const shared = websites.filter((w) => w.allowed_origins.some((o) => formOrigins.includes(o)));
  return shared.length === 1 ? (shared[0] ?? null) : null;
}

/**
 * Whether the page of a form can be on this website: the form's allowed addresses and the website's are both written as
 * the server writes them (`scheme://host[:port]`, exact), so they are compared as they are. A form with no address of its
 * own says nothing, so it counts as matching.
 */
export function formIsOnWebsite(
  website: { allowed_origins: readonly string[] },
  formOrigins: readonly string[],
): boolean {
  return formOrigins.length === 0 || website.allowed_origins.some((o) => formOrigins.includes(o));
}

/** Rows whose text contains the search text (case does not matter); an empty search keeps every row. */
export function matching<T>(rows: readonly T[], query: string, text: (row: T) => string): T[] {
  const q = query.trim().toLocaleLowerCase();
  return q === '' ? [...rows] : rows.filter((r) => text(r).toLocaleLowerCase().includes(q));
}

/* ---- URL values ---- */

export interface UrlValueRow {
  name: string;
  label: string | null;
  state: 'kept' | 'ignored';
  standard: boolean;
  click_id: boolean;
  version: number;
  warnings: readonly string[];
}

/** The state a toggle moves a value to. */
export const otherState = (state: 'kept' | 'ignored'): 'kept' | 'ignored' =>
  state === 'kept' ? 'ignored' : 'kept';

export const hasWarning = (row: { warnings: readonly string[] }, code: string): boolean =>
  row.warnings.includes(code);
