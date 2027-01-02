// The provider-neutral messaging interface (PADR-081 item 1; M4-01).
//
// Every effect on a messaging provider (send, status read, template read, consent mirror, webhook registration,
// health) goes through `MessagingChannel`. One channel object is bound to ONE connection (one tenant, one number): the
// adapter that builds it holds the credentials, so nothing here takes a key, a secret or a connection row. No code
// outside an adapter knows a provider's wire names.
//
// Rules the types carry:
//   * A contact is a `ContactRef`, not a phone number: a sender can arrive without one (PADR-081 item 11).
//   * A send is addressed by our own `attemptId`, written before the call (PADR-081 item 6). The provider has no
//     idempotency key, so a repeated send is a repeated message; the channel never retries a send by itself.
//   * Answers are whitelisted and small. No raw provider response, URL, token or error body is ever returned.
//   * Statuses only move forward (`mergeStatus`); a duplicate or late event changes nothing.

import type { TemplateShape } from './template-shape.ts';

/** The providers the platform can have an adapter for. `meta_cloud` is the later second adapter (PADR-081 item 1). */
export type ProviderKind = 'simulator' | 'gallabox' | 'meta_cloud';

/**
 * Who a message goes to. `phone` holds digits with the country code and no plus sign (for example `971500000000`);
 * `provider_user` holds the provider's own id for a sender that has no phone number.
 */
export type ContactRef =
  | { readonly kind: 'phone'; readonly digits: string }
  | { readonly kind: 'provider_user'; readonly id: string };

/** What is sent. A template is addressed by name and language; its values are keyed by the template's variable names. */
export type OutboundContent =
  | { readonly kind: 'text'; readonly body: string }
  | {
      readonly kind: 'template';
      readonly templateName: string;
      readonly language: string;
      readonly bodyValues: Readonly<Record<string, string>>;
      /**
       * The payload of each quick-reply button of the template, in the template's own button order (M6-13, PADR-065).
       * Each one is a CODE OF OURS: the inbound path acts on the code a tap returns and never on what the person
       * typed, so a reply can never be guessed at from free text. Absent (the normal case): the buttons, if the
       * template has any, carry whatever the template itself set. An adapter without `quickReplyPayloads` sends none:
       * the buttons still appear, and a tap on one then does nothing but land on the staff thread.
       */
      readonly buttonPayloads?: readonly string[];
      /**
       * Where each payload goes: the 0-based position, among all the template's buttons, of its quick-reply button (the n-th payload
       * goes to the n-th position). Set by the send path only, from the template's own record; absent when that record does not
       * say where its quick replies are, and the adapter then sends no code (the buttons still work as the template made them).
       */
      readonly quickReplyIndexes?: readonly number[];
      /**
       * M15-TPL-SEND follow-up (2027-01-02): what replaces `{{1}}` in each link button of the template that has one, keyed by
       * the button's 0-based position among all the template's buttons. A staff member's text: never logged, never recorded on
       * the thread.
       */
      readonly urlButtonValues?: readonly { readonly index: number; readonly text: string }[];
      /**
       * An image, video or document header file, for a template whose header is one: the same stored key and short-lived link as
       * a `media` message (`link` set by the send path only, for the one call). `name` is the file's name in the header
       * (a neutral one of ours: the API never sees the staff member's file name).
       */
      readonly header?: {
        readonly media: OutboundMediaKind;
        readonly fileKey: string;
        readonly mimeType: string;
        readonly name: string;
        readonly link?: string;
      };
    }
  | {
      /**
       * M15-IX group B (PADR-111): a photo, video, audio or file a staff member sends, inside the 24-hour window only (the send
       * path's rule, as for text). `fileKey` is the one files helper's key of the stored file (ids only); the send path turns it
       * into `link`, a short-lived link of ours (media-link.ts), right before the call, so the stored content never holds one.
       * The adapter sends `link`, never the key. `caption`: the staff member's words under a photo, video or file (none for
       * audio); never logged.
       */
      readonly kind: 'media';
      readonly media: OutboundMediaKind;
      readonly fileKey: string;
      readonly mimeType: string;
      readonly caption?: string;
      /** set by the send path only, for the one call; absent in the stored content */
      readonly link?: string;
    };

/** What a staff file is sent as (Gallabox's and Meta's session-message types). */
export type OutboundMediaKind = 'image' | 'video' | 'audio' | 'document';
export const OUTBOUND_MEDIA_KINDS: readonly OutboundMediaKind[] = ['image', 'video', 'audio', 'document'];

export interface SendRequest {
  /** Our own id for this attempt (a uuid), recorded as `pending` before the call. Never sent to the provider as a key. */
  readonly attemptId: string;
  readonly to: ContactRef;
  /** Display name for a first contact; optional and never logged. */
  readonly displayName?: string;
  readonly content: OutboundContent;
}

/** A send the provider has accepted. Accepted is not delivered. */
export interface SendReceipt {
  /** The provider's id for the message: the delivery-status key (PADR-081 item 6). Personal data; never logged. */
  readonly providerMessageId: string;
  /** The provider's own client-side id, when it returns one (not stated for Gallabox; stored when present). */
  readonly localMessageId?: string;
  readonly acceptedAt: Date;
}

/** Delivery states in the order a message moves. `failed` ends a message that never reached the patient. */
export const MESSAGE_STATUSES = ['accepted', 'sent', 'delivered', 'read', 'failed'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

const RANK: Record<MessageStatus, number> = { accepted: 0, sent: 1, delivered: 2, read: 3, failed: 3 };

/**
 * The state after an event arrives. Never moves backwards: `sent` after `read` changes nothing, a repeated event
 * changes nothing. `failed` can end an `accepted` or `sent` message but never replaces a `delivered` or `read` one
 * (a late failure event for a message the patient already has is noise). Once `failed`, only `failed` stays.
 */
export function mergeStatus(current: MessageStatus, incoming: MessageStatus): MessageStatus {
  if (current === 'failed') return 'failed';
  if (incoming === 'failed') return RANK[current] >= RANK.delivered ? current : 'failed';
  return RANK[incoming] > RANK[current] ? incoming : current;
}

export interface MessageStatusRead {
  readonly status: MessageStatus;
  /** When the provider says the status was reached. */
  readonly at: Date;
  /** The provider's numeric failure codes only (Meta's, for example 131026); never a title or a text. */
  readonly failureCodes: readonly number[];
}

/** `UNKNOWN` is a category the adapter could not map. It is never guessed: the platform treats it as the strictest (marketing). */
export type TemplateCategory = 'UTILITY' | 'MARKETING' | 'AUTHENTICATION' | 'UNKNOWN';
/** Same words as `inbound.whatsapp_template.meta_status` so a read maps straight onto the registry. */
/** `UNKNOWN` is a status the adapter could not map (Gallabox does not list every value): never sendable. */
export type TemplateStatus = 'APPROVED' | 'PENDING' | 'REJECTED' | 'PAUSED' | 'DISABLED' | 'UNKNOWN';

export interface ProviderTemplate {
  readonly providerTemplateId: string;
  readonly name: string;
  readonly language: string;
  readonly category: TemplateCategory;
  readonly status: TemplateStatus;
  /** M15-TPL-SEND: the body, its named variables and the header, when the provider lists them (kept in the registry) */
  readonly shape?: TemplateShape;
}

/** Our consent record is the only source; the provider's flags are a mirror we write and never read (PADR-081 item 4). */
export interface ConsentMirror {
  readonly message: boolean;
  readonly marketing: boolean;
}

export const WEBHOOK_EVENTS = ['message_received', 'message_status', 'template_status'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export interface WebhookRegistration {
  /** The full callback URL. It carries our path token: treated as a secret, never returned by any read. */
  readonly callbackUrl: string;
  readonly events: readonly WebhookEvent[];
}

export interface WebhookInfo {
  readonly providerWebhookId: string;
  /** True when this webhook's URL is one of the URLs given to `listWebhooks` (the current and any earlier token): the reconcile only touches ours. */
  readonly ours: boolean;
  readonly disabled: boolean;
  readonly events: readonly WebhookEvent[];
}

export type QualityRating = 'high' | 'medium' | 'low' | 'unknown';

export interface ChannelHealth {
  /** True when the credentials work and the provider answered. A refused key or an outage is `ok: false`, not a throw. */
  readonly ok: boolean;
  readonly qualityRating: QualityRating;
  /** The provider's messaging tier or limit label, for the health screen only. */
  readonly tier: string | undefined;
  readonly accountStatus: string | undefined;
  /** The provider's daily limit when it states one. */
  readonly broadcastLimit: number | undefined;
  /**
   * M15-S5: why the check is not ok, when the adapter can tell: the keys were refused (`auth_failed`), the account or
   * the channel was not found or does not match the keys (`not_found`), or the provider could not be reached
   * (`unavailable`: a timeout, a dropped connection, a 5xx, a rate limit or an unreadable list), or the keys work but no
   * template names this channel (`no_templates`: not healthy, but a connect may go on WITHOUT claiming the channel, and
   * claims it when a template naming it is seen with the connection's own keys). Absent when ok, or when the adapter cannot say.
   */
  readonly problem?: ChannelHealthProblem;
}

export type ChannelHealthProblem = 'auth_failed' | 'not_found' | 'unavailable' | 'no_templates';

/** What a provider says about its rate limit on any answer (Gallabox: X-RateLimit-* headers). Adapters take an observer for it at construction, so every answer reaches the limiter (PADR-022), not only a 429. */
export interface RateLimitSnapshot {
  readonly limit: number;
  readonly remaining: number;
  readonly resetAt: Date;
}
export type RateLimitObserver = (snapshot: RateLimitSnapshot) => void;

/** What an adapter can do. A caller checks it instead of finding out by an error. */
export interface ChannelCapabilities {
  /** A send, or a consent mirror, to a `provider_user` contact. Gallabox documents only phone numbers (facts file, sections 3 and 11). */
  readonly providerUserRecipients: boolean;
  /**
   * A template send can carry a payload per quick-reply button (M6-13). Absent is false: the send path then drops the
   * payloads instead of guessing a wire shape, so confirm-by-reply is simply off on that adapter.
   */
  readonly quickReplyPayloads?: boolean;
}

export interface MessagingChannel {
  readonly provider: ProviderKind;
  readonly capabilities: ChannelCapabilities;

  /**
   * One attempt, one request, never retried here. Throws `MessagingError`; `sent` says whether a patient may have it.
   * The adapter does NOT check the template first: that needs a read of the template list, which carries the provider's
   * credentials, and Gallabox's send has no language field. The send path (M4-07) checks name, language, status and
   * category against the registry before it calls; a provider refusal arrives here as `invalid_request` or, when the
   * adapter can tell, `template_unknown` or `template_not_approved`. A `provider_user` contact on an adapter without
   * `providerUserRecipients` throws `unsupported`.
   */
  send(request: SendRequest): Promise<SendReceipt>;

  /** Pull the current delivery state; used to confirm a webhook status and by the reconcile. */
  readStatus(providerMessageId: string): Promise<MessageStatusRead>;

  /** Every template on this channel. Templates are made in the provider's app, never by us (PADR-081 item 7). */
  listTemplates(): Promise<readonly ProviderTemplate[]>;
  getTemplate(name: string, language: string): Promise<ProviderTemplate | undefined>;

  /** Write our consent record to the provider's flags. */
  mirrorConsent(contact: ContactRef, consent: ConsentMirror): Promise<void>;

  /**
   * Register the callback; returns the provider's webhook id. A write that is not idempotent: after an unreadable
   * answer the caller lists the webhooks before it registers again, or a duplicate is created.
   */
  registerWebhook(registration: WebhookRegistration): Promise<{ providerWebhookId: string }>;
  /**
   * The account's webhooks. `ours` is set by comparing each URL with `ownCallbackUrls` (the current URL and the earlier
   * ones of a rotated token, so an old webhook is still found); no URL is returned.
   */
  listWebhooks(ownCallbackUrls: readonly string[]): Promise<readonly WebhookInfo[]>;
  /** Point a webhook (for example one the provider disabled) at the callback again and enable it. */
  reRegisterWebhook(providerWebhookId: string, registration: WebhookRegistration): Promise<void>;
  removeWebhook(providerWebhookId: string): Promise<void>;

  /** A cheap authenticated call plus the quality and tier read for the health screen. */
  health(): Promise<ChannelHealth>;
}

/** M15-S8: which Gallabox servers an account is on. `ae` (UAE) sends `x-region: AE`; `default` sends no region header. */
export type GallaboxRegion = 'default' | 'ae';
export const GALLABOX_REGIONS: readonly GallaboxRegion[] = ['default', 'ae'];
export const isGallaboxRegion = (v: unknown): v is GallaboxRegion => v === 'default' || v === 'ae';
