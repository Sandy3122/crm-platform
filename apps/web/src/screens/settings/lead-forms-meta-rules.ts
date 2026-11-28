// The pure rules of the Meta Pages half of the Lead forms settings (M5-09), without React or words so they run in plain
// node (lead-forms-meta-rules.test.ts). They mirror what the server checks (meta-page-routes.ts) so a person is told
// before a send; the server still decides. Nothing here ever holds, or is given, an access token's text beyond its length.

/** The Page id: digits only, 1 to 64 (the contract's pattern). */
const PAGE_ID = /^[0-9]{1,64}$/;
export const MAX_PAGE_NAME = 200;
export const MAX_TOKEN = 1000;

export type PageIdCheck = 'ok' | 'required' | 'format';
export function checkPageId(value: string): PageIdCheck {
  const v = value.trim();
  if (v === '') return 'required';
  return PAGE_ID.test(v) ? 'ok' : 'format';
}

export type TextCheck = 'ok' | 'required' | 'tooLong';
export function checkPageName(value: string): TextCheck {
  const v = value.trim();
  if (v === '') return 'required';
  return v.length > MAX_PAGE_NAME ? 'tooLong' : 'ok';
}

/** A pasted token often carries a trailing space or line break: it is trimmed before it is checked and sent. */
export function checkToken(value: string): TextCheck {
  const v = value.trim();
  if (v === '') return 'required';
  return v.length > MAX_TOKEN ? 'tooLong' : 'ok';
}

/* ---- what a connection's status and health say ---- */

export type PageStatus = 'active' | 'paused' | 'removed' | 'unsubscribe_unconfirmed';
export type PageHealth = 'ok' | 'token_rejected' | 'no_lead_access';

/** What the badge says. A problem that needs an action outranks "paused", which is a choice somebody made. */
export type HealthKind =
  | 'token_rejected'
  | 'no_lead_access'
  | 'unsubscribe_unconfirmed'
  | 'removed'
  | 'paused'
  | 'not_checked'
  | 'healthy';

/**
 * `lastSuccessAt` null means no check has succeeded yet: health then still holds its default `ok`, which says nothing, so
 * the Page is "not checked yet" rather than "healthy".
 * NOTE: `removed` and `unsubscribe_unconfirmed` cannot reach a row today. The list returns live Pages (active, paused)
 * only, so they are kept here for the day the API lists them (API gap on the owner list, M5-09 report) and are tested.
 */
export function healthKind(status: PageStatus, health: PageHealth, lastSuccessAt: string | null): HealthKind {
  if (status === 'removed') return 'removed';
  if (status === 'unsubscribe_unconfirmed') return 'unsubscribe_unconfirmed';
  if (health === 'token_rejected') return 'token_rejected';
  if (health === 'no_lead_access') return 'no_lead_access';
  if (status === 'paused') return 'paused';
  return lastSuccessAt === null ? 'not_checked' : 'healthy';
}

/** Only a live connection (active or paused) can be changed: the list returns nothing else. */
export interface PageActions {
  pause: boolean;
  resume: boolean;
  reconnect: boolean;
  remove: boolean;
  location: boolean;
}
export function pageActions(status: PageStatus): PageActions {
  const live = status === 'active' || status === 'paused';
  return {
    pause: status === 'active',
    resume: status === 'paused',
    reconnect: live,
    remove: live,
    location: live,
  };
}

/** The kinds that call for a new token: the banner then points at Reconnect. */
export const needsReconnect = (kind: HealthKind): boolean =>
  kind === 'token_rejected' || kind === 'no_lead_access';

/* ---- the asynchronous requests ---- */

export type RequestKind = 'connect' | 'reconnect' | 'pause' | 'resume' | 'remove';
export type RequestStatus = 'pending' | 'done' | 'failed';

/** The codes the API can end a request with; anything else is told generally. */
export const KNOWN_CODES = [
  'invalid_input',
  'token_refused',
  'no_lead_access',
  'page_unavailable',
  'provider_failed',
  'not_found',
] as const;
export type KnownCode = (typeof KNOWN_CODES)[number];

export function knownCode(code: string | null | undefined): KnownCode | 'unknown' {
  return (KNOWN_CODES as readonly string[]).includes(code ?? '') ? (code as KnownCode) : 'unknown';
}

export const POLL_MS = 1500;
/** After this long the screen stops asking and says the request is still being worked on. */
export const GIVE_UP_MS = 120_000;

/**
 * How long to wait before asking about a request again, or false to stop: it has ended, or it has been waited for long
 * enough. `elapsed` is milliseconds since the request was sent.
 */
export function pollDelay(status: RequestStatus | undefined, elapsed: number): number | false {
  if (status === 'done' || status === 'failed') return false;
  return elapsed >= GIVE_UP_MS ? false : POLL_MS;
}

/** Whether a value is a UUID (an id from the API) (it goes into an address path, so nothing else may). */
export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
