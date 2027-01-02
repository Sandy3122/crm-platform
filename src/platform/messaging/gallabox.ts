// The Gallabox adapter of MessagingChannel (PADR-081; M4-04). The only place that knows Gallabox's URLs and field names for
// outbound calls (the inbound webhook bodies are in gallabox-inbound.ts). Every wire name below is taken literally from
// the published collection (docs/status/GALLABOX-CONTRACT-FACTS.md); nothing was called live.
//
// Rules that hold for every call:
//   * Headers `apiKey` and `apiSecret` only. The query-string variant of the send (keys in the URL) is never used.
//   * M15-S8: an account on Gallabox's UAE servers also needs `x-region: AE` on every call (Gallabox support, 2026-12-31);
//     the region is stored with the key pair and read with it. Every other account sends no region header.
//   * Every answer is read through a whitelist of named fields and the raw body is dropped in the same function. The
//     template list carries the provider's access token and password; the webhook list carries our own path token.
//   * No error body is documented, so errors are classified by status code and never quote a body, a URL, a number or a text.
//   * A send is ONE request and is never retried here. A timeout, a lost connection or an unreadable answer on a send is
//     `outcome_unknown`: the caller never sends it again by itself (PADR-081 item 6).
//   * The rate-limit headers of every answer are handed to an observer, not only on a 429.
//   * Nothing is logged here. There is no logger in this file on purpose.
import type { Clock } from '../clock/index.ts';
import { isUuid } from '../ids.ts';
import type { SecretStore } from '../secrets/index.ts';
import { SecretError } from '../secrets/index.ts';
import { MessagingError } from './errors.ts';
import { parseGallaboxTime } from './gallabox-inbound.ts';
import {
  makeShape,
  type TemplateHeader,
  type TemplateShape,
  type TemplateUnsupported,
  type TemplateUrlButton,
  variablesIn,
} from './template-shape.ts';
import type {
  ChannelCapabilities,
  ChannelHealth,
  ConsentMirror,
  ContactRef,
  GallaboxRegion,
  MessageStatus,
  MessageStatusRead,
  MessagingChannel,
  ProviderTemplate,
  QualityRating,
  RateLimitObserver,
  SendReceipt,
  SendRequest,
  TemplateCategory,
  TemplateStatus,
  WebhookEvent,
  WebhookInfo,
  WebhookRegistration,
} from './types.ts';

export const GALLABOX_BASE_URL = 'https://server.gallabox.com';
const DEFAULT_TIMEOUT_MS = 15_000;
const DIGITS = /^[1-9][0-9]{6,14}$/;
const MAX_ANSWER_BYTES = 1_048_576; // no documented answer is larger; a bigger one is refused
const MAX_TEXT = 4096; // WhatsApp's own limit for a text message body
const MAX_CAPTION = 1024; // WhatsApp's own limit for a media caption
/** WhatsApp's own limit for a quick-reply button payload. */
const BUTTON_PAYLOAD_MAX = 128;
const URL_SUFFIX_MAX = 512; // the text that replaces {{1}} in a link button (WhatsApp's whole link stops at 2000)

export interface GallaboxCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
  /** absent (a pair stored before M15-S8) reads as `default` */
  readonly region?: GallaboxRegion;
}

export interface GallaboxOptions {
  readonly accountId: string;
  readonly channelId: string;
  /** Resolved on each call, so a stored key pair is read only when it is used and never held. */
  readonly credentials: () => Promise<GallaboxCredentials>;
  readonly clock: Clock;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly onRateLimit?: RateLimitObserver;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 255): string | undefined =>
  typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined;
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Our events to Gallabox's event names (docs/status/GALLABOX-CONTRACT-FACTS.md section 5). */
const EVENT_NAMES: Readonly<Record<WebhookEvent, readonly string[]>> = {
  message_received: ['Message.Received'],
  message_status: ['Message.WA.Status.Received', 'Message.WA.Status.Failed'],
  template_status: ['Template.Status'],
};
const EVENT_OF = new Map<string, WebhookEvent>(
  (Object.entries(EVENT_NAMES) as [WebhookEvent, readonly string[]][]).flatMap(([ours, theirs]) =>
    theirs.map((n) => [n, ours] as const),
  ),
);

const CATEGORY: ReadonlyMap<string, TemplateCategory> = new Map([
  ['UTILITY', 'UTILITY'],
  ['MARKETING', 'MARKETING'],
  ['AUTHENTICATION', 'AUTHENTICATION'],
]);
const HEADER_FORMAT: ReadonlyMap<string, TemplateHeader> = new Map([
  ['TEXT', 'text'],
  ['IMAGE', 'image'],
  ['VIDEO', 'video'],
  ['DOCUMENT', 'document'],
]);
/** Buttons a template send needs no value for: a quick reply (its payload is optional), a call, a fixed link. */
const PLAIN_BUTTONS: ReadonlySet<string> = new Set(['QUICK_REPLY', 'PHONE_NUMBER', 'URL']);

/**
 * M15-TPL-SEND: a listed template's body, variables and header, from its `components` (Gallabox's template record,
 * Postman collection "List WhatsApp Templates", read 2027-01-02). The variables are read from the body text itself, the
 * names Gallabox keys `bodyValues` by (its `variables` field lists the same names). An image, video or document header is
 * filled with a file at send time (`headerValues`); a link button that ends in a variable is filled with a text
 * (`buttonValues`, sub_type `url`); both are in the shape. A template whose send would need more than that (a header
 * variable, another kind of header, a button with another kind of value, a carousel) is marked so staff are told before
 * WhatsApp refuses it. Undefined when the record carries no body.
 */
function shapeOf(raw: Obj): TemplateShape | undefined {
  if (!Array.isArray(raw.components)) return undefined;
  let body: string | undefined;
  let header: TemplateHeader = 'none';
  let unsupported: TemplateUnsupported | null = null;
  const urlButtons: TemplateUrlButton[] = [];
  const quickReplies: number[] = [];
  const mark = (why: TemplateUnsupported) => {
    unsupported ??= why;
  };
  for (const c of raw.components) {
    if (!isObj(c)) continue;
    const type = (str(c.type) ?? '').toUpperCase();
    if (type === 'BODY') body = typeof c.text === 'string' ? c.text : body;
    else if (type === 'HEADER') {
      header = HEADER_FORMAT.get((str(c.format) ?? 'TEXT').toUpperCase()) ?? 'other';
      if (header === 'other') mark('layout');
      else if (header === 'text' && typeof c.text === 'string' && variablesIn(c.text).length > 0)
        mark('header_variable');
    } else if (type === 'BUTTONS') {
      const buttons = Array.isArray(c.buttons) ? c.buttons : [];
      buttons.forEach((b, index) => {
        const kind = isObj(b) ? (str(b.type) ?? '').toUpperCase() : '';
        const url = isObj(b) && typeof b.url === 'string' ? b.url : '';
        const variables = variablesIn(url).length;
        if (!PLAIN_BUTTONS.has(kind) || variables > 1) mark('buttons');
        else if (variables === 1) {
          const label = isObj(b) ? str(b.text) : undefined;
          urlButtons.push({ index, url, ...(label !== undefined ? { text: label.slice(0, 100) } : {}) });
        } else if (kind === 'QUICK_REPLY') quickReplies.push(index);
      });
    } else if (type !== 'FOOTER') mark('layout');
  }
  return makeShape({
    body,
    header,
    sample: raw.isSystemTemplate === true,
    unsupported,
    urlButtons,
    quickReplies,
  });
}

const TEMPLATE_STATUS: ReadonlyMap<string, TemplateStatus> = new Map([
  ['approved', 'APPROVED'],
  ['pending', 'PENDING'],
  ['rejected', 'REJECTED'],
  ['paused', 'PAUSED'],
  ['disabled', 'DISABLED'],
]);
const MESSAGE_STATUS: ReadonlyMap<string, MessageStatus> = new Map([
  ['sent', 'sent'],
  ['delivered', 'delivered'],
  ['read', 'read'],
  ['failed', 'failed'],
  ['error', 'failed'],
]);
const QUALITY: ReadonlyMap<string, QualityRating> = new Map([
  ['high', 'high'],
  ['green', 'high'],
  ['medium', 'medium'],
  ['yellow', 'medium'],
  ['low', 'low'],
  ['red', 'low'],
]);

interface CallOptions {
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  /** A send: nothing is retried, and anything unclear is an unknown outcome rather than "nothing was sent". */
  readonly isSend?: boolean;
}

export function createGallaboxChannel(opts: GallaboxOptions): MessagingChannel {
  const base = (opts.baseUrl ?? GALLABOX_BASE_URL).replace(/\/+$/, '');
  // the key headers go to this address only: https, or plain http to the local machine for tests; never named in an error
  if (!/^https:\/\/[^/]+$/.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base))
    throw new Error('gallabox: the base address must be https');
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  /** A path segment; a value that cannot be encoded (a lone surrogate) is a refused call, never a thrown URIError. */
  const enc = (v: string): string => {
    try {
      return encodeURIComponent(v);
    } catch {
      throw new MessagingError('invalid_request');
    }
  };

  // `quickReplyPayloads`: the documented send takes "button values" on a template (facts file section 3), but the
  // field name of a quick-reply payload is NOT in the documentation. The shape below is an ASSUMPTION to confirm on
  // the first real call; it is sent only for a send that asks for confirm buttons (M6-13), which a tenant switches on
  // deliberately, so an ordinary reminder can never be refused by it.
  const capabilities: ChannelCapabilities = { providerUserRecipients: false, quickReplyPayloads: true };

  /** One HTTP call. Returns the parsed JSON (never kept by the caller) or throws a MessagingError. */
  async function call(method: string, path: string, o: CallOptions = {}): Promise<unknown> {
    const isSend = o.isSend === true;
    const unclear = (): MessagingError => new MessagingError(isSend ? 'outcome_unknown' : 'unavailable');
    let creds: GallaboxCredentials;
    try {
      creds = await opts.credentials();
    } catch {
      // the stored key pair could not be read: nothing was sent
      throw new MessagingError('auth_failed');
    }
    let url: URL;
    try {
      url = new URL(base + path);
    } catch {
      throw new MessagingError('invalid_request'); // nothing was sent
    }
    for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = {
      apiKey: creds.apiKey,
      apiSecret: creds.apiSecret,
      accept: 'application/json',
    };
    if (creds.region === 'ae') headers['x-region'] = 'AE';
    if (o.body !== undefined) headers['content-type'] = 'application/json';

    // ONE deadline for the whole exchange, the reading of the answer included: a provider that sends its headers and
    // then stalls must not leave a send "pending" for ever (the worker's lease would run out and the job would run again)
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      let res: Response;
      try {
        res = await doFetch(url, {
          method,
          headers,
          ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
          signal: ctl.signal,
          redirect: 'error', // a redirect could carry the key headers elsewhere
        });
      } catch {
        // a timeout, a refused or a dropped connection: for a send the message may have gone, for a read nothing is lost
        throw unclear();
      }

      observe(res.headers);
      const status = res.status;
      if (status === 401 || status === 403) {
        await drain(res);
        throw new MessagingError('auth_failed');
      }
      if (status === 429) {
        await drain(res);
        throw new MessagingError('rate_limited', { retryAt: retryAt(res.headers) });
      }
      if (status === 404) {
        await drain(res);
        throw new MessagingError(isSend ? 'invalid_request' : 'not_found');
      }
      if (status >= 400 && status < 500) {
        await drain(res);
        throw new MessagingError('invalid_request');
      }
      // 5xx: the request left, so a server error on a send does not say whether the message was queued.
      // 1xx and 3xx are not answers this API gives: a redirect is never followed, and is not an acceptance either.
      if (status >= 500 || status < 200 || status >= 300) {
        await drain(res);
        throw unclear();
      }
      if (status === 204) return undefined;
      try {
        return JSON.parse(await readCapped(res, MAX_ANSWER_BYTES)) as unknown;
      } catch {
        // an accepted send whose answer cannot be read in time or in size is an unknown outcome, never "nothing was sent"
        throw unclear();
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** The answer's text, read in pieces under the deadline, refused above a size cap. */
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

  const drain = async (res: Response): Promise<void> => {
    // the body is never read for its content; it is cancelled so the connection can be reused
    await res.body?.cancel().catch(() => undefined);
  };

  function observe(h: Headers): void {
    if (!opts.onRateLimit) return;
    const limit = Number(h.get('x-ratelimit-limit'));
    const remaining = Number(h.get('x-ratelimit-remaining'));
    const reset = Number(h.get('x-ratelimit-reset'));
    if ([limit, remaining, reset].every((n) => Number.isFinite(n)) && h.get('x-ratelimit-limit') !== null) {
      try {
        opts.onRateLimit({ limit, remaining, resetAt: new Date(reset * 1000) });
      } catch {
        // an observer that fails must never turn an answer we already have (a 202!) into an error
      }
    }
  }

  function retryAt(h: Headers): Date {
    const reset = Number(h.get('x-ratelimit-reset'));
    // the documented 429 text says "try again in 60 seconds"; the header is the authoritative source when present
    return Number.isFinite(reset) && reset > 0
      ? new Date(reset * 1000)
      : new Date(opts.clock.now().getTime() + 60_000);
  }

  // --- whitelist parsers: each returns new objects made only of named fields; the raw value is not kept ---------------

  /**
   * One template entry, or undefined for a malformed one (no id, name or language). M15-S5: Gallabox's documented template
   * objects (`_id, name, language, category, status, components`) may carry no top-level `channelId` or `accountId`. The
   * facts file (section 11) says each listed template carries the whole channel record; it does not name that record's id
   * fields, so `channel.id` / `channel._id`, `channel.accountId` and `account.id` are read as our fake and the docs
   * example show them (to confirm on the first live call: facts file section 13). A template that names no channel or
   * account at all is listed as the account's, but it never proves the channel (see `health`).
   */
  function parseTemplate(
    raw: unknown,
  ):
    | { template: ProviderTemplate; channelId: string | undefined; accountId: string | undefined }
    | undefined {
    if (!isObj(raw)) return undefined;
    const id = str(raw.id) ?? str(raw._id);
    const name = str(raw.name);
    const language = str(raw.language);
    const nestedChannel = isObj(raw.channel) ? raw.channel : undefined;
    const nestedAccount = isObj(raw.account) ? raw.account : undefined;
    const channelId = str(raw.channelId) ?? str(nestedChannel?.id) ?? str(nestedChannel?._id);
    const accountId = str(raw.accountId) ?? str(nestedChannel?.accountId) ?? str(nestedAccount?.id);
    if (!id || !name || !language) return undefined;
    const shape = shapeOf(raw);
    return {
      channelId,
      accountId,
      template: {
        providerTemplateId: id,
        name,
        language,
        category: CATEGORY.get((str(raw.category) ?? '').toUpperCase()) ?? 'UNKNOWN',
        status: TEMPLATE_STATUS.get((str(raw.status) ?? '').toLowerCase()) ?? 'UNKNOWN',
        ...(shape ? { shape } : {}),
      },
    };
  }

  /**
   * The template list for the account: only OUR channel's templates, and the four health fields of our channel's record.
   * `health` is set only when a template NAMES our channel (top-level or nested): that is the proof, with these keys, that
   * the channel is the account's. `unnamed` counts ours that name no channel; `others` the well-formed templates that name
   * ANOTHER channel or account; `malformed` the entries skipped as unreadable. None of them is ever an error.
   */
  async function readTemplates(): Promise<{
    templates: ProviderTemplate[];
    health: ChannelHealth | undefined;
    unnamed: number;
    others: number;
    malformed: number;
  }> {
    const body = await call('GET', `/devapi/accounts/${enc(opts.accountId)}/whatsappTemplates`);
    // an answer that is not a list is not an empty list: reading it as empty would shrink the templates silently
    if (!Array.isArray(body)) throw new MessagingError('unavailable');
    const items = body;
    const templates: ProviderTemplate[] = [];
    let health: ChannelHealth | undefined;
    let unnamed = 0;
    let named = 0;
    let others = 0;
    let malformed = 0;
    for (const raw of items) {
      const t = parseTemplate(raw);
      if (!t) {
        malformed++;
        continue;
      }
      // a template that names no channel or account belongs to the one asked; one that names another is not ours
      if (
        (t.channelId !== undefined && t.channelId !== opts.channelId) ||
        (t.accountId !== undefined && t.accountId !== opts.accountId)
      ) {
        others++;
        continue;
      }
      templates.push(t.template);
      if (t.channelId === undefined) {
        unnamed++;
        continue;
      }
      named++;
      const recordId =
        isObj(raw) && isObj(raw.channel) ? (str(raw.channel.id) ?? str(raw.channel._id)) : undefined;
      if (
        !health &&
        isObj(raw) &&
        isObj(raw.channel) &&
        isObj(raw.channel.whatsapp) &&
        (recordId === undefined || recordId === opts.channelId)
      ) {
        const w = raw.channel.whatsapp;
        health = {
          ok: true,
          qualityRating: QUALITY.get((str(w.currentQualityRating) ?? '').toLowerCase()) ?? 'unknown',
          tier: str(w.currentTier),
          accountStatus: str(w.fbAccountStatus),
          broadcastLimit: num(w.broadcastLimit),
        };
      }
    }
    // a channel record the answer did not carry still counts as found when a template naming our channel was listed
    if (!health && named > 0)
      health = {
        ok: true,
        qualityRating: 'unknown',
        tier: undefined,
        accountStatus: undefined,
        broadcastLimit: undefined,
      };
    return { templates, health, unnamed, others, malformed };
  }

  function checkPhone(c: ContactRef): string {
    if (c.kind !== 'phone') throw new MessagingError('unsupported');
    if (!DIGITS.test(c.digits)) throw new MessagingError('invalid_request');
    return c.digits;
  }

  const WEBHOOK_NAME = 'CRM Platform';

  function webhookBody(reg: WebhookRegistration): { name: string; requestUrl: string; events: string[] } {
    if (!/^https:\/\//.test(reg.callbackUrl) || reg.events.length === 0)
      throw new MessagingError('invalid_request');
    const events = [...new Set(reg.events.flatMap((e) => EVENT_NAMES[e] ?? []))];
    if (events.length === 0) throw new MessagingError('invalid_request');
    // Gallabox refuses a webhook without a name (422 "Not a valid Webhook with name undefined", seen 2026-12-31)
    return { name: WEBHOOK_NAME, requestUrl: reg.callbackUrl, events };
  }

  // Some Gallabox plans refuse the `Template.Status` event (403 "Action not allowed - Please upgrade your plan", seen
  // 2026-12-31) while the same keys may register every other event. The keys are already proven by the connect's check,
  // so on a refusal the webhook is registered once more without the template events: template statuses still arrive by
  // the template sync, which lists them. Messages and their statuses never depend on the plan.
  async function withoutPlanLockedEvents<T>(
    reg: WebhookRegistration,
    send: (body: ReturnType<typeof webhookBody>) => Promise<T>,
  ): Promise<T> {
    try {
      return await send(webhookBody(reg));
    } catch (e) {
      const rest = reg.events.filter((ev) => ev !== 'template_status');
      const nothingToDrop = rest.length === 0 || rest.length === reg.events.length;
      if (!(e instanceof MessagingError) || e.code !== 'auth_failed' || nothingToDrop) throw e;
      return send(webhookBody({ ...reg, events: rest }));
    }
  }

  const webhookId = (id: string): string => {
    if (id.length === 0 || id.length > 255) throw new MessagingError('not_found');
    return enc(id);
  };

  return {
    provider: 'gallabox',
    capabilities,

    async send(request: SendRequest): Promise<SendReceipt> {
      // validated before any call: a refusal here sends nothing
      if (!isUuid(request.attemptId)) throw new MessagingError('invalid_request');
      const phone = checkPhone(request.to);
      let whatsapp: Obj;
      if (request.content.kind === 'text') {
        const body = request.content.body;
        if (body.trim().length === 0 || body.length > MAX_TEXT) throw new MessagingError('invalid_request');
        whatsapp = { type: 'text', text: { body } };
      } else if (request.content.kind === 'media') {
        // M15-IX group B (PADR-111): a session message of type image, video, audio or document. The shape is Gallabox's
        // published one (collection 17087523/Tzz7QJTJ, "Send Image / Video / Document / Audio Message", read 2027-01-01):
        // `whatsapp: { type, <type>: { caption?, path, mimeType } }`; audio carries no caption. `path` is our own short-lived
        // link (https only), never a storage link. Whether Gallabox fetches it at once is confirmed on the first live send.
        const m = request.content;
        if (m.link === undefined || !/^https:\/\//.test(m.link) || m.link.length > 2048)
          throw new MessagingError('invalid_request');
        if (m.caption !== undefined && (m.media === 'audio' || m.caption.length > MAX_CAPTION))
          throw new MessagingError('invalid_request');
        whatsapp = {
          type: m.media,
          [m.media]: {
            ...(m.caption !== undefined && m.caption.trim().length > 0 ? { caption: m.caption } : {}),
            path: m.link,
            mimeType: m.mimeType,
          },
        };
      } else {
        const t = request.content;
        if (t.templateName.length === 0) throw new MessagingError('invalid_request');
        // bodyValues are keyed by the template's variable NAMES ({{variable_1}} -> variable_1), never by position unless
        // the template itself says {{1}}. An empty value is refused here, before any call: Gallabox accepts it and
        // WhatsApp then fails the message (132000), which staff would only learn from a later status event.
        if (Object.entries(t.bodyValues).some(([k, v]) => k.length === 0 || v.trim().length === 0))
          throw new MessagingError('invalid_request');
        // Gallabox addresses a template by name alone; the language is checked against the registry by the send path
        const buttons = t.buttonPayloads ?? [];
        if (buttons.some((b) => b.length === 0 || b.length > BUTTON_PAYLOAD_MAX))
          throw new MessagingError('invalid_request');
        const urls = t.urlButtonValues ?? [];
        if (
          urls.some(
            (u) => u.text.length === 0 || u.text.length > URL_SUFFIX_MAX || !Number.isInteger(u.index),
          )
        )
          throw new MessagingError('invalid_request');
        // A header file: the same short-lived link and rules as a session media message (`path` above is `mediaUrl` here)
        const h = t.header;
        if (h !== undefined && (h.link === undefined || !/^https:\/\//.test(h.link) || h.link.length > 2048))
          throw new MessagingError('invalid_request');
        // Gallabox's published shape (Postman collection 17087523/Tzz7QJTJ, "Send WhatsApp Template", read 2027-01-02):
        // `buttonValues` is a LIST, one entry per button that carries a value: `{ index, sub_type, parameters }`, `index`
        // the button's 0-based position among all the template's buttons; a quick reply sends
        // `{ type: 'payload', payload }`, a link button `{ type: 'text', text: <what replaces {{1}}> }`. A header file is
        // `headerValues: { mediaUrl, mediaName }`.
        // The n-th code goes on the template's n-th quick-reply button, at the position the template's own record gave (a link
        // button may come first). Without those positions, or with fewer than codes, NO code is sent: a code is never put on
        // a button by guess, and the buttons still work as the template made them.
        const where = t.quickReplyIndexes;
        const placed =
          where !== undefined &&
          where.length >= buttons.length &&
          where.every((i) => Number.isInteger(i) && i >= 0)
            ? buttons
            : [];
        const buttonValues = [
          ...placed.map((payload, n) => ({
            index: (where as readonly number[])[n] as number,
            sub_type: 'quick_reply',
            parameters: { type: 'payload', payload },
          })),
          ...urls.map((u) => ({
            index: u.index,
            sub_type: 'url',
            parameters: { type: 'text', text: u.text },
          })),
        ].sort((a, b) => a.index - b.index);
        // one value per button: two entries for the same position would be an ambiguous send
        if (new Set(buttonValues.map((b) => b.index)).size !== buttonValues.length)
          throw new MessagingError('invalid_request');
        whatsapp = {
          type: 'template',
          template: {
            templateName: t.templateName,
            ...(h !== undefined ? { headerValues: { mediaUrl: h.link, mediaName: h.name } } : {}),
            bodyValues: { ...t.bodyValues },
            ...(buttonValues.length > 0 ? { buttonValues } : {}),
          },
        };
      }
      const answer = await call('POST', '/devapi/messages/whatsapp', {
        isSend: true,
        body: {
          channelId: opts.channelId,
          channelType: 'whatsapp',
          recipient: { name: request.displayName ?? 'WhatsApp contact', phone },
          // notification mode: assigned to nobody, so no Gallabox bot or agent takes the conversation (PADR-081 item 9)
          context: { type: 'notification' },
          whatsapp,
        },
      });
      const id = isObj(answer) ? str(answer.id) : undefined;
      if (!id) throw new MessagingError('outcome_unknown'); // accepted, but the id cannot be read
      const local = isObj(answer) ? str(answer.localMessageId) : undefined;
      return {
        providerMessageId: id,
        ...(local ? { localMessageId: local } : {}),
        acceptedAt: opts.clock.now(),
      };
    },

    async readStatus(providerMessageId: string): Promise<MessageStatusRead> {
      if (providerMessageId.length === 0 || providerMessageId.length > 255)
        throw new MessagingError('not_found');
      const a = await call(
        'GET',
        `/devapi/accounts/${enc(opts.accountId)}/messages/${enc(providerMessageId)}/status`,
      );
      if (!isObj(a)) throw new MessagingError('unavailable');
      // `received`, `unknown` and `deleted` are not delivery states: they read as `accepted`, which never moves a status
      const status = MESSAGE_STATUS.get((str(a.status) ?? '').toLowerCase()) ?? 'accepted';
      const codes = Array.isArray(a.errors)
        ? a.errors
            .map((e) => (isObj(e) ? num(e.code) : undefined))
            .filter((c): c is number => c !== undefined)
        : [];
      return { status, at: parseGallaboxTime(a.timestamp) ?? opts.clock.now(), failureCodes: codes };
    },

    async listTemplates(): Promise<readonly ProviderTemplate[]> {
      return (await readTemplates()).templates;
    },

    async getTemplate(name: string, language: string): Promise<ProviderTemplate | undefined> {
      return (await readTemplates()).templates.find((t) => t.name === name && t.language === language);
    },

    async mirrorConsent(contact: ContactRef, consent: ConsentMirror): Promise<void> {
      const phone = checkPhone(contact);
      // the name is left out on purpose: the upsert would otherwise overwrite a real name with a number
      await call('POST', '/devapi/contacts/upsert', {
        body: { phone: [`+${phone}`], messageOptIn: consent.message, marketingOptIn: consent.marketing },
      });
    },

    async registerWebhook(reg: WebhookRegistration): Promise<{ providerWebhookId: string }> {
      const a = await withoutPlanLockedEvents(reg, (body) => call('POST', '/devapi/webhooks', { body }));
      const id = isObj(a) ? str(a.id) : undefined;
      if (!id) throw new MessagingError('unavailable');
      return { providerWebhookId: id };
    },

    async listWebhooks(ownCallbackUrls: readonly string[]): Promise<readonly WebhookInfo[]> {
      const a = await call('GET', '/devapi/webhooks');
      const own = new Set(ownCallbackUrls);
      const out: WebhookInfo[] = [];
      if (!Array.isArray(a)) throw new MessagingError('unavailable'); // see the template list: never read as empty
      for (const raw of a) {
        if (!isObj(raw)) continue;
        const id = str(raw.id) ?? str(raw._id);
        if (!id) continue;
        const events = Array.isArray(raw.events)
          ? [
              ...new Set(
                raw.events.flatMap((e) => {
                  const ours = typeof e === 'string' ? EVENT_OF.get(e) : undefined;
                  return ours ? [ours] : [];
                }),
              ),
            ]
          : [];
        // the URL is compared and dropped here: it carries our path token and is never returned
        out.push({
          providerWebhookId: id,
          ours: typeof raw.requestUrl === 'string' && own.has(raw.requestUrl),
          disabled: raw.disabled === true,
          events,
        });
      }
      return out;
    },

    async reRegisterWebhook(providerWebhookId: string, reg: WebhookRegistration): Promise<void> {
      await withoutPlanLockedEvents(reg, (body) =>
        call('PATCH', `/devapi/webhooks/${webhookId(providerWebhookId)}`, {
          body: { ...body, disabled: false },
        }),
      );
    },

    async removeWebhook(providerWebhookId: string): Promise<void> {
      await call('DELETE', `/devapi/webhooks/${webhookId(providerWebhookId)}`);
    },

    async health(): Promise<ChannelHealth> {
      const down: ChannelHealth = {
        ok: false,
        qualityRating: 'unknown',
        tier: undefined,
        accountStatus: undefined,
        broadcastLimit: undefined,
      };
      try {
        const read = await readTemplates();
        // ok only with the proof: a template that names our channel, read with these keys
        if (read.health) return read.health;
        // The check is scoped to OUR channel and account: keys that work but see only templates that name another channel
        // or account do not own this channel, and are not ok (M4-03 audit, item 1): connecting would claim a channel id
        // that may be another business's.
        if (read.others > 0 && read.unnamed === 0) return { ...down, problem: 'not_found' };
        // M15-S5: entries were listed but none could be read: Gallabox's answer is not usable (never healthy on it)
        if (read.malformed > 0 && read.unnamed === 0) return { ...down, problem: 'unavailable' };
        // M15-S5: the keys work but no template names our channel (none at all, or only templates naming no channel).
        // `no_templates`: a connect goes on without claiming the channel, and claims it once a template naming it is seen
        // with these keys (connection.ts, owner's choice 2026-12-30).
        return { ...down, problem: 'no_templates' };
      } catch (e) {
        if (!(e instanceof MessagingError)) throw e;
        // M15-S5: three causes told apart (never a body, a URL or a text): wrong keys, an account or channel Gallabox
        // does not know, and Gallabox not reachable. Anything else stays without a cause (the caller's fixed code).
        if (e.code === 'auth_failed') return { ...down, problem: 'auth_failed' };
        if (e.code === 'not_found') return { ...down, problem: 'not_found' };
        if (e.code === 'unavailable' || e.code === 'rate_limited') return { ...down, problem: 'unavailable' };
        return down;
      }
    },
  };
}

/**
 * A Gallabox channel for a stored connection: the key pair is read from the secret store on each call and not held.
 * This is the one place outside the secret store (and the Unite client) that reveals a secret (boundary test).
 */
export function gallaboxChannelFromSecret(
  secrets: SecretStore,
  secretRef: string,
  target: { accountId: string; channelId: string },
  rest: Omit<GallaboxOptions, 'accountId' | 'channelId' | 'credentials'>,
  /** the business of the connection: its key pair must carry that business's tag (M15) */
  tenantId?: string,
): MessagingChannel {
  return createGallaboxChannel({
    ...rest,
    ...target,
    credentials: async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          await secrets.reveal(secretRef as Parameters<SecretStore['reveal']>[0], tenantId),
        );
      } catch (e) {
        if (e instanceof SecretError) throw e;
        throw new SecretError('invalid');
      }
      if (!isObj(parsed) || typeof parsed.apiKey !== 'string' || typeof parsed.apiSecret !== 'string')
        throw new SecretError('invalid');
      return { apiKey: parsed.apiKey, apiSecret: parsed.apiSecret, region: regionOf(parsed) };
    },
  });
}

/** The region stored beside a key pair; a pair stored before M15-S8 (or any other value) is `default`. */
const regionOf = (parsed: Obj): GallaboxRegion => (parsed.region === 'ae' ? 'ae' : 'default');

/**
 * M15-S8: the Gallabox region stored with a connection's key pair, for the settings screen. Only that one field is
 * returned, never a key. A secret that cannot be read answers `default`, as a pair stored before the region existed.
 */
export async function gallaboxStoredRegion(
  secrets: SecretStore,
  secretRef: string,
  tenantId: string,
): Promise<GallaboxRegion> {
  try {
    const parsed: unknown = JSON.parse(
      await secrets.reveal(secretRef as Parameters<SecretStore['reveal']>[0], tenantId),
    );
    return isObj(parsed) ? regionOf(parsed) : 'default';
  } catch {
    return 'default';
  }
}

/**
 * M15-S8: change the region stored with a connection's key pair. The secret is rewritten in place (same reference, the
 * business's own tag); the key pair and the number to display stay as they are and are never returned. Throws when the
 * secret cannot be read as a Gallabox pair (nothing is written then).
 */
export async function setGallaboxStoredRegion(
  secrets: SecretStore,
  secretRef: string,
  tenantId: string,
  region: GallaboxRegion,
): Promise<void> {
  const ref = secretRef as Parameters<SecretStore['reveal']>[0];
  let parsed: unknown;
  try {
    parsed = JSON.parse(await secrets.reveal(ref, tenantId));
  } catch (e) {
    if (e instanceof SecretError) throw e;
    throw new SecretError('invalid');
  }
  if (!isObj(parsed) || typeof parsed.apiKey !== 'string' || typeof parsed.apiSecret !== 'string')
    throw new SecretError('invalid');
  if (regionOf(parsed) === region) return;
  await secrets.rotate(ref, JSON.stringify({ ...parsed, region }), tenantId);
}

/**
 * Whether the store says it has no such key pair. A store that fails or cannot be read is an error, never a "missing". The
 * value is not looked at or returned.
 */
export async function gallaboxSecretMissing(
  secrets: SecretStore,
  secretRef: string,
  tenantId: string,
): Promise<boolean> {
  // another deployment's or business's secret is an error (its code), never "missing"
  try {
    await secrets.reveal(secretRef as Parameters<SecretStore['reveal']>[0], tenantId);
    return false;
  } catch (e) {
    if (e instanceof SecretError && e.code === 'not_found') return true;
    throw e;
  }
}

/**
 * The number to display that the settings route stored beside a connect's key pair (M4-10: the request row holds no
 * number, so the worker reads it from the same secret). Only that one field is returned, never a key; undefined when
 * the secret has none or cannot be read as one.
 */
export async function gallaboxStoredDisplayPhone(
  secrets: SecretStore,
  secretRef: string,
  tenantId?: string,
): Promise<string | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await secrets.reveal(secretRef as Parameters<SecretStore['reveal']>[0], tenantId));
  } catch {
    return undefined;
  }
  if (!isObj(parsed) || typeof parsed.displayPhone !== 'string') return undefined;
  const phone = parsed.displayPhone;
  return phone.length > 0 && phone.length <= 50 ? phone : undefined;
}
