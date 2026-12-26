// The port for sending lead results to an ad platform (M16-12a; PADR-101). Every result that leaves us goes through
// AdResultSender: the Meta adapter (M16-13a to 13c), the Google adapter (M16-14b) and the simulator (simulator.ts)
// implement it and pass one contract (test/support/adresults-contract.ts).
//
// The message is a CLOSED type. It has no place for a name, a plain phone or e-mail, an IP address, a page or path, a
// Location, notes, messages, a treatment, a doctor, a service, a stage name or our own ids of person, lead or visit
// (plan section 5.7). `checkAdResultMessage` refuses at run time what the type checker cannot see: an unknown key, more
// than one platform id, no platform id and no hash, a value that is not a hash where a hash belongs. M16-12a part 2b: a
// message may carry no platform id when it carries at least one hash (hash-only: the platform matches by the hashed
// phone or e-mail; only a sender with `matchKeys` takes it). A message is personal data: it lives in
// memory for one send and is never logged, queued, put in an error or stored as a whole.

import type { SecretRef } from '../secrets/index.ts';
import { AdResultsError } from './errors.ts';

export type AdPlatform = 'meta' | 'google';

/** The ids a platform can match a result by. A message carries exactly one. */
export const PLATFORM_ID_KINDS = ['metaLeadId', 'gclid', 'wbraid', 'gbraid', 'ctwaClid', 'fbc'] as const;
export type PlatformIdKind = (typeof PLATFORM_ID_KINDS)[number];

interface MessageCore {
  /** Opaque, the same at every retry (a hash of the lead's result seed, the platform and the target; M16-11b). */
  readonly eventId: string;
  /** The Meta event name (as the business typed it) or the Google conversion action. */
  readonly target: string;
  /** When it happened. */
  readonly eventTime: Date;
  /** Only when the business switched value on; always together with `currency`. */
  readonly value?: number;
  /** ISO 4217, checked by the locale component when the rule is saved. */
  readonly currency?: string;
  /** SHA-256 (lowercase hex) of the normalised phone, made in memory; only when the business switched it on. */
  readonly phoneSha256?: string;
  /** SHA-256 (lowercase hex) of the normalised e-mail, made in memory; only when the business switched it on. */
  readonly emailSha256?: string;
  /** Present only when the person really said yes; absent otherwise, never filled in. */
  readonly consent?: 'granted';
}

type WithId<K extends PlatformIdKind> = MessageCore & { readonly [P in K]: string } & {
  readonly [P in Exclude<PlatformIdKind, K>]?: never;
};

type HashOnly = MessageCore & { readonly [P in PlatformIdKind]?: never } & (
    | { readonly phoneSha256: string }
    | { readonly emailSha256: string }
  );

/** One result for one platform: exactly one platform id, or none and at least one hash; nothing else than the fields above. */
export type AdResultMessage = { [K in PlatformIdKind]: WithId<K> }[PlatformIdKind] | HashOnly;

/** The two hashes a platform may match a result by (M16-12a part 2b). */
export const MATCH_KEY_KINDS = ['phoneSha256', 'emailSha256'] as const;
export type MatchKeyKind = (typeof MATCH_KEY_KINDS)[number];

/**
 * The channel of a message, derived from its platform id kind and never a field of the message: a WhatsApp ad lead
 * (`ctwaClid`) goes over Meta's WhatsApp connection with its own health; everything else over the main connection.
 */
export type AdChannel = 'main' | 'whatsapp';

export function channelOf(kind: PlatformIdKind | null): AdChannel {
  return kind === 'ctwaClid' ? 'whatsapp' : 'main';
}

/** Every key a message may have. A test compares a sent message against this set. */
export const AD_RESULT_MESSAGE_KEYS: readonly string[] = [
  'eventId',
  'target',
  'eventTime',
  'value',
  'currency',
  'phoneSha256',
  'emailSha256',
  'consent',
  ...PLATFORM_ID_KINDS,
];

/**
 * May a platform be sent the same event again?
 * - `always`: the platform keeps the event id for ever and counts one (Google's transaction id).
 * - `within`: the platform removes repeats only for `ms` after the first (Meta, 48 hours).
 * - `never`: the platform removes no repeats (Meta WhatsApp ad leads): a send without an answer is not repeated.
 */
export type RepeatRule =
  | { readonly kind: 'always' }
  | { readonly kind: 'within'; readonly ms: number }
  | {
      readonly kind: 'never';
    };

export interface SenderLimits {
  /** An event older than this is refused by the platform: the row ends `too_old`. */
  readonly eventMaxAgeMs: number;
  /** A click older than this is refused (Google); null when the platform has no click age rule. */
  readonly clickMaxAgeMs: number | null;
  readonly repeat: RepeatRule;
}

export type SendMode = 'test' | 'live';

export interface SendOptions {
  /** `test` never reaches a live dataset or account (Meta test events, Google validate-only). */
  readonly mode: SendMode;
  /** Aborted at the sender's timeout: the call ends with `no_answer`, it never throws for it. */
  readonly signal: AbortSignal;
  /**
   * M16-12a: the connection this request goes over and the reference of its token in the secret store, read by the sender right
   * before the request (the connection still active). An adapter uses exactly this one and never picks a token of its own. Ids and
   * references only; never logged. Optional only so that the contract tests of the port can call without it; the engine always
   * passes it.
   */
  readonly connection?: { readonly id: string; readonly secretRef: SecretRef } | undefined;
}

/** Why access ended, when the platform said it: a closed list, so the card can say what to do. */
export const ACCESS_PROBLEMS = ['expired', 'no_permission', 'not_found'] as const;
export type AccessProblem = (typeof ACCESS_PROBLEMS)[number];

/** Whose daily limit a `daily_limit` answer is about (see `AdResultAnswer`). */
export const DAILY_LIMIT_SCOPES = ['app', 'account'] as const;
export type DailyLimitScope = (typeof DAILY_LIMIT_SCOPES)[number];

/** What the platform answered. Never an error: errors are only our own faults (errors.ts). */
export type AdResultAnswer =
  | { readonly kind: 'accepted' }
  /**
   * M16-12a part 2b: a daily limit is used up, and the platform certainly did not count this request (an adapter that is not sure
   * says `busy` with `taken: 'maybe'`). The attempt is given back and the row waits for the next midnight in Los Angeles.
   * `scope` says whose limit it is (the adapter reads it from the platform's error):
   *   app:     our whole app's (Google Data Manager: per Google Cloud project, ErrorInfo `metadata.quota_limit` ...PerDayPerProject):
   *            nothing is sent to this platform from this process, for any business, until then; one operations alert.
   *   account: this business's account only: only this business's pace (`slow_until`) waits until then.
   */
  | { readonly kind: 'daily_limit'; readonly scope: DailyLimitScope }
  /** Taken; the result comes later and is asked for with `check` (Google, M16-14b). */
  | { readonly kind: 'taken'; readonly requestId: string }
  /** Final, with the platform's code made safe by `safeRefusalCode`. */
  | { readonly kind: 'refused'; readonly code: string }
  /** The platform says: too new (the click or the conversion action); ask again at `retryAt`, same event id. */
  | { readonly kind: 'later'; readonly retryAt: Date }
  /**
   * The token or access is no longer valid: nothing is taken until the business reconnects. `code`, when the platform
   * said which, tells the business what to do; never free text.
   */
  | { readonly kind: 'access_expired'; readonly code?: AccessProblem }
  /** The platform blocks this account or dataset. */
  | { readonly kind: 'blocked' }
  /**
   * 429 or 5xx; `retryAt` from Retry-After when the platform gave one. `taken` says whether the platform may have counted it:
   * `no` only when it certainly did not (429, or 503 with Retry-After): the result goes again and the attempt is given back;
   * `maybe` for any other 5xx: handled like `no_answer` (the attempt counts, the repeat rule decides). An adapter that is not
   * sure says `maybe`.
   */
  | { readonly kind: 'busy'; readonly retryAt: Date | null; readonly taken: 'no' | 'maybe' }
  /** A timeout or a lost connection after the request may have arrived: handled by the sender's `repeat` rule. */
  | { readonly kind: 'no_answer' }
  /**
   * M16-14b: an answer to `check` only. The platform cannot say any more what became of a taken request (Google: a duplicate
   * transaction id, so an earlier send may count; or the status is gone): the row ends `unknown`, never accepted, never refused.
   */
  | { readonly kind: 'not_known' };

export interface AdResultSender {
  readonly platform: AdPlatform;
  /**
   * The limits per platform id kind. A kind that is missing is not carried by this sender (the row ends
   * `no_click_id`). The Meta adapter chooses by the id it gets: a WhatsApp ad lead (`ctwaClid`) is `repeat: never`.
   */
  readonly limits: Readonly<Partial<Record<PlatformIdKind, SenderLimits>>>;
  /**
   * M16-12a part 2b: the limits of a result matched by a hash alone (no platform id). A key that is missing is not matched by this
   * sender: a hash-only message with only such keys is refused (`not_supported`) and the row ends `no_click_id`. No click age rule
   * (`clickMaxAgeMs` null). Meta: repeat `within` 48 hours; Google: `always`, and its own age limit of 63 days.
   */
  readonly matchKeys?: Readonly<Partial<Record<MatchKeyKind, SenderLimits>>>;
  /** Sends one result. Throws only AdResultsError (`invalid_message`, `not_supported`, `unusable`). */
  send(m: AdResultMessage, o: SendOptions): Promise<AdResultAnswer>;
  /**
   * Asks for the result of a `taken` answer (Google, M16-14b). `taken` again means "still working, ask later" (the
   * times are in pace.ts: `nextCheckAt`); `later` means "too new, send again at `retryAt` with the same event id".
   */
  check?(requestId: string, o: SendOptions): Promise<AdResultAnswer>;
  /** Sends a correction to value 0 with the same id (Google, M16-14b). */
  correct?(m: AdResultMessage, o: SendOptions): Promise<AdResultAnswer>;
}

const EVENT_ID = /^[A-Za-z0-9_-]{16,128}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const CURRENCY = /^[A-Z]{3}$/;
const MAX_TARGET = 200;
const MAX_VALUE = 1e12;
// Each id only in its own plain form: no spaces, no `@`, no `+`, so a name, an e-mail or a written phone cannot pass.
// A Meta lead id is text from end to end: 17 digits and more do not fit a JavaScript number, so it is never one.
const ID_FORM: Record<PlatformIdKind, RegExp> = {
  metaLeadId: /^\d{1,32}$/,
  gclid: /^[A-Za-z0-9_-]{1,512}$/,
  wbraid: /^[A-Za-z0-9_-]{1,512}$/,
  gbraid: /^[A-Za-z0-9_-]{1,512}$/,
  ctwaClid: /^[A-Za-z0-9_-]{1,512}$/,
  fbc: /^fb\.[0-2]\.\d{10,16}\.[A-Za-z0-9_-]{1,500}$/,
};

const KNOWN = new Set(AD_RESULT_MESSAGE_KEYS);
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse control characters
const CONTROL = /[\u0000-\u001f\u007f]/;

function refuse(): never {
  throw new AdResultsError('invalid_message');
}

/**
 * Which part of a message does not fit (for the reason a row ends with; never logged with its value): `event_id`, `platform_id`
 * (missing, more than one, or not in its form), or `other` (target, time, value, currency, hashes, consent). null: it fits.
 */
export function adResultMessageProblem(
  input: Record<string, unknown>,
): 'event_id' | 'platform_id' | 'other' | null {
  try {
    checkAdResultMessage(input);
    return null;
  } catch {
    // below
  }
  if (typeof input.eventId !== 'string' || !EVENT_ID.test(input.eventId)) return 'event_id';
  const ids = PLATFORM_ID_KINDS.filter((k) => input[k] !== undefined);
  const one = ids[0];
  // hash-only: no id and at least one hash; the problem is then elsewhere (a hash not in its form, the target, the time, the value)
  if (ids.length === 0 && MATCH_KEY_KINDS.some((k) => input[k] !== undefined)) return 'other';
  if (ids.length !== 1 || one === undefined) return 'platform_id';
  const id = input[one];
  if (typeof id !== 'string' || !ID_FORM[one].test(id)) return 'platform_id';
  return 'other';
}

/** The one platform id of a message (the message must have passed `checkAdResultMessage`); null for a hash-only message. */
export function platformIdOrNull(
  m: AdResultMessage,
): { readonly kind: PlatformIdKind; readonly value: string } | null {
  for (const kind of PLATFORM_ID_KINDS) {
    const value = (m as Partial<Record<PlatformIdKind, string>>)[kind];
    if (value !== undefined) return { kind, value };
  }
  if (MATCH_KEY_KINDS.some((k) => (m as Partial<Record<MatchKeyKind, string>>)[k] !== undefined)) return null;
  return refuse();
}

/** The one platform id of a message that has one; throws `invalid_message` for a hash-only message (see `platformIdOrNull`). */
export function platformIdOf(m: AdResultMessage): { readonly kind: PlatformIdKind; readonly value: string } {
  return platformIdOrNull(m) ?? refuse();
}

/**
 * The run-time check of the closed type. Returns a fresh copy with only the known keys that have a value, so the
 * caller's object cannot change what is sent. Throws AdResultsError('invalid_message') and says nothing about which
 * key or value was wrong.
 */
export function checkAdResultMessage(input: unknown): AdResultMessage {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) refuse();
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) refuse();
  const src = input as Record<string, unknown>;
  for (const key of Reflect.ownKeys(src)) if (typeof key !== 'string' || !KNOWN.has(key)) refuse();

  const out: Record<string, unknown> = {};
  const { eventId, target, eventTime, value, currency, phoneSha256, emailSha256, consent } = src;
  if (typeof eventId !== 'string' || !EVENT_ID.test(eventId)) refuse();
  out.eventId = eventId;
  if (
    typeof target !== 'string' ||
    target.trim() === '' ||
    target.length > MAX_TARGET ||
    CONTROL.test(target)
  )
    refuse();
  out.target = target;
  if (!(eventTime instanceof Date) || Number.isNaN(eventTime.getTime())) refuse();
  out.eventTime = new Date(eventTime.getTime());

  if ((value === undefined) !== (currency === undefined)) refuse();
  if (value !== undefined) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_VALUE) refuse();
    if (typeof currency !== 'string' || !CURRENCY.test(currency)) refuse();
    out.value = value;
    out.currency = currency;
  }
  for (const [key, hash] of [
    ['phoneSha256', phoneSha256],
    ['emailSha256', emailSha256],
  ] as const) {
    if (hash === undefined) continue;
    if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) refuse();
    out[key] = hash;
  }
  if (consent !== undefined) {
    if (consent !== 'granted') refuse();
    out.consent = consent;
  }

  let ids = 0;
  for (const kind of PLATFORM_ID_KINDS) {
    const id = src[kind];
    if (id === undefined) continue;
    if (typeof id !== 'string' || !ID_FORM[kind].test(id)) refuse();
    out[kind] = id;
    ids += 1;
  }
  // exactly one id; or none, and then at least one hash (hash-only)
  if (ids > 1 || (ids === 0 && out.phoneSha256 === undefined && out.emailSha256 === undefined)) refuse();
  return Object.freeze(out) as unknown as AdResultMessage;
}
