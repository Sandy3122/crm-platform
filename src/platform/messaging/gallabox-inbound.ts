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
// `id` is the id a later status event names; the text of a plain message is `whatsapp.text.body`; the sender's profile
// name is the top-level `contact.name`; a click-to-WhatsApp referral is `whatsapp.referral` (Meta's field names; no
// documented Gallabox example carries one, M4-05).
//
// This function never throws and never copies a body into an error: a bad body gives `unrecognised` with a fixed code.
import type { InboundEvent, MessageContent } from './inbound.ts';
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

/**
 * The message types a customer can send us. Anything else (a reaction, an edited message or poll, which Meta sends as
 * `unsupported`, an order, a system notice, a type with no name) is parked as `unsupported_type` until it is handled on
 * purpose (M4-05; kept so by M15-WA-M).
 */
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
  // a number as people write it: plus sign, spaces, dashes, dots and brackets are formatting, not part of it
  const raw = str(from)?.replace(/[+ \-().]/g, '');
  return raw !== undefined && DIGITS.test(raw) ? { kind: 'phone', digits: raw } : undefined;
}

/**
 * A sender with no phone number carries the provider's business-scoped user id instead (facts file section 11). It is
 * kept exactly as sent when it looks like an id: letters, digits and `._:-`, at most 50 characters (the length the
 * conversation key allows), with at least one character that is not a digit. A bare string of digits that is not a
 * valid number is neither: it is not guessed at.
 */
const PROVIDER_USER = /^[A-Za-z0-9._:-]{1,50}$/;
function providerUser(from: unknown, phone: ContactRef | undefined): string | undefined {
  if (phone !== undefined) return undefined;
  const raw = str(from);
  return raw !== undefined && PROVIDER_USER.test(raw) && /[^0-9]/.test(raw) ? raw : undefined;
}

/** The profile name from the top-level `contact.name`: trimmed, control characters removed, at most 200 characters. */
const NAME_MAX = 200;
/**
 * The words the patient sent, for the keyword check and nothing else: the body of a text, the label of a quick-reply
 * button or of an interactive reply (Meta's shapes: `button.text`, `interactive.button_reply.title`,
 * `interactive.list_reply.title`). A person who taps "Stop promotions" has said it as plainly as one who types it.
 */
function textOf(messageType: string, wa: Obj): string | undefined {
  if (messageType === 'text') return isObj(wa.text) ? str(wa.text.body, TEXT_MAX) : undefined;
  if (messageType === 'button')
    return isObj(wa.button) ? (str(wa.button.text, 255) ?? str(wa.button.payload, 255)) : undefined;
  if (messageType === 'interactive' && isObj(wa.interactive)) {
    const i = wa.interactive;
    const reply = isObj(i.button_reply) ? i.button_reply : isObj(i.list_reply) ? i.list_reply : undefined;
    return reply ? str(reply.title, 255) : undefined;
  }
  return undefined;
}

/**
 * A short line of text from a person (a profile name, a file name): control characters and the invisible characters that
 * reorder or hide text (bidi marks and overrides, zero-width, line and paragraph separators, byte order mark) become
 * spaces, and a leading =, +, - or @ is dropped so it can never be read as a formula when it is exported to a
 * spreadsheet. Undefined when nothing is left or it is longer than `max` (nothing is cut and guessed).
 */
function cleanLine(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const spaced = v.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
    /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    ' ',
  );
  const clean = spaced
    .replace(/^[\s=+\-@]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > 0 && clean.length <= max ? clean : undefined;
}

function profileName(contact: unknown): string | undefined {
  return isObj(contact) ? cleanLine(contact.name, NAME_MAX) : undefined;
}

const CAPTION_MAX = 4096;
const FILE_NAME_MAX = 255;

/**
 * M15-WA-M (owner, 2027-01-01): what a message that is not plain text carries, in the words a chat line needs ("Photo",
 * "Voice note", "File: <name>", with the caption). Read from Meta's message object, which Gallabox's `whatsapp` object
 * follows (its only documented inbound example, and its send bodies, use Meta's type names): `image`, `video` and
 * `document` have `caption`; `document` has `filename` (Meta) and we also accept `fileName` (Gallabox's own camelCase
 * style, NOT documented for inbound); `audio.voice` is true for a voice note (Meta; a body without it reads as audio).
 * Nothing else is read: no media id, link, hash or size (a media link is signed and short-lived; downloading media is a
 * follow-up). The caption and the file name are the person's own words: personal data, never logged.
 */
function contentOf(messageType: string, wa: Obj): MessageContent | undefined {
  const media = isObj(wa[messageType]) ? (wa[messageType] as Obj) : {};
  const caption =
    typeof media.caption === 'string' && media.caption.trim() !== ''
      ? str(media.caption, CAPTION_MAX)
      : undefined;
  const withCaption = caption !== undefined ? { caption } : {};
  switch (messageType) {
    case 'image':
    case 'video':
      return { kind: messageType, ...withCaption };
    case 'document': {
      const fileName = cleanLine(media.filename, FILE_NAME_MAX) ?? cleanLine(media.fileName, FILE_NAME_MAX);
      return { kind: 'document', ...withCaption, ...(fileName !== undefined ? { fileName } : {}) };
    }
    case 'audio':
      return { kind: media.voice === true ? 'voice' : 'audio' };
    case 'sticker':
    case 'location':
    case 'contacts':
      return { kind: messageType };
    case 'button':
    case 'interactive':
      return { kind: 'reply' };
    default:
      return undefined; // a text message: its words are `text`
  }
}

/**
 * The click-to-WhatsApp referral (`whatsapp.referral`), whitelisted: only these string fields, each capped. Media
 * links and anything else are dropped. None of the kept fields names the person; they describe the ad.
 */
const REFERRAL_FIELDS: ReadonlyMap<string, number> = new Map([
  ['source_id', 255],
  ['source_type', 64],
  ['source_url', 2048],
  ['headline', 1024],
  ['body', 2048],
  ['media_type', 64],
  ['ctwa_clid', 1024],
]);
function referral(v: unknown): Readonly<Record<string, string>> | undefined {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [field, max] of REFERRAL_FIELDS) {
    const value = str(v[field], max);
    if (value === undefined) continue;
    if (field === 'source_url' && !/^https?:\/\//i.test(value)) continue; // no javascript: or data: address
    out[field] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The payload a tap returns, read as a code and nothing else (M6-13): at most 128 characters (WhatsApp's own limit)
 * of letters, digits and `.:_-`. A payload with a space, an accent or anything else is not one of ours, so it is
 * dropped here rather than carried further: nothing downstream has to decide whether a value is text or a code.
 */
const REPLY_PAYLOAD = /^[A-Za-z0-9._:-]{1,128}$/;
function replyPayloadOf(messageType: string, wa: Obj): string | undefined {
  const raw =
    messageType === 'button'
      ? isObj(wa.button)
        ? str(wa.button.payload, 128)
        : undefined
      : messageType === 'interactive' && isObj(wa.interactive)
        ? (() => {
            const i = wa.interactive;
            const reply = isObj(i.button_reply)
              ? i.button_reply
              : isObj(i.list_reply)
                ? i.list_reply
                : undefined;
            return reply ? str(reply.id, 128) : undefined;
          })()
        : undefined;
  return raw !== undefined && REPLY_PAYLOAD.test(raw) ? raw : undefined;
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
    const text = textOf(messageType, wa);
    const from = sender(wa.from);
    return {
      kind: 'message_received',
      accountId,
      channelId,
      providerMessageId,
      from,
      providerUserId: providerUser(wa.from, from),
      profileName: profileName(body.contact),
      referral: referral(wa.referral),
      messageType,
      text,
      replyPayload: replyPayloadOf(messageType, wa),
      content: contentOf(messageType, wa),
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
    const recipient = (str(body.recipient_id) as string).replace(/^\+/, '');
    return {
      kind: 'message_status',
      providerMessageId,
      status,
      at: parseGallaboxTime(body.timestamp),
      failureCodes,
      ...(/^[1-9]\d{5,14}$/.test(recipient) ? { recipientDigits: recipient } : {}),
    };
  }

  return { kind: 'unrecognised', reason: 'unknown_shape' };
}

/** M15-S111: the message types whose media we save (a location, a contact card and a reply carry no file). */
const MEDIA_TYPES: ReadonlySet<string> = new Set(['image', 'sticker', 'audio', 'video', 'document']);
const MEDIA_LINK_MAX = 2048;

/** Where a received photo, voice note, video, sticker or file can be fetched from, read only by the media work. */
export interface GallaboxMediaRef {
  readonly providerMessageId: string;
  /** an absolute https address, or undefined when the body carries none we can use */
  readonly url: string | undefined;
  /** the type the sender's side declared (`mime_type`, or Gallabox's `mimeType`); checked again against the file */
  readonly declaredMime: string | undefined;
}

const httpsLink = (v: unknown): string | undefined => {
  const s = str(v, MEDIA_LINK_MAX);
  return s !== undefined && /^https:\/\/[^\s]+$/i.test(s) ? s : undefined;
};

/**
 * M15-S111: the media link of a stored `Message.Received` body. Read from the raw inbox entry by the media work ONLY, at the
 * moment it fetches the file; never copied into an event, a row, a work item or a log. Meta's message object has `url` (a
 * signed link that needs Meta's access token, which Gallabox holds, not us) and `id`; Gallabox's own media objects use `path`
 * (its send bodies) and may use `link`. NOT verified for an inbound message (docs/build/TASKS-M15.md M15-S111): the first
 * absolute https address among `url`, `link` and `path` is used, with no credentials; a relative `path` or none gives
 * `url: undefined` and the message is marked "could not be loaded".
 */
export function gallaboxMediaOf(body: unknown): GallaboxMediaRef | undefined {
  if (!isObj(body) || !isObj(body.whatsapp)) return undefined;
  const providerMessageId = str(body.id);
  const type = str(body.whatsapp.type);
  if (!providerMessageId || type === undefined || !MEDIA_TYPES.has(type)) return undefined;
  const media = isObj(body.whatsapp[type]) ? (body.whatsapp[type] as Obj) : {};
  const mime = str(media.mime_type, 200) ?? str(media.mimeType, 200);
  return {
    providerMessageId,
    url: httpsLink(media.url) ?? httpsLink(media.link) ?? httpsLink(media.path),
    declaredMime: mime,
  };
}
