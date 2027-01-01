// Provider-neutral inbound events and their authenticity rules (PADR-081 item 5; M4-02).
//
// A provider adapter turns a raw webhook body into an `InboundEvent`. Everything after that (the checks, the parking
// rule, the silence rule) never sees a provider's wire names. Nothing here touches the database: the route (M4-03)
// supplies the connection's facts through `ConnectionFacts` and acts on the verdict.
//
// What an event may carry is limited on purpose: an event lives in memory for one request. What is kept afterwards
// (a parked record) holds a keyed hash of each identifier and a reason code, never the message or the number.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { parkedIdentifier } from './limits.ts';
import type { ContactRef, MessageStatus } from './types.ts';

/**
 * M15-WA-M: what a received message that is not plain text carries, in words a chat line can name. Provider-neutral; the
 * adapter fills it. No media id, link or bytes.
 */
export type MessageContentKind =
  | 'image'
  | 'voice'
  | 'audio'
  | 'video'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contacts'
  | 'reply';
export interface MessageContent {
  readonly kind: MessageContentKind;
  /** the words sent with a photo, a video or a file (Meta allows 1,024 characters; over 4,096 reads as none) */
  readonly caption?: string;
  /** a file's name as the sender's phone gave it, cleaned like a profile name, at most 255 characters */
  readonly fileName?: string;
}

export type InboundEvent =
  | {
      readonly kind: 'message_received';
      readonly accountId: string;
      readonly channelId: string;
      /** The provider's id for the message (the dedupe key). */
      readonly providerMessageId: string;
      /** A phone sender. Undefined for a sender with no phone number (then see `providerUserId`). */
      readonly from: ContactRef | undefined;
      /**
       * The provider's own id for a sender that has no phone number (a business-scoped user id), exactly as sent.
       * Set only when `from` is undefined. Personal data; never logged.
       */
      readonly providerUserId: string | undefined;
      /** The sender's WhatsApp profile name, trimmed and capped; personal data, never logged. */
      readonly profileName: string | undefined;
      /** A click-to-WhatsApp ad referral: whitelisted string fields only, or undefined. */
      readonly referral: Readonly<Record<string, string>> | undefined;
      /** The provider's own message type, for example `text` or `image` (M4-05; see `content` for what a chat line shows). */
      readonly messageType: string;
      readonly text: string | undefined;
      /**
       * The PAYLOAD a quick-reply or list tap returns (Meta's `button.payload`, `interactive.button_reply.id`,
       * `interactive.list_reply.id`), when it looks like a code of ours. Not the label the person saw, and never the
       * words they typed: confirm-by-reply acts on this and nothing else (M6-13, PADR-065). Undefined for a typed
       * message, and for a tap whose payload is the provider's or the template's own.
       */
      readonly replyPayload: string | undefined;
      /** M15-WA-M: the kind of a message that is not plain text, with its caption and file name; undefined for text */
      readonly content: MessageContent | undefined;
      readonly at: Date | undefined;
    }
  | {
      readonly kind: 'message_status';
      readonly providerMessageId: string;
      readonly status: MessageStatus;
      readonly at: Date | undefined;
      readonly failureCodes: readonly number[];
      /**
       * The recipient the provider names (`recipient_id`), as digits without "+", or undefined when it is not a phone
       * number. Personal data: compared with the attempt's keyed hash, never stored or logged (M4 review M1).
       */
      readonly recipientDigits?: string;
    }
  | {
      readonly kind: 'template_status';
      readonly providerTemplateId: string;
      readonly name: string;
      readonly language: string;
      readonly newStatus: string;
    }
  /** A shape the adapter does not know. The reason is a fixed code, never a copy of the body. */
  | { readonly kind: 'unrecognised'; readonly reason: UnrecognisedReason };

export type UnrecognisedReason =
  | 'not_an_object'
  | 'unknown_shape'
  | 'missing_field'
  | 'unsupported_status'
  | 'unsupported_type';

/** What the route knows about one connection. Lookups are the route's (a database read); the rule here is pure. */
export interface ConnectionFacts {
  readonly accountId: string;
  readonly channelId: string;
  /** True when this connection has an attempt (a message we sent) with this provider message id. */
  hasMessage(providerMessageId: string): Promise<boolean>;
  /** True when this connection has listed a template with this provider template id. */
  hasTemplate(providerTemplateId: string): Promise<boolean>;
}

export type ParkReason =
  | 'wrong_account'
  | 'wrong_channel'
  | 'unknown_message'
  | 'unknown_template'
  | UnrecognisedReason;

export type InboundVerdict =
  | {
      readonly accept: true;
      /**
       * True for a status or template event: the body carries no proof and the path token alone is all that backs it,
       * so the caller reads the state back from the provider before trusting a delivery or approval state
       * (PADR-081 item 5). False for a received message, which is accepted as it came.
       */
      readonly readBack: boolean;
    }
  | {
      readonly accept: false;
      readonly reason: ParkReason;
      /** True when a later re-read of the provider can settle it (a status for a message we may not have written yet). */
      readonly reread: boolean;
    };

/**
 * Whether an event really belongs to this connection. The path token has already identified the connection; this
 * second check stops a call that carries a valid token but someone else's (or an invented) identifiers.
 *   * a received message must carry this connection's account and channel ids;
 *   * a status event (no account or channel in its body) must name one of this connection's own messages;
 *   * a template event must name a template this connection has listed;
 *   * an unrecognised shape is parked, never dropped and never guessed at.
 */
export async function checkInbound(event: InboundEvent, facts: ConnectionFacts): Promise<InboundVerdict> {
  switch (event.kind) {
    case 'message_received':
      if (event.accountId !== facts.accountId)
        return { accept: false, reason: 'wrong_account', reread: false };
      if (event.channelId !== facts.channelId)
        return { accept: false, reason: 'wrong_channel', reread: false };
      return { accept: true, readBack: false };
    case 'message_status':
      return (await facts.hasMessage(event.providerMessageId))
        ? { accept: true, readBack: true }
        : { accept: false, reason: 'unknown_message', reread: true };
    case 'template_status':
      return (await facts.hasTemplate(event.providerTemplateId))
        ? { accept: true, readBack: true }
        : { accept: false, reason: 'unknown_template', reread: true };
    case 'unrecognised':
      return { accept: false, reason: event.reason, reread: false };
  }
}

/** What a parked record may hold: a reason, the kind, and keyed hashes. No text, no number, no raw id. */
export interface ParkedEvent {
  readonly reason: ParkReason;
  readonly kind: InboundEvent['kind'];
  readonly messageIdHash: string | undefined;
  readonly senderHash: string | undefined;
  readonly templateIdHash: string | undefined;
}

export function parkedEvent(event: InboundEvent, reason: ParkReason, key: string): ParkedEvent {
  const h = (v: string): string => parkedIdentifier(v, key);
  const sender = event.kind === 'message_received' ? event.from : undefined;
  return {
    reason,
    kind: event.kind,
    messageIdHash:
      event.kind === 'message_received' || event.kind === 'message_status'
        ? h(event.providerMessageId)
        : undefined,
    senderHash: sender ? h(sender.kind === 'phone' ? sender.digits : sender.id) : undefined,
    templateIdHash: event.kind === 'template_status' ? h(event.providerTemplateId) : undefined,
  };
}

// --- the per-connection path token -------------------------------------------------------------------------------

/** A new webhook token: 256 bits from the system generator, URL safe. Shown once; only its digest is kept. */
export function newWebhookToken(): string {
  return randomBytes(32).toString('base64url');
}

/** What is stored: the SHA-256 of the token (hex). The token is high-entropy, so a plain hash is enough. */
export function webhookTokenDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Whether a presented token matches a stored digest. Compared as equal-length digests in constant time, so the
 * answer does not depend on how many leading characters matched. A malformed stored digest never matches.
 */
export function webhookTokenMatches(presented: string, storedDigestHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(storedDigestHex)) return false;
  const a = Buffer.from(webhookTokenDigest(presented), 'hex');
  const b = Buffer.from(storedDigestHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

// --- silence ---------------------------------------------------------------------------------------------------

/** Default silence window. A clinic's quiet night is normal; a full day without any event is not. Per connection later. */
export const DEFAULT_SILENCE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type SilenceAction = 'raise' | 'clear' | 'none';

/**
 * Whether the absence-of-traffic alert should be raised, cleared or left alone. A connection is silent when nothing
 * has arrived for longer than the window, counted from the later of its last event and the time it was connected
 * (a new connection is not silent before its first window has passed). Time comes in as a parameter.
 */
export function silenceAction(input: {
  readonly connectedAt: Date;
  /** The time WE received the last event (never a time the provider wrote), so a wrong provider clock cannot hide silence. */
  readonly lastEventAt: Date | undefined;
  readonly now: Date;
  readonly windowMs: number;
  readonly alertOpen: boolean;
}): SilenceAction {
  const connected = input.connectedAt.getTime();
  const now = input.now.getTime();
  const last = input.lastEventAt?.getTime() ?? 0;
  // A bad input would otherwise turn the alert off for good without a sound: fail loudly instead
  if (!Number.isFinite(connected) || !Number.isFinite(now) || !Number.isFinite(last) || !(input.windowMs > 0))
    throw new Error('silence: invalid input');
  const since = Math.min(Math.max(connected, last), now); // never later than now
  const silent = now - since > input.windowMs;
  if (silent && !input.alertOpen) return 'raise';
  if (!silent && input.alertOpen) return 'clear';
  return 'none';
}
