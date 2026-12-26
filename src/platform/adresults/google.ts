// The Google adapter of the ad results port (M16-14b part 1; PADR-101; decisions .local/m16-plans/m16-14b-decisions.md, facts
// m16-14b-facts.md, outline m16-14b1-outline.md). The only place that knows the Data Manager API's address and field names.
// Nothing was called live. Not connected to the product yet: src/app opens it in part 2.
//
// Rules that hold for every call:
//   * One fixed host (`DATAMANAGER_HOST`). A test address comes only through `testSeams`, refused outside development and test;
//     there is no configuration value for the host.
//   * One event per request (decision 13). The body is written field by field from the closed message, never by spreading it.
//   * The access token is handed in by the caller (`accessToken`, part 2 keeps it in memory) and goes in the Authorization header
//     only, never in an address. This file never reads a secret.
//   * No redirect is followed; one deadline covers the whole exchange; the answer is read up to 64 KB, through a whitelist:
//     `requestId`, the status and its reasons, and the error codes of google-errors.ts. Google's texts are never read out or kept.
//   * Errors thrown here are AdResultsError codes only: never a token, an account number, a click id, a hash or Google's text.
//   * Nothing is logged here. There is no logger in this file on purpose.
import type { Clock } from '../clock/index.ts';
import { isDevelopmentEnv, isProductionEnv } from '../config/index.ts';
import type { SecretRef } from '../secrets/index.ts';
import { AdResultsError } from './errors.ts';
import {
  classifyGoogleError,
  googleAnswerOf,
  googleErrorFacts,
  googleRetryAt,
  googleStatusAnswer,
} from './google-errors.ts';
import { isTooOld } from './pace.ts';
import {
  type AdResultAnswer,
  type AdResultMessage,
  type AdResultSender,
  checkAdResultMessage,
  MATCH_KEY_KINDS,
  type MatchKeyKind,
  type PlatformIdKind,
  platformIdOrNull,
  type SenderLimits,
  type SendOptions,
} from './types.ts';

export const DATAMANAGER_HOST = 'https://datamanager.googleapis.com';
/** The only value Google shows for this kind of conversion action (decision 1); one constant. */
export const GOOGLE_EVENT_SOURCE = 'WEB';

const MINUTE = 60_000;
const DAY = 86_400_000;
/** By click id: 90 days (decision 8); Google keeps the transaction id per conversion action with no end given (facts 4). */
export const GOOGLE_LIMITS: Readonly<Partial<Record<PlatformIdKind, SenderLimits>>> = {
  gclid: { eventMaxAgeMs: 90 * DAY, clickMaxAgeMs: 90 * DAY, repeat: { kind: 'always' } },
  wbraid: { eventMaxAgeMs: 90 * DAY, clickMaxAgeMs: 90 * DAY, repeat: { kind: 'always' } },
  gbraid: { eventMaxAgeMs: 90 * DAY, clickMaxAgeMs: 90 * DAY, repeat: { kind: 'always' } },
};
/** By the hashed phone or e-mail alone: 63 days, no click age (decision 8). */
export const GOOGLE_MATCH_KEYS: Readonly<Partial<Record<MatchKeyKind, SenderLimits>>> = {
  phoneSha256: { eventMaxAgeMs: 63 * DAY, clickMaxAgeMs: null, repeat: { kind: 'always' } },
  emailSha256: { eventMaxAgeMs: 63 * DAY, clickMaxAgeMs: null, repeat: { kind: 'always' } },
};

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const FUTURE_SKEW_MS = 5 * MINUTE;
const ACCOUNT = /^\d{10}$/;
/** the conversion action's number, as text */
const ACTION = /^\d{1,20}$/;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

// ---- the pace of this process ---------------------------------------------------------------------------------------------

/** Below Google's 300 a minute per project, for sending and for status questions apart (facts 6). */
export const GOOGLE_PER_MINUTE = 250;
/** "We recommend sending up to 10 requests concurrently" (facts 6). */
export const GOOGLE_IN_FLIGHT = 10;
/** How long a request waits for a place in flight before it answers `busy` (part 2: a full cap is the process's, not the business's). */
export const GOOGLE_IN_FLIGHT_WAIT_MS = 2_000;
export type GoogleBucket = 'ingest' | 'status';

/**
 * One per process, made by src/app and shared by every Google sender (part 2): a minute window per bucket and a cap on requests in
 * flight. A full minute answers `busy` (not counted) without a request. A full cap first waits a short while for a place (part 2,
 * audit: the cap is the whole process's, so one business must not get the engine's growing back-off for it); only then `busy`.
 */
export class GooglePace {
  readonly #perMinute: number;
  readonly #maxInFlight: number;
  readonly #waitMs: number;
  readonly #sent: Record<GoogleBucket, number[]> = { ingest: [], status: [] };
  readonly #waiting: (() => void)[] = [];
  #inFlight = 0;

  constructor(o: { perMinute?: number; inFlight?: number; waitMs?: number } = {}) {
    this.#perMinute = Math.max(1, Math.floor(o.perMinute ?? GOOGLE_PER_MINUTE));
    this.#maxInFlight = Math.max(1, Math.floor(o.inFlight ?? GOOGLE_IN_FLIGHT));
    this.#waitMs = Math.max(0, Math.floor(o.waitMs ?? GOOGLE_IN_FLIGHT_WAIT_MS));
  }

  #recent(b: GoogleBucket, now: Date): number[] {
    const from = now.getTime() - MINUTE;
    this.#sent[b] = this.#sent[b].filter((t) => t > from);
    return this.#sent[b];
  }

  /** Takes one request of the bucket and one place in flight; false: no room (nothing was taken). */
  take(b: GoogleBucket, now: Date): boolean {
    const list = this.#recent(b, now);
    if (list.length >= this.#perMinute || this.#inFlight >= this.#maxInFlight) return false;
    list.push(now.getTime());
    this.#inFlight += 1;
    return true;
  }

  /**
   * `take`, but when only the cap in flight is full it waits for a place (no back-off): until a request ends, at most `waitMs` real
   * milliseconds, or until `signal` aborts. false: no room (nothing was taken).
   */
  async enter(b: GoogleBucket, now: Date, signal: AbortSignal): Promise<boolean> {
    if (this.take(b, now)) return true;
    if (this.freeAt(b, now) !== null || this.#waitMs === 0 || signal.aborted) return false;
    const woken = await new Promise<boolean>((resolve) => {
      const finish = (v: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
        const i = this.#waiting.indexOf(wake);
        if (i >= 0) this.#waiting.splice(i, 1);
        resolve(v);
      };
      const wake = () => finish(true);
      const aborted = () => finish(false);
      const timer = setTimeout(() => finish(false), this.#waitMs);
      this.#waiting.push(wake);
      signal.addEventListener('abort', aborted, { once: true });
    });
    return woken && !signal.aborted && this.take(b, now);
  }

  /** The request taken by `take` has ended (answered, failed or aborted); the first waiting request gets the place. */
  done(): void {
    this.#inFlight = Math.max(0, this.#inFlight - 1);
    this.#waiting.shift()?.();
  }

  /** When the bucket has room again: null when only the cap in flight is full (the engine's own wait). */
  freeAt(b: GoogleBucket, now: Date): Date | null {
    const list = this.#recent(b, now);
    if (list.length < this.#perMinute) return null;
    return new Date((list[list.length - this.#perMinute] as number) + MINUTE + 1);
  }

  inFlight(): number {
    return this.#inFlight;
  }
}

// ---- the sender --------------------------------------------------------------------------------------------------------

/** The connection a turn goes over, as src/app reads it (part 2; the active row only): numbers and the reference. */
export interface GoogleAccount {
  /** the Google Ads account that owns the conversion action: 10 digits */
  readonly customerId: string;
  /** the manager account the person signed in through, or null (direct access) */
  readonly loginCustomerId: string | null;
  /** of the same row: a turn whose reference is another one is refused */
  readonly secretRef: SecretRef;
}

/** The answer of the access token source: the shape of google-oauth.ts `GoogleRefreshAnswer`. */
export type GoogleAccessAnswer =
  | { readonly kind: 'ok'; readonly accessToken: { expose(): string } }
  | { readonly kind: 'access_expired'; readonly code: 'expired' | 'no_permission' }
  | { readonly kind: 'busy'; readonly retryAt: Date | null }
  | { readonly kind: 'unusable' };

/** TESTS ONLY, refused unless NODE_ENV is development or test: a local fake instead of Google. */
export interface GoogleTestSeams {
  readonly fetch?: typeof fetch;
  /** https, or plain http on the local machine */
  readonly baseUrl?: string;
}

export interface GoogleSenderOptions {
  readonly clock: Clock;
  readonly pace: GooglePace;
  /** the account of a connection by its id (src/app, in the business's transaction); undefined when it is not active */
  readonly account: (connectionId: string) => Promise<GoogleAccount | undefined>;
  /** an access token for this connection (src/app: in memory by connection id AND reference, refreshed 5 minutes before its end) */
  readonly accessToken: (connection: {
    readonly id: string;
    readonly secretRef: SecretRef;
  }) => Promise<GoogleAccessAnswer>;
  readonly timeoutMs?: number;
  readonly testSeams?: GoogleTestSeams;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The address and the fetch to use: Google's in production only, or a test seam in development and test only. NODE_ENV unset counts
 * as neither: no way out at all (as meta.ts).
 */
function way(seams: GoogleTestSeams | undefined): { base: string; doFetch: typeof fetch } {
  if (seams === undefined) {
    if (!isProductionEnv()) throw new AdResultsError('refused_outside_production');
    return { base: DATAMANAGER_HOST, doFetch: fetch };
  }
  if (!isDevelopmentEnv()) throw new AdResultsError('refused_in_production');
  const base = (seams.baseUrl ?? DATAMANAGER_HOST).replace(/\/+$/, '');
  if (!/^https:\/\/[^/]+$/.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base))
    throw new AdResultsError('unusable');
  return { base, doFetch: seams.fetch ?? fetch };
}

/** The answer's body, at most `max` bytes, as text; null when it is too large or cannot be read. */
async function readCapped(res: Response, max: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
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

function parse(text: string | null): unknown {
  if (text === null || text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The rule of a hash-only message: the strictest of its hashes (undefined: Google matches by none of them). */
function keyRule(m: AdResultMessage): SenderLimits | undefined {
  const rules = MATCH_KEY_KINDS.filter((k) => (m as Partial<Record<MatchKeyKind, string>>)[k] !== undefined)
    .map((k) => GOOGLE_MATCH_KEYS[k])
    .filter((r): r is SenderLimits => r !== undefined);
  return rules.sort((a, b) => a.eventMaxAgeMs - b.eventMaxAgeMs)[0];
}

const gadsAccount = (accountId: string) => ({ accountType: 'GOOGLE_ADS', accountId });

/**
 * The ingest request, field by field (outline "Request"). `m` has passed `checkAdResultMessage`. One click id (gclid, else wbraid,
 * else gbraid: the message carries one); hashes only with a gclid or alone, never with wbraid or gbraid (decision 1); consent
 * granted only on a real yes, personalisation always denied (decision 6); `validateOnly` only in test mode. `value` replaces the
 * message's value (the correction to 0); the currency stays the message's.
 */
export function googleIngestBody(
  m: AdResultMessage,
  account: GoogleAccount,
  o: { readonly validateOnly: boolean; readonly value?: number },
): Record<string, unknown> {
  if (!ACTION.test(m.target)) throw new AdResultsError('invalid_message');
  const id = platformIdOrNull(m);
  if (id && GOOGLE_LIMITS[id.kind] === undefined) throw new AdResultsError('not_supported');
  const destination: Record<string, unknown> = { operatingAccount: gadsAccount(account.customerId) };
  if (account.loginCustomerId !== null) destination.loginAccount = gadsAccount(account.loginCustomerId);
  destination.productDestinationId = m.target;

  const event: Record<string, unknown> = {
    eventTimestamp: m.eventTime.toISOString(),
    eventSource: GOOGLE_EVENT_SOURCE,
    transactionId: m.eventId,
  };
  if (id) event.adIdentifiers = { [id.kind]: id.value };
  const value = o.value ?? m.value;
  if (value !== undefined && m.currency !== undefined) {
    event.conversionValue = value;
    event.currency = m.currency;
  }
  event.consent =
    m.consent === 'granted'
      ? { adPersonalization: 'CONSENT_DENIED', adUserData: 'CONSENT_GRANTED' }
      : { adPersonalization: 'CONSENT_DENIED' };
  const identifiers: Record<string, string>[] = [];
  if (id === null || id.kind === 'gclid') {
    if (m.emailSha256 !== undefined) identifiers.push({ emailAddress: m.emailSha256 });
    if (m.phoneSha256 !== undefined) identifiers.push({ phoneNumber: m.phoneSha256 });
  }
  if (identifiers.length > 0) event.userData = { userIdentifiers: identifiers };

  const body: Record<string, unknown> = { destinations: [destination] };
  if (identifiers.length > 0) body.encoding = 'HEX';
  body.events = [event];
  if (o.validateOnly) body.validateOnly = true;
  return body;
}

export function createGoogleSender(o: GoogleSenderOptions): AdResultSender {
  const { base, doFetch } = way(o.testSeams);
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  /** The connection of this turn, checked: its account and an access token. Not ok: the answer to give, no request. */
  async function open(
    so: SendOptions,
  ): Promise<{ account: GoogleAccount; token: string } | { answer: AdResultAnswer }> {
    if (!so.connection) throw new AdResultsError('unusable');
    let account: GoogleAccount | undefined;
    try {
      account = await o.account(so.connection.id);
    } catch {
      throw new AdResultsError('unusable');
    }
    if (
      !account ||
      !ACCOUNT.test(account.customerId) ||
      (account.loginCustomerId !== null && !ACCOUNT.test(account.loginCustomerId))
    )
      throw new AdResultsError('unusable');
    // the connection was swapped since the turn was taken, or the two do not belong together: nothing was asked
    if (account.secretRef !== so.connection.secretRef) throw new AdResultsError('unusable');
    let access: GoogleAccessAnswer;
    try {
      access = await o.accessToken({ id: so.connection.id, secretRef: so.connection.secretRef });
    } catch {
      throw new AdResultsError('unusable');
    }
    switch (access.kind) {
      case 'ok': {
        let token: string;
        try {
          token = access.accessToken.expose();
        } catch {
          throw new AdResultsError('unusable');
        }
        if (token.length < 10 || token.length > 4096 || !/^[\x21-\x7e]+$/.test(token))
          throw new AdResultsError('unusable');
        return { account, token };
      }
      case 'access_expired':
        return { answer: { kind: 'access_expired', code: access.code } };
      case 'busy':
        return { answer: { kind: 'busy', retryAt: access.retryAt, taken: 'no' } };
      default:
        throw new AdResultsError('unusable');
    }
  }

  /** The checks before any request: the rule of the message, the age, the time. */
  function prepare(input: unknown): { m: AdResultMessage; rule: SenderLimits } {
    const m = checkAdResultMessage(input);
    const id = platformIdOrNull(m);
    const rule = id ? GOOGLE_LIMITS[id.kind] : keyRule(m);
    if (!rule) throw new AdResultsError('not_supported');
    if (!ACTION.test(m.target)) throw new AdResultsError('invalid_message');
    return { m, rule };
  }

  function tooOld(m: AdResultMessage, rule: SenderLimits): AdResultAnswer | null {
    const now = o.clock.now();
    if (isTooOld({ limits: rule, eventTime: m.eventTime, now }))
      return { kind: 'refused', code: 'event_too_old' };
    if (m.eventTime.getTime() > now.getTime() + FUTURE_SKEW_MS)
      return { kind: 'refused', code: 'event_in_future' };
    return null;
  }

  /** One request; every outcome is an answer, never an error (except our own project's: unusable). */
  async function call(
    bucket: GoogleBucket,
    method: 'GET' | 'POST',
    url: string,
    token: string,
    body: string | null,
    signal: AbortSignal,
    read: (parsed: unknown) => AdResultAnswer,
  ): Promise<AdResultAnswer> {
    const now = o.clock.now();
    if (!(await o.pace.enter(bucket, now, signal)))
      return { kind: 'busy', retryAt: o.pace.freeAt(bucket, now), taken: 'no' };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const both = AbortSignal.any([signal, ctl.signal]);
    try {
      let res: Response;
      try {
        res = await doFetch(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...(body === null ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === null ? {} : { body }),
          signal: both,
          redirect: 'error', // a redirect could carry the token elsewhere
        });
      } catch {
        return { kind: 'no_answer' }; // it may have arrived
      }
      const parsed = parse(await readCapped(res, MAX_ANSWER_BYTES));
      if (res.status >= 200 && res.status < 300) return read(parsed);
      const c = classifyGoogleError(res.status, googleErrorFacts(parsed), bucket === 'status');
      if (c.kind === 'ours') throw new AdResultsError('unusable'); // the API is not switched on in our project
      const at = o.clock.now();
      return googleAnswerOf(c, at, googleRetryAt(res.headers, at));
    } finally {
      clearTimeout(timer);
      o.pace.done();
    }
  }

  async function ingest(
    so: SendOptions,
    bodyOf: (account: GoogleAccount) => Record<string, unknown>,
    ok: (parsed: unknown) => AdResultAnswer,
  ): Promise<AdResultAnswer> {
    const opened = await open(so);
    if ('answer' in opened) return opened.answer;
    if (so.signal.aborted) return { kind: 'no_answer' };
    const body = JSON.stringify(bodyOf(opened.account));
    return call('ingest', 'POST', `${base}/v1/events:ingest`, opened.token, body, so.signal, (parsed) =>
      ok(parsed),
    );
  }

  const requestIdOf = (parsed: unknown): string | undefined =>
    isObj(parsed) && typeof parsed.requestId === 'string' && REQUEST_ID.test(parsed.requestId)
      ? parsed.requestId
      : undefined;

  return {
    platform: 'google',
    limits: GOOGLE_LIMITS,
    matchKeys: GOOGLE_MATCH_KEYS,

    async send(input, so) {
      const { m, rule } = prepare(input);
      if (so.signal.aborted) return { kind: 'no_answer' }; // never left us
      const old = tooOld(m, rule);
      if (old) return old;
      const test = so.mode === 'test';
      return ingest(
        so,
        (account) => googleIngestBody(m, account, { validateOnly: test }),
        (parsed) => {
          // validate-only stores nothing and has no status to ask for: it proves form and access only (decision 10)
          if (test) return { kind: 'accepted' };
          const requestId = requestIdOf(parsed);
          return requestId ? { kind: 'taken', requestId } : { kind: 'no_answer' };
        },
      );
    },

    async check(requestId, so) {
      if (!REQUEST_ID.test(requestId)) throw new AdResultsError('invalid_message');
      if (so.signal.aborted) return { kind: 'no_answer' };
      const opened = await open(so);
      if ('answer' in opened) return opened.answer;
      const url = `${base}/v1/requestStatus:retrieve?requestId=${encodeURIComponent(requestId)}`;
      return call('status', 'GET', url, opened.token, null, so.signal, (parsed) =>
        googleStatusAnswer(parsed, requestId, o.clock.now()),
      );
    },

    async correct(input, so) {
      const { m } = prepare(input);
      // a correction sets a value that was sent to 0; without one there is nothing to correct, and test mode has no status
      if (m.value === undefined || m.currency === undefined) throw new AdResultsError('invalid_message');
      if (so.mode === 'test') throw new AdResultsError('not_supported');
      if (so.signal.aborted) return { kind: 'no_answer' };
      return ingest(
        so,
        (account) => googleIngestBody(m, account, { validateOnly: false, value: 0 }),
        // "Google was asked": the 200 is all there is to know (decision 5)
        () => ({ kind: 'accepted' }),
      );
    },
  };
}
