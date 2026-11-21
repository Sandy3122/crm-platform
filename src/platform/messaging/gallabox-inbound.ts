// Gallabox webhook bodies to provider-neutral events (PADR-081 item 5; M4-02). The only place that reads Gallabox
// wire names for inbound calls.
//
// The documentation's webhook examples are bare bodies: the event name is not part of them. So the kind is told from
// the shape, and a body that fits none of the shapes is `unrecognised` (parked, never dropped, never guessed).
// Shapes, from the published examples (docs/status/GALLABOX-CONTRACT-FACTS.md sections 4, 5 and 11):
//   message received   `whatsapp` object plus `accountId` and `channelId` (`Message.Received`)
//   message status    `id`, `status`, `recipient_id`, no `whatsapp` object (`Message.WA.Status.Received` and `.Failed`)
//   template status   `new_status` plus `name` (`Template.Status`)
// Assumptions to confirm on the first real call, and the reason each parse is strict: the received message's top-level
// `id` is the id a later status event names; the text of a plain message is `whatsapp.text.body`.
//
// This function never throws and never copies a body into an error: a bad body gives `unrecognised` with a fixed code.
import type { InboundEvent } from './inbound.ts';
import type { ContactRef, MessageStatus } from './types.ts';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A non-empty string. Ids are capped at 255 characters, the length the inbox keys allow; a longer value is missing. */
const str = (v: unknown, max = 255): string | undefined =>
  typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined;
/** The text of a message may be long (the whole body is already capped at 256 KiB). */
const TEXT_MAX = 65_536;
const DIGITS = /^[1-9][0-9]{6,14}$/;

/** Gallabox status words to ours. `received`, `unknown` and `deleted` are not delivery states we act on. */
const STATUS: ReadonlyMap<string, MessageStatus> = new Map<string, MessageStatus>([
  ['sent', 'sent'],
  ['delivered', 'delivered'],
  ['read', 'read'],
  ['failed', 'failed'],
  ['error', 'failed'],
]);

/** The message types a patient can send us. Anything else is parked until it is handled on purpose (M4-05). */
const MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'text',
  'image',
  'video',
  'document',
  'audio',
  'sticker',
  'location',
  'contacts',
  'interactive',
  'button',
]);

const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A time as epoch seconds in a string (the status webhook) or ISO 8601 with a zone. Anything looser is unknown: a
 * string without a zone would read differently on a server in another time zone.
 */
export function parseGallaboxTime(v: unknown): Date | undefined {
  if (typeof v !== 'string') return undefined;
  if (/^[0-9]{9,11}$/.test(v)) return new Date(Number(v) * 1000);
  if (!ISO_WITH_ZONE.test(v)) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function sender(from: unknown): ContactRef | undefined {
  const raw = str(from)?.replace(/[+ ]/g, '');
  return raw !== undefined && DIGITS.test(raw) ? { kind: 'phone', digits: raw } : undefined;
}

export function parseGallaboxInbound(body: unknown): InboundEvent {
  if (!isObj(body)) return { kind: 'unrecognised', reason: 'not_an_object' };

  if (isObj(body.whatsapp)) {
    const wa = body.whatsapp;
    const accountId = str(body.accountId);
    const channelId = str(body.channelId);
    const providerMessageId = str(body.id);
    if (!accountId || !channelId || !providerMessageId)
      return { kind: 'unrecognised', reason: 'missing_field' };
    const messageType = str(wa.type);
    // A reaction, flow reply, cart or payment has the same outer shape; they are not messages and are not guessed at
    if (messageType === undefined || !MESSAGE_TYPES.has(messageType))
      return { kind: 'unrecognised', reason: 'unsupported_type' };
    const text = messageType === 'text' && isObj(wa.text) ? str(wa.text.body, TEXT_MAX) : undefined;
    return {
      kind: 'message_received',
      accountId,
      channelId,
      providerMessageId,
      from: sender(wa.from),
      messageType,
      text,
      at: parseGallaboxTime(wa.time),
    };
  }

  if (str(body.new_status) !== undefined && str(body.name) !== undefined) {
    const providerTemplateId = str(body.id);
    const language = str(body.language);
    if (!providerTemplateId || !language) return { kind: 'unrecognised', reason: 'missing_field' };
    return {
      kind: 'template_status',
      providerTemplateId,
      name: str(body.name) as string,
      language,
      newStatus: str(body.new_status) as string,
    };
  }

  if (str(body.status) !== undefined && str(body.recipient_id) !== undefined) {
    const providerMessageId = str(body.id);
    if (!providerMessageId) return { kind: 'unrecognised', reason: 'missing_field' };
    const status = STATUS.get((str(body.status) as string).toLowerCase());
    if (!status) return { kind: 'unrecognised', reason: 'unsupported_status' };
    const failureCodes = Array.isArray(body.errors)
      ? body.errors
          .map((e) => (isObj(e) && Number.isInteger(e.code) ? (e.code as number) : undefined))
          .filter((c): c is number => c !== undefined)
      : [];
    return {
      kind: 'message_status',
      providerMessageId,
      status,
      at: parseGallaboxTime(body.timestamp),
      failureCodes,
    };
  }

  return { kind: 'unrecognised', reason: 'unknown_shape' };
}
