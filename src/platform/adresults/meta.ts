// The Meta adapter of the ad results port (M16-13a part 1; PADR-101; decisions .local/m16-plans/m16-13a-decisions.md, facts
// m16-13a-facts.md, outline m16-13a1-outline.md). The only place that knows the Conversions API's address and field names.
// Nothing was called live.
//
// Rules that hold for every call:
//   * One fixed host (`META_GRAPH_HOST`) and one version (`META_API_VERSION`). A test address comes only through `testSeams`,
//     which is refused outside development and test; there is no configuration value for the host. The real host is refused
//     outside production (M16-13a part 2): development, tests and CI never reach Meta, whatever they are given.
//   * M16-13a part 2: a result with only a hashed phone or e-mail (no platform id; `matchKeys`) goes as a non-web event like a
//     website lead: `system_generated`, `user_data` { em?, ph? }, never `event_source` / `lead_event_source` (the CRM payload is only
//     for lead-form leads, which always carry a lead id). Meta's pages say a non-web event needs one valid key and em/ph are not on
//     the refused list (facts 9); no example shows em/ph alone, so acceptance is by inference. Repeats: the event id rule of every
//     non-WhatsApp event (48 hours); age: 7 days (facts 3, 4).
//   * One event per request. The event is written field by field from the closed message, never by spreading it; the Meta lead
//     id goes into the JSON as its digits, never through a JavaScript number.
//   * The token goes in the form body (`access_token`) of the event request and in the Authorization header of the token check
//     (a GET has no body); never in an address. It is revealed from the secret store by the reference the sender passes for this
//     turn (`SendOptions.connection`), once per request, and never kept.
//   * No redirect is followed; one deadline covers the whole exchange; the answer is read up to 64 KB, through a whitelist:
//     `events_received`, `error.code`, `error.error_subcode`. Meta's texts are never read out, kept or logged.
//   * Errors thrown here are AdResultsError codes only: never a token, an id, a click id, a hash or anything Meta wrote.
//   * Nothing is logged here. There is no logger in this file on purpose.
import type { Clock } from '../clock/index.ts';
import { isDevelopmentEnv, isProductionEnv } from '../config/index.ts';
import type { SecretRef, SecretStore } from '../secrets/index.ts';
import { AdResultsError } from './errors.ts';
import { classifyMetaError, metaAnswerOf, metaRetryAt } from './meta-errors.ts';
import { isTooOld } from './pace.ts';
import {
  type AdResultAnswer,
  type AdResultMessage,
  type AdResultSender,
  checkAdResultMessage,
  type MatchKeyKind,
  type PlatformIdKind,
  platformIdOrNull,
  type SenderLimits,
  type SendOptions,
} from './types.ts';

export const META_API_VERSION = 'v27.0';
export const META_GRAPH_HOST = 'https://graph.facebook.com';

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Meta removes repeats of an event id for 48 hours (the engine stops at 47); WhatsApp removes none. */
export const META_LIMITS: Readonly<Partial<Record<PlatformIdKind, SenderLimits>>> = {
  metaLeadId: { eventMaxAgeMs: 7 * DAY, clickMaxAgeMs: null, repeat: { kind: 'within', ms: 48 * HOUR } },
  fbc: { eventMaxAgeMs: 7 * DAY, clickMaxAgeMs: null, repeat: { kind: 'within', ms: 48 * HOUR } },
  ctwaClid: { eventMaxAgeMs: 7 * DAY, clickMaxAgeMs: null, repeat: { kind: 'never' } },
};
/** M16-13a part 2: a hashed phone or e-mail as the only key (the same 7 days and 48 hours as every non-WhatsApp event). */
export const META_MATCH_KEYS: Readonly<Partial<Record<MatchKeyKind, SenderLimits>>> = {
  phoneSha256: { eventMaxAgeMs: 7 * DAY, clickMaxAgeMs: null, repeat: { kind: 'within', ms: 48 * HOUR } },
  emailSha256: { eventMaxAgeMs: 7 * DAY, clickMaxAgeMs: null, repeat: { kind: 'within', ms: 48 * HOUR } },
};

const DEFAULT_TIMEOUT_MS = 10_000; // Meta advises 1.5 s; a longer wait is safer than a second send
const MAX_ANSWER_BYTES = 64 * 1024;
const FUTURE_SKEW_MS = 5 * 60_000;
const ACCOUNT_ID = /^\d{1,32}$/;
const LEAD_ID = /^[1-9]\d{0,31}$/; // a JSON number: no leading zero
const LEAD_EVENT_SOURCE = /^[A-Za-z0-9 ._-]{1,50}$/;

export type MetaConnectionPurpose = 'results' | 'test' | 'whatsapp';

/** The connection a turn goes over, as src/app reads it (M16-13a part 2): ids only. */
export interface MetaAccount {
  /** the dataset (pixel) id */
  readonly datasetId: string;
  /** the WhatsApp Business account id: exactly for `whatsapp` */
  readonly waAccountId?: string | undefined;
  readonly purpose: MetaConnectionPurpose;
  /** of the same row: a turn whose reference is another one is refused, so one connection's token never meets another's dataset */
  readonly secretRef: SecretRef;
}

/** TESTS ONLY, refused unless NODE_ENV is development or test: a local fake instead of Meta. */
export interface MetaTestSeams {
  readonly fetch?: typeof fetch;
  /** https, or plain http on the local machine */
  readonly baseUrl?: string;
}

export interface MetaSenderOptions {
  /** the business this adapter sends for: its token must carry that business's tag (M15) */
  readonly tenantId?: string;
  readonly clock: Clock;
  /** `custom_data.lead_event_source` of lead-form events: the product's name */
  readonly leadEventSource: string;
  /** the account of a connection by its id (src/app, in the business's transaction); undefined when it is not there */
  readonly account: (connectionId: string) => Promise<MetaAccount | undefined>;
  readonly secrets: Pick<SecretStore, 'reveal'>;
  readonly timeoutMs?: number;
  readonly testSeams?: MetaTestSeams;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const int = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) ? v : undefined;

/**
 * The address and the fetch to use: Meta's in production only, or a test seam in development and test only. NODE_ENV unset counts
 * as neither: no way out at all.
 */
function way(seams: MetaTestSeams | undefined): { base: string; doFetch: typeof fetch } {
  if (seams === undefined) {
    if (!isProductionEnv()) throw new AdResultsError('refused_outside_production');
    return { base: META_GRAPH_HOST, doFetch: fetch };
  }
  if (!isDevelopmentEnv()) throw new AdResultsError('refused_in_production');
  const base = (seams.baseUrl ?? META_GRAPH_HOST).replace(/\/+$/, '');
  if (!/^https:\/\/[^/]+$/.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base))
    throw new AdResultsError('unusable');
  return { base, doFetch: seams.fetch ?? fetch };
}

const tokenUsable = (t: string): boolean => t.length >= 10 && t.length <= 2048 && !/\s/.test(t);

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

/**
 * The one event as JSON text, field by field. `m` has passed `checkAdResultMessage`; ids and hashes are in their checked
 * forms, so JSON.stringify of a string is all the escaping they need. The lead id is written as its digits.
 */
export function metaEventJson(m: AdResultMessage, account: MetaAccount, leadEventSource: string): string {
  const id = platformIdOrNull(m);
  const s = JSON.stringify;
  const fields: string[] = [
    `"event_name":${s(m.target)}`,
    `"event_time":${Math.floor(m.eventTime.getTime() / 1000)}`,
    `"event_id":${s(m.eventId)}`,
  ];
  const user: string[] = [];
  const custom: string[] = [];
  const hashes = () => {
    if (m.emailSha256 !== undefined) user.push(`"em":${s(m.emailSha256)}`);
    if (m.phoneSha256 !== undefined) user.push(`"ph":${s(m.phoneSha256)}`);
  };
  if (id === null) {
    // only a hashed phone or e-mail (M16-13a part 2): a non-web event, NOT the CRM payload; never on WhatsApp
    if (account.purpose === 'whatsapp') throw new AdResultsError('not_supported');
    fields.push(`"action_source":"system_generated"`);
    hashes();
    if (user.length === 0) throw new AdResultsError('invalid_message');
  } else
    switch (id.kind) {
      case 'metaLeadId':
        if (!LEAD_ID.test(id.value)) throw new AdResultsError('invalid_message');
        fields.push(`"action_source":"system_generated"`);
        user.push(`"lead_id":${id.value}`);
        hashes();
        custom.push(`"event_source":"crm"`, `"lead_event_source":${s(leadEventSource)}`);
        break;
      case 'fbc':
        // a website lead (M16-13c): a non-web event, NOT the CRM payload (no event_source, no lead_event_source)
        fields.push(`"action_source":"system_generated"`);
        user.push(`"fbc":${s(id.value)}`);
        hashes();
        break;
      case 'ctwaClid':
        // a WhatsApp click ad (M16-13b): never hashes
        if (account.waAccountId === undefined) throw new AdResultsError('unusable');
        fields.push(`"action_source":"business_messaging"`, `"messaging_channel":"whatsapp"`);
        user.push(`"whatsapp_business_account_id":${s(account.waAccountId)}`, `"ctwa_clid":${s(id.value)}`);
        break;
      default:
        throw new AdResultsError('not_supported');
    }
  if (m.value !== undefined && m.currency !== undefined)
    custom.push(`"value":${s(m.value)}`, `"currency":${s(m.currency)}`);
  fields.push(`"user_data":{${user.join(',')}}`);
  if (custom.length > 0) fields.push(`"custom_data":{${custom.join(',')}}`);
  return `{${fields.join(',')}}`;
}

/** Does the connection fit the message and the mode? Test mode never reaches a live dataset. */
function fits(kind: PlatformIdKind | null, account: MetaAccount, mode: SendOptions['mode']): boolean {
  if (!ACCOUNT_ID.test(account.datasetId)) return false;
  if (kind === 'ctwaClid')
    return (
      account.purpose === 'whatsapp' &&
      account.waAccountId !== undefined &&
      ACCOUNT_ID.test(account.waAccountId)
    );
  return account.purpose === (mode === 'test' ? 'test' : 'results') && account.waAccountId === undefined;
}

export function createMetaSender(o: MetaSenderOptions): AdResultSender {
  if (!LEAD_EVENT_SOURCE.test(o.leadEventSource)) throw new AdResultsError('unusable');
  const { base, doFetch } = way(o.testSeams);
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function tokenOf(ref: SecretRef): Promise<string> {
    let token: string;
    try {
      token = await o.secrets.reveal(ref, o.tenantId);
    } catch {
      throw new AdResultsError('unusable'); // the stored token cannot be read: nothing was asked
    }
    if (!tokenUsable(token)) throw new AdResultsError('unusable');
    return token;
  }

  return {
    platform: 'meta',
    limits: META_LIMITS,
    matchKeys: META_MATCH_KEYS,
    async send(input, so): Promise<AdResultAnswer> {
      const m = checkAdResultMessage(input);
      const id = platformIdOrNull(m);
      // with a platform id its own rule; with only a hashed phone or e-mail the rule of those keys (the same numbers)
      const rule = id ? META_LIMITS[id.kind] : META_MATCH_KEYS.phoneSha256;
      if (!rule) throw new AdResultsError('not_supported');
      // Meta has no test dataset for WhatsApp ad leads: a test would count live (M16-13b decides the test way)
      if (id?.kind === 'ctwaClid' && so.mode === 'test') throw new AdResultsError('not_supported');
      if (id?.kind === 'metaLeadId' && !LEAD_ID.test(id.value)) throw new AdResultsError('invalid_message');
      if (so.signal.aborted) return { kind: 'no_answer' }; // never left us
      const now = o.clock.now();
      if (isTooOld({ limits: rule, eventTime: m.eventTime, now }))
        return { kind: 'refused', code: 'event_too_old' };
      if (m.eventTime.getTime() > now.getTime() + FUTURE_SKEW_MS)
        return { kind: 'refused', code: 'event_in_future' };
      if (!so.connection) throw new AdResultsError('unusable');
      let account: MetaAccount | undefined;
      try {
        account = await o.account(so.connection.id);
      } catch {
        throw new AdResultsError('unusable');
      }
      if (!account || !fits(id?.kind ?? null, account, so.mode)) throw new AdResultsError('unusable');
      // the connection was swapped since the turn was taken, or the two do not belong together: nothing was asked
      if (account.secretRef !== so.connection.secretRef) throw new AdResultsError('unusable');
      const event = metaEventJson(m, account, o.leadEventSource);
      const token = await tokenOf(so.connection.secretRef);
      const body = new URLSearchParams({ data: `[${event}]`, access_token: token }).toString();
      return post(`${base}/${META_API_VERSION}/${account.datasetId}/events`, body, so.signal);
    },
  };

  /** One event request; every outcome is an answer, never an error. */
  async function post(url: string, body: string, signal: AbortSignal): Promise<AdResultAnswer> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const both = AbortSignal.any([signal, ctl.signal]);
    try {
      let res: Response;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body,
          signal: both,
          redirect: 'error', // a redirect could carry the token elsewhere
        });
      } catch {
        return { kind: 'no_answer' }; // it may have arrived
      }
      const ok = res.status >= 200 && res.status < 300;
      const parsed = parse(await readCapped(res, MAX_ANSWER_BYTES));
      if (ok)
        return isObj(parsed) && parsed.events_received === 1 ? { kind: 'accepted' } : { kind: 'no_answer' };
      const err = isObj(parsed) && isObj(parsed.error) ? parsed.error : undefined;
      const now = o.clock.now();
      const c = classifyMetaError(
        res.status,
        int(err?.code),
        int(err?.error_subcode),
        res.headers.get('retry-after') !== null,
      );
      return metaAnswerOf(c, metaRetryAt(res.headers, now));
    } finally {
      clearTimeout(timer);
    }
  }
}

export type MetaTokenCheck = 'connected' | 'token_refused' | 'unchecked' | 'unavailable';

/**
 * The check of a token when a business connects (decision 4): GET /{dataset}?fields=id,name once. `connected`: Meta answered with
 * this dataset; `token_refused` (190, 102): save nothing; `unchecked`: Meta did not let us check it (any other refusal, or another
 * dataset in the answer): it may still be saved; `unavailable`: no answer (network, timeout, 5xx). Nothing of the answer is kept.
 */
export async function checkMetaToken(o: {
  datasetId: string;
  token: string;
  clock: Clock;
  signal?: AbortSignal;
  timeoutMs?: number;
  testSeams?: MetaTestSeams;
}): Promise<MetaTokenCheck> {
  if (!ACCOUNT_ID.test(o.datasetId)) throw new AdResultsError('unusable');
  if (!tokenUsable(o.token)) return 'token_refused';
  const { base, doFetch } = way(o.testSeams);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = o.signal ? AbortSignal.any([o.signal, ctl.signal]) : ctl.signal;
  try {
    let res: Response;
    try {
      res = await doFetch(`${base}/${META_API_VERSION}/${o.datasetId}?fields=id,name`, {
        method: 'GET',
        headers: { authorization: `Bearer ${o.token}`, accept: 'application/json' },
        signal,
        redirect: 'error',
      });
    } catch {
      return 'unavailable';
    }
    const parsed = parse(await readCapped(res, MAX_ANSWER_BYTES));
    if (res.status >= 200 && res.status < 300)
      return isObj(parsed) && parsed.id === o.datasetId ? 'connected' : 'unchecked'; // ids as text, never as numbers
    const err = isObj(parsed) && isObj(parsed.error) ? parsed.error : undefined;
    const code = int(err?.code);
    if (code === 190 || code === 102) return 'token_refused';
    if (code === undefined && res.status >= 500) return 'unavailable';
    if (code === 1 || code === 2) return 'unavailable';
    return 'unchecked';
  } finally {
    clearTimeout(timer);
  }
}
