// Conversation API (M1-13; PADR-013, 014, 040; 09:309, 310): threads, their logged messages and the threads of a
// Contact. snake_case names, problem+json errors, Idempotency-Key on every create, If-Match on PATCH. Writes answer
// {id, version} only, so the idempotency store never holds a message body.
//
// Visibility: a thread is seen with `conversations.view` in its Location AND, when it names a Contact, that Contact
// visible as far as holds go (a held Contact's thread is unknown without `retention_hold.view`; a holder's read is
// audited `conversation.held_read`). Threads held for staff and detached ones (an erased person's) are seen with
// `conversations.view` in their Location. Another tenant's id, an unknown id, a malformed id and a thread outside the
// caller's scope answer the same 404.
//
// Message bodies are health data (a real column, not a custom field): the ONE check is `bodiesVisibleTo`, using the
// same tier permissions the field registry maps health to. Without them the `body` key is omitted (not null); every
// read that includes bodies writes one audit row `conversation.messages_read` (ids and a count). Bodies are never a
// filter, never in a URL, a log, an error or the idempotency store. The one exception is a list row's preview (below).
//
// M15-IX group A (owner 2027-01-01, PADR-109): folders (unassigned, mine, mentions, pinned, open, resolved), a filter by team
// and by chat tag, and on every row of a list the team, the caller's pin, the chat's tags and the last message's preview.
// PADR-109 reverses M4-08's "a row never carries message text": the preview is read live from the newest message and never
// stored, on by default; the business's switch (inbox.message_preview) turns it off, and then no preview is sent at all. The
// owner decided (2027-01-01) that its text is shown to EVERYONE who may see the chat in the list (`conversations.view` in its
// Location, holds as for the row), not only to a reader of bodies. A list page that carries preview text writes one audit row
// `conversation.previews_read` (the chats' ids and a count, never the text). Lists only: the read of one thread carries no
// preview, and its full messages keep the body rule above. The text is never in a URL, a log, a page title or an error.
// Shared inbox (M4-08; PADR-014, 028, 035, 048): list filters (mine, unassigned, held, needs reply) and inbox fields on
// every thread (assignee, last message time and direction, the 24-hour window, opt-out, needs reply, the Contact's
// name with `contacts.view` only), messages newest first on request, assign and unassign, resolve and reopen (If-Match),
// reply through the ONE send path inside the request's transaction (`reply` for text, `transactional` for a template;
// a refusal is 400 `bad_request` with the refusal code in errors[] and nothing is recorded), the sendable templates of
// the thread's connection, and resolving a hold by picking the Contact that uses the number (the API never lists
// candidates). Every write answers ids only; no text or number in a URL, an error, a log or the idempotency store.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AiService } from '../../platform/ai/index.ts';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { ConversationChannel, ConversationIdentityState } from '../../platform/db/schema.ts';
import type { EventBus } from '../../platform/events/index.ts';
import { type Files, FilesError } from '../../platform/files/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../../platform/http/problems.ts';
import type { RateLimiter } from '../../platform/http/rate-limit.ts';
import { isUuid } from '../../platform/ids.ts';
import {
  isWindowOpen,
  sendableTemplateShape,
  sendableTemplates,
  type ThreadChannel,
  threadChannelsOf,
} from '../../platform/inbound/index.ts';
import { lockSender } from '../../platform/inbound/raw-messages.ts';
import { normalizePhone } from '../../platform/locale/index.ts';
import { type Delivery, deliveryOf, deliveryStatusesOf } from '../../platform/messaging/delivery.ts';
import type { SendPath } from '../../platform/messaging/send.ts';
import { fillTemplate, missingVariables } from '../../platform/messaging/template-shape.ts';
import type { OutboundContent } from '../../platform/messaging/types.ts';
import {
  type Grants,
  loadGrants,
  MESSAGE_BODY_PERMISSIONS,
  type PermissionCatalogue,
} from '../../platform/policy/index.ts';
import type { Reporting } from '../../platform/reporting/index.ts';
import { activeHold } from '../../platform/retention/index.ts';
import type { SearchTelemetry } from '../../platform/search/telemetry.ts';
import { inboxSearchLimits } from '../../platform/settings/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import {
  assertHeldVisible,
  type ContactRecord,
  erasedProblem,
  getContact,
  heldVisibleTo,
  listContactPoints,
  runSearch,
} from '../contact/index.ts';
import { leadLabelsForViewer } from '../inquiry/index.ts';
import { registerConversationAiRoutes } from './ai-routes.ts';
import { type AttachmentRecord, takeAttachment } from './attachments.ts';
import {
  type AssigneeCheck,
  assignConversation,
  BODY_MAX,
  CHANNELS,
  type ConversationCtx,
  type ConversationFirstTouch,
  type ConversationRecord,
  createConversation,
  getConversation,
  getConversations,
  type LastMessage,
  lastMessagesOf,
  listConversations,
  listMessages,
  type MessageStubRecord,
  recordMessageStub,
  recordReply,
  referralHeadlineOf,
  StaleConversationVersion,
  updateConversation,
} from './commands.ts';
import {
  assignConversationTeam,
  FOLDERS,
  type Folder,
  type Preview,
  pinnedOf,
  previewOn,
  previewsOf,
  tagsOf,
} from './inbox.ts';
import { registerInboxRoutes } from './inbox-routes.ts';
import { mediaKeyOf, storedMediaOf } from './media.ts';
import { registerNotesRoutes } from './notes-routes.ts';
import { inboxReady, notesReady, requireNotes } from './ready.ts';
import {
  SEARCH_PAGE_MAX,
  SEARCH_TEXT_MAX,
  type SearchMatch,
  searchConversations,
  snippetsOf,
} from './search.ts';
import { chatMarksOf } from './visit.ts';

const DEFAULT_LIMIT = 50;
const ID = { type: 'string', maxLength: 200 } as const;
/** a body id: never empty (a JSON null coerced to '' is refused with 400, not looked up) */
const BODY_ID = { type: 'string', minLength: 1, maxLength: 200 } as const;
const CODE = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,100}$' } as const;
const PAGING = {
  limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
  cursor: { type: 'string', minLength: 1, maxLength: 200 },
} as const;
const STATUSES = ['open', 'closed'] as const;
const IDENTITY_STATES = ['resolved', 'held_for_staff', 'detached'] as const;
type Status = (typeof STATUSES)[number];

/** The one check for message bodies: the health tier permission in the thread's Location (M4 reuses it). */
export function bodiesVisibleTo(grants: Grants, locationId: string): boolean {
  return MESSAGE_BODY_PERMISSIONS.some((p) => grants.has(p, locationId));
}

/**
 * M15-IX-5: where a staff member's search reads message text. The preview on (the default), every chat they see in the list
 * (PADR-109, owner 2027-01-01); the business turned it off, only the Locations where they may read message bodies.
 */
async function textReach(p: PipelineContext, grants: Grants): Promise<'all' | string[]> {
  if (await previewOn(p.tx)) return 'all';
  const ids = new Set<string>();
  for (const perm of MESSAGE_BODY_PERMISSIONS) {
    const r = grants.locations(perm);
    if (r === 'all') return 'all';
    if (r !== 'none') for (const id of r.locationIds) ids.add(id);
  }
  return [...ids];
}

const firstTouchSchema = {
  type: 'object',
  properties: {
    source_category: { type: 'string' },
    source_id: { type: 'string' },
    campaign_id: { type: 'string' },
    adset_id: { type: 'string' },
    ad_id: { type: 'string' },
    form_id: { type: 'string' },
    organic: { type: 'boolean' },
    wa_source_type: { type: 'string' },
    first_touch_at: { type: 'string' },
  },
} as const;

const conversationSchema = {
  type: 'object',
  required: [
    'id',
    'channel',
    'identity_state',
    'location_id',
    'status',
    'version',
    'created_at',
    'updated_at',
  ],
  properties: {
    id: { type: 'string' },
    channel: { type: 'string' },
    contact_id: { type: ['string', 'null'] },
    identity_state: { type: 'string' },
    location_id: { type: 'string' },
    inquiry_id: { type: ['string', 'null'] },
    first_touch: firstTouchSchema,
    flagged_for_staff: { type: 'boolean' },
    status: { type: 'string' },
    version: { type: 'integer' },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
    // M4-08 inbox fields (optional: an omitted key is not readable for the caller)
    assignee_membership_id: { type: ['string', 'null'] },
    // M15-IX (schema 114; left out below it): the team, the caller's pin, the chat's tags and the last message's preview
    assignee_team_id: { type: ['string', 'null'] },
    pinned: { type: 'boolean' },
    tag_ids: { type: 'array', items: { type: 'string' } },
    last_message_preview: {
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string' }, text: { type: 'string' } },
    },
    last_message_at: { type: ['string', 'null'] },
    last_message_direction: { type: ['string', 'null'] },
    window_open: { type: 'boolean' },
    window_expires_at: { type: ['string', 'null'] },
    opted_out: { type: 'boolean' },
    needs_reply: { type: 'boolean' },
    contact_display_name: { type: 'string' },
    referral_headline: { type: 'string' },
    // M15-S7 (PADR-105): left out on schema 107; `returning` is the label of the thread's lead, when the caller may see that lead
    website_match: {
      type: ['object', 'null'],
      properties: {
        site_visitor_id: { type: ['string', 'null'] },
        whatsapp_ref: { type: ['string', 'null'] },
      },
    },
    returning: {
      type: ['object', 'null'],
      properties: {
        kind: { type: 'string' },
        same_visitor_lead_id: { type: ['string', 'null'] },
      },
    },
  },
} as const;

/** M15-IX-5: a search hit is a list row, with what it matched and, for a staff member's text match, a short snippet. */
const searchHitSchema = {
  type: 'object',
  required: ['conversation', 'matched_on'],
  properties: {
    conversation: conversationSchema,
    matched_on: { type: 'array', items: { type: 'string' } },
    snippet: { type: 'string' },
  },
} as const;

const messageSchema = {
  type: 'object',
  required: ['id', 'conversation_id', 'direction', 'has_body', 'sent_at', 'created_at'],
  properties: {
    id: { type: 'string' },
    conversation_id: { type: 'string' },
    direction: { type: 'string' },
    has_body: { type: 'boolean' },
    body: { type: ['string', 'null'] },
    provider_message_id: { type: ['string', 'null'] },
    sent_at: { type: 'string' },
    created_at: { type: 'string' },
    // M4-08 fix pass: a staff reply's delivery state (omitted for inbound messages and without a linked attempt)
    delivery_status: { type: 'string' },
    // M15-TPL-SEND: why a staff send failed: our code and WhatsApp's error code (codes only, never the provider's text)
    delivery_error: { type: 'string' },
    delivery_failure_code: { type: 'integer' },
    // M15-S111 (schema 111): the kind of a message that is not text; its file's name and saved media with the body rule
    content_kind: { type: 'string' },
    attachment_name: { type: ['string', 'null'] },
    media_status: { type: ['string', 'null'] },
    media_mime: { type: ['string', 'null'] },
    // M15-IX group C: the assistant sent it (only ever true; left out otherwise)
    sent_by_ai: { type: 'boolean' },
  },
} as const;

const pageOf = (items: object) =>
  ({
    type: 'object',
    required: ['data', 'next_cursor'],
    properties: { data: { type: 'array', items }, next_cursor: { type: ['string', 'null'] } },
  }) as const;

const writtenSchema = {
  type: 'object',
  required: ['id', 'version'],
  properties: { id: { type: 'string' }, version: { type: 'integer' } },
} as const;

const replySchema = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string' } },
} as const;

/**
 * `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema nothing
 * matches refuses an unknown field (a `category` on a reply, for one) with 400 instead.
 */
const NOTHING = { not: {} } as const;

/** A JSON object body with only these keys (an absent body is an empty one); anything else is 400. */
function objectBody(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) return bad('body', 'invalid');
  for (const k of Object.keys(body)) if (!allowed.includes(k)) bad(k, 'not_allowed');
  return body as Record<string, unknown>;
}
const emptyBody = (body: unknown): null => {
  objectBody(body, []);
  return null;
};
/** WhatsApp's own limit for a text message */
const REPLY_TEXT_MAX = 4096;
/** WhatsApp's limit for the words under a photo, video or file */
const CAPTION_MAX = 1024;
const LINK_VARIABLE = /\{\{\s*[^{}]+?\s*\}\}/;

/**
 * Whether a link button's ending is safe: no whitespace, control character or backslash, and the whole address (the template's
 * own address with `{{1}}` replaced) has the same origin as the part of the address before `{{1}}`, so an ending can never turn
 * the link to another site (`@host`, `.other.example`, `//host`).
 */
export function linkEndingOk(address: string, text: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
  if (/[\s\u0000-\u001f\u007f\\]/.test(text)) return false;
  try {
    // the origin the template itself fixes: the part of the address before the variable (a variable that is part of the host
    // or before it leaves no origin, and every ending is then refused)
    const at = LINK_VARIABLE.exec(address)?.index;
    if (at === undefined) return false;
    const known = new URL(address.slice(0, at)).origin;
    return known !== 'null' && new URL(address.replace(LINK_VARIABLE, () => text)).origin === known;
  } catch {
    return false;
  }
}

/** The name a template's header file goes by (the staff member's own file name is never read by the API) */
const HEADER_FILE_NAME: Readonly<Record<string, string>> = {
  'image/jpeg': 'image.jpg',
  'image/png': 'image.png',
  'video/mp4': 'video.mp4',
  'video/3gpp': 'video.3gp',
  'application/pdf': 'document.pdf',
};

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** Cursors are hex (M4-08): only digits and a-f in a URL, never a word. A base64url cursor from before still reads. */
const HEX_CURSOR = /^(?:[0-9a-f]{2})+$/;

function decodeCursor(cursor: string): string {
  const hex = HEX_CURSOR.test(cursor) ? Buffer.from(cursor, 'hex').toString('utf8') : undefined;
  const id = hex !== undefined && isUuid(hex) ? hex : Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) return bad('cursor', 'invalid');
  return id;
}
const encodeCursor = (id: string) => Buffer.from(id).toString('hex');

/** ISO 8601 in UTC, up to microseconds: the only cursor time the database is ever asked to read. */
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

/**
 * A message cursor: the last message's time and id (no text in it), hex like the thread cursor. The time is the
 * patient's (`sent_at`) for `order=oldest` and the arrival time (microseconds kept) for `order=newest`.
 */
function decodeMessageCursor(cursor: string): { at: string; id: string } {
  const parse = (raw: string) => {
    const [at, id] = raw.split('|');
    return at !== undefined && id !== undefined && isUuid(id) && CURSOR_TIME.test(at)
      ? { at, id }
      : undefined;
  };
  const hex = HEX_CURSOR.test(cursor) ? parse(Buffer.from(cursor, 'hex').toString('utf8')) : undefined;
  const found = hex ?? parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!found) return bad('cursor', 'invalid');
  return found;
}
const encodeMessageCursor = (m: MessageStubRecord, order: 'oldest' | 'newest') =>
  Buffer.from(`${order === 'newest' ? m.arrivalKey : m.sentAt.toISOString()}|${m.id}`).toString('hex');

/** PADR-013: the version is a strong ETag and If-Match is required (428 when missing). */
function ifMatch(req: FastifyRequest): number {
  if (!req.headers['if-match']) throw new ProblemError('precondition_required');
  const m = /^"(\d{1,9})"$/.exec(String(req.headers['if-match']));
  if (!m) return bad('if-match', 'invalid');
  return Number(m[1]);
}

/** A stale write: 412 with the current version as the ETag. */
async function staleAs412<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StaleConversationVersion)
      return reply
        .code(412)
        .header('etag', `"${e.current}"`)
        .header('cache-control', 'no-store')
        .type(PROBLEM_CONTENT_TYPE)
        .send(problemBody('precondition_failed'));
    throw e;
  }
}

const iso = (d: Date) => new Date(d).toISOString();

function firstTouchOut(ft: ConversationFirstTouch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (ft.sourceCategory !== undefined) out.source_category = ft.sourceCategory;
  if (ft.sourceId !== undefined) out.source_id = ft.sourceId;
  if (ft.campaignId !== undefined) out.campaign_id = ft.campaignId;
  if (ft.adsetId !== undefined) out.adset_id = ft.adsetId;
  if (ft.adId !== undefined) out.ad_id = ft.adId;
  if (ft.formId !== undefined) out.form_id = ft.formId;
  if (ft.organic !== undefined) out.organic = ft.organic;
  if (ft.waSourceType !== undefined) out.wa_source_type = ft.waSourceType;
  if (ft.firstTouchAt !== undefined) out.first_touch_at = iso(ft.firstTouchAt);
  return out;
}

/** The inbox facts of a thread (M4-08), looked up once per page. */
interface InboxFacts {
  /** the latest message by arrival */
  last: LastMessage | undefined;
  /** the latest message is a staff reply whose send failed (refused, failed on delivery or expired) */
  lastReplyFailed: boolean;
  channel: ThreadChannel | undefined;
  /** by the injected clock, never the database's */
  windowOpen: boolean;
  /** present only when the caller may read the Contact's name */
  contactName: string | undefined;
  /** M15-IX (schema 114 only): the caller's pin, the chat's tags, and the preview when the business shows it */
  inbox?: {
    pinned: boolean | undefined;
    tagIds: string[];
    preview: Preview | undefined;
  };
}

const present = (r: ConversationRecord, f?: InboxFacts) => ({
  id: r.id,
  channel: r.channel,
  contact_id: r.contactId,
  identity_state: r.identityState,
  location_id: r.locationId,
  inquiry_id: r.inquiryId,
  first_touch: firstTouchOut(r.firstTouch),
  flagged_for_staff: r.flaggedForStaff,
  status: r.status,
  version: r.version,
  created_at: iso(r.createdAt),
  updated_at: iso(r.updatedAt),
  assignee_membership_id: r.assigneeMembershipId,
  ...(f
    ? {
        last_message_at: f.last ? iso(f.last.sentAt) : null,
        last_message_direction: f.last ? f.last.direction : null,
        window_open: f.windowOpen,
        window_expires_at: f.channel ? iso(f.channel.windowExpiresAt) : null,
        opted_out: f.channel?.optedOut ?? false,
        needs_reply: r.status === 'open' && (f.last?.direction === 'inbound' || f.lastReplyFailed),
        ...(f.contactName !== undefined ? { contact_display_name: f.contactName } : {}),
        ...(f.inbox
          ? {
              assignee_team_id: r.assigneeTeamId,
              ...(f.inbox.pinned !== undefined ? { pinned: f.inbox.pinned } : {}),
              tag_ids: f.inbox.tagIds,
              ...(f.inbox.preview !== undefined ? { last_message_preview: f.inbox.preview } : {}),
            }
          : {}),
      }
    : {}),
});

/**
 * A message for a viewer: `body` only when bodies are visible to them, else the key is left out. `provider_message_id`
 * gets the same treatment, not just `body`: a WhatsApp wamid is an identifier that can embed the recipient's number,
 * and erasure treats it as personal data (the hook nulls it), so it is never shown to a caller without that permission.
 */
const presentMessage = (m: MessageStubRecord, withBody: boolean, delivery: Delivery | undefined) => ({
  id: m.id,
  conversation_id: m.conversationId,
  direction: m.direction,
  has_body: m.body !== null,
  ...(withBody ? { body: m.body, provider_message_id: m.providerMessageId } : {}),
  sent_at: iso(m.sentAt),
  created_at: iso(m.createdAt),
  ...(m.direction === 'outbound' && delivery !== undefined ? { delivery_status: delivery.status } : {}),
  ...(m.direction === 'outbound' && delivery?.errorCode !== undefined
    ? { delivery_error: delivery.errorCode }
    : {}),
  ...(m.direction === 'outbound' && delivery?.failureCode !== undefined
    ? { delivery_failure_code: delivery.failureCode }
    : {}),
  // M15-S111: the kind is not personal; a file's name is the customer's words and the media is their content (the body rule)
  ...(m.contentKind !== null ? { content_kind: m.contentKind } : {}),
  ...(m.contentKind !== null && withBody
    ? {
        attachment_name: m.attachmentName,
        media_status: m.mediaStatus,
        media_mime: m.mediaStatus === 'stored' ? m.mediaMime : null,
      }
    : {}),
  // M15-IX group C (PADR-110 point 8): the "Sent by AI" marker for staff; only on a message the assistant sent
  ...(m.sentByAi ? { sent_by_ai: true } : {}),
});

interface FirstTouchBody {
  source_category?: string;
  source_id?: string;
  campaign_id?: string;
  adset_id?: string;
  ad_id?: string;
  form_id?: string;
  organic?: boolean;
  wa_source_type?: string;
  first_touch_at?: string;
}

function firstTouchIn(b: FirstTouchBody | undefined): ConversationFirstTouch | undefined {
  if (b === undefined) return undefined;
  const ft: ConversationFirstTouch = {};
  if (b.source_category !== undefined) ft.sourceCategory = b.source_category as never;
  if (b.source_id !== undefined) ft.sourceId = b.source_id;
  if (b.campaign_id !== undefined) ft.campaignId = b.campaign_id;
  if (b.adset_id !== undefined) ft.adsetId = b.adset_id;
  if (b.ad_id !== undefined) ft.adId = b.ad_id;
  if (b.form_id !== undefined) ft.formId = b.form_id;
  if (b.organic !== undefined) ft.organic = b.organic;
  if (b.wa_source_type !== undefined) ft.waSourceType = b.wa_source_type;
  if (b.first_touch_at !== undefined) {
    const d = new Date(b.first_touch_at);
    if (Number.isNaN(d.getTime())) bad('first_touch_at', 'invalid');
    ft.firstTouchAt = d;
  }
  return ft;
}

export interface ConversationRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  permissions: PermissionCatalogue;
  /**
   * The ONE outbound send path (src/platform/messaging/send.ts), the same instance the runtime uses. Without it a reply
   * fails loudly (500): it is never sent another way.
   */
  sendPath?: SendPath;
  /** M16-06: a Lead filled from a thread it is linked to sends `inquiry.click_ids_filled` and marks its reports */
  bus?: EventBus;
  reporting?: Reporting;
  /** M15-S111: the one files helper, for a message's saved media; absent, that route answers 503 */
  files?: Files | undefined;
  /**
   * M15-IX: the sign-in address of staff Memberships (the identity helper's `signInEmails`, read after the tenant transaction),
   * the name the "Assign to…" picker shows. Absent, the picker's people carry `display_name: null`.
   */
  staffEmails?: (tenantId: string, membershipIds: readonly string[]) => Promise<Map<string, string | null>>;
  /** M15-IX-5 and group C: the server's one rate limiter (the search bucket and slots every search route spends from; the AI actions cost the business money at its vendor) */
  limiter?: RateLimiter | undefined;
  /** M15-IX-5: the search telemetry every search route shares (latency, timeouts, result ranges; never the words) */
  searchTelemetry?: SearchTelemetry;
  /** M15-IX group C: the process's AI (the one gateway) for the inbox's AI actions; absent, they answer 503 */
  ai?: AiService | undefined;
}

/** Shown in the page (a photo, a voice note, a video); every other stored type is a download. */
const INLINE_TYPE = /^(image|audio|video)\//;

export function registerConversationRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: ConversationRouteDeps,
): void {
  const { clock, registry } = deps;

  const actorOf = (req: FastifyRequest, p: PipelineContext) => ({
    actorType: p.principal.kind === 'membership' ? ('membership' as const) : ('service_client' as const),
    actorId: p.principal.id,
    correlationId: req.id,
  });

  const ctxOf = (req: FastifyRequest, p: PipelineContext): ConversationCtx => ({
    tx: p.tx,
    clock,
    registry,
    actor: actorOf(req, p),
    origin: p.principal.kind === 'membership' ? 'user' : 'integration',
    ...(deps.bus ? { bus: deps.bus } : {}),
    ...(deps.reporting ? { reporting: deps.reporting } : {}),
  });

  /** A thread the caller may see; anything else answers like an unknown one. A holder's read is audited. */
  async function visible(p: PipelineContext, req: FastifyRequest, id: string): Promise<ConversationRecord> {
    const grants = await p.access.grants();
    if (!grants.hasAny('conversations.view')) throw new ProblemError('forbidden');
    const rec = await getConversation(p.tx, id);
    if (!rec || !grants.has('conversations.view', rec.locationId)) throw new ProblemError('not_found');
    if (rec.contactId !== null && (await activeHold(p.tx, 'contact', rec.contactId))) {
      const contact = await getContact(p.tx, rec.contactId);
      if (!grants.has('retention_hold.view', contact?.locationId ?? undefined))
        throw new ProblemError('not_found');
      await audit(p.tx, {
        ...actorOf(req, p),
        action: 'conversation.held_read',
        entityType: 'conversation',
        entityId: rec.id,
      });
    }
    return rec;
  }

  async function auditHeldList(p: PipelineContext, req: FastifyRequest, n: number, contactId: string) {
    if (n === 0) return;
    await audit(p.tx, {
      ...actorOf(req, p),
      action: 'conversation.held_read',
      entityType: 'contact',
      entityId: contactId,
      data: { count: n },
    });
  }

  /** For a list: the threads whose Contact the caller may see (held ones left out without retention_hold.view). */
  async function seeable(
    p: PipelineContext,
    req: FastifyRequest,
    rows: ConversationRecord[],
    contacts = new Map<string, ContactRecord | undefined>(),
  ): Promise<ConversationRecord[]> {
    const grants = await p.access.grants();
    const out: ConversationRecord[] = [];
    const held = new Map<string, number>();
    for (const r of rows) {
      if (r.contactId === null) {
        out.push(r);
        continue;
      }
      if (!contacts.has(r.contactId)) contacts.set(r.contactId, await getContact(p.tx, r.contactId));
      const c = contacts.get(r.contactId);
      if (!c || !(await heldVisibleTo(p.tx, grants, c))) continue;
      if (await activeHold(p.tx, 'contact', c.id)) held.set(c.id, (held.get(c.id) ?? 0) + 1);
      out.push(r);
    }
    for (const [contactId, n] of held) await auditHeldList(p, req, n, contactId);
    return out;
  }

  /**
   * The inbox facts of a page of threads: the latest message, the WhatsApp window and opt-out, and, for a list, the
   * Contact's name (only with `contacts.view` in the Contact's Location; an erased or merged Contact has none). The
   * read of one thread leaves the name out (the Contact is one read away by `contact_id`; M1-13's rule that a thread
   * read names nobody stays). Batched per page.
   */
  async function factsOf(
    p: PipelineContext,
    rows: ConversationRecord[],
    contacts: Map<string, ContactRecord | undefined> | undefined,
    withNames: boolean,
  ): Promise<Map<string, InboxFacts>> {
    const grants = await p.access.grants();
    const ids = rows.map((r) => r.id);
    // one statement at a time on the request's transaction
    const last = await lastMessagesOf(p.tx, ids);
    const channels = await threadChannelsOf(p.tx, ids);
    const delivery = await deliveryStatusesOf(
      p.tx,
      [...last.values()].flatMap((m) => (m.direction === 'outbound' && m.attemptId ? [m.attemptId] : [])),
    );
    // M15-IX: the pins of a person (a service client has none), the tags, and the preview when the business shows it
    const inbox = await inboxReady(p.tx);
    const me = p.principal.kind === 'membership' ? p.principal.id : null;
    const pins = inbox && me !== null ? await pinnedOf(p.tx, me, ids) : undefined;
    const tags = inbox ? await tagsOf(p.tx, ids) : undefined;
    // PADR-109 (owner 2027-01-01): a list row's preview text for every STAFF member who sees the row; lists only (withNames).
    // A service client (an API integration) never read message text before and does not now: it gets the kind only. So does
    // an operator's hand-off session (a support view or a founder look, `principal.view`): its templates hold no message
    // body permission, so the preview's text is message text it may not read, and its transaction is read only, so the
    // `conversation.previews_read` row could not be written (as `conversation.messages_read`: no text, no audit row).
    const textAllowed = p.principal.kind === 'membership' && p.principal.view === undefined;
    const found = inbox && withNames && (await previewOn(p.tx)) ? await previewsOf(p.tx, ids) : undefined;
    const previews =
      found && !textAllowed ? new Map([...found].map(([id, v]) => [id, { kind: v.kind }])) : found;
    const out = new Map<string, InboxFacts>();
    for (const r of rows) {
      let contactName: string | undefined;
      if (withNames && contacts && r.contactId !== null) {
        if (!contacts.has(r.contactId)) contacts.set(r.contactId, await getContact(p.tx, r.contactId));
        const c = contacts.get(r.contactId);
        if (c && c.status === 'active' && grants.has('contacts.view', c.locationId ?? undefined))
          contactName = c.name;
      }
      const channel = channels.get(r.id);
      const l = last.get(r.id);
      out.set(r.id, {
        last: l,
        lastReplyFailed:
          l?.direction === 'outbound' && l.attemptId !== null && delivery.get(l.attemptId) === 'failed',
        channel,
        windowOpen: channel ? isWindowOpen(channel.windowExpiresAt, clock) : false,
        contactName,
        ...(inbox
          ? {
              inbox: {
                pinned: pins ? pins.has(r.id) : undefined,
                tagIds: tags?.get(r.id) ?? [],
                preview: previews?.get(r.id),
              },
            }
          : {}),
      });
    }
    return out;
  }

  /**
   * M15-S7 (PADR-105, review M5): the chat's website marks and its lead's New / Returning label, for the read of ONE thread by a
   * person (never a list, a stored answer or an API client) who may read the thread's message bodies at its Location (the id
   * comes out of a message). The label only when they may see that lead too (leadLabelsForViewer). Left out on schema 107.
   */
  async function siteFactsOf(p: PipelineContext, rec: ConversationRecord) {
    if (p.principal.kind !== 'membership') return {};
    const grants = await p.access.grants();
    if (!bodiesVisibleTo(grants, rec.locationId)) return {};
    const marks = await chatMarksOf(p.tx, [rec.id]);
    if (!marks) return {};
    const labels =
      rec.inquiryId !== null ? await leadLabelsForViewer(p.tx, grants, [rec.inquiryId]) : undefined;
    return {
      website_match: marks.get(rec.id) ?? null,
      returning: (rec.inquiryId !== null ? labels?.get(rec.inquiryId) : undefined) ?? null,
    };
  }

  /**
   * A list's rows (with the Contact's name where readable and the preview), or one thread's read (`withNames` false). A list
   * page that carries preview text writes ONE audit row `conversation.previews_read`: the chats' ids and their count.
   */
  const presentAll = async (
    p: PipelineContext,
    req: FastifyRequest,
    rows: ConversationRecord[],
    withNames = true,
    contacts = new Map<string, ContactRecord | undefined>(),
  ) => {
    const facts = await factsOf(p, rows, contacts, withNames);
    const shown = rows.flatMap((r) => (facts.get(r.id)?.inbox?.preview?.text !== undefined ? [r.id] : []));
    if (shown.length > 0)
      await audit(p.tx, {
        ...actorOf(req, p),
        action: 'conversation.previews_read',
        entityType: 'conversation',
        data: { conversation_ids: shown, count: shown.length },
      });
    return rows.map((r) => present(r, facts.get(r.id)));
  };

  const locationsOf = async (p: PipelineContext): Promise<'all' | string[]> => {
    const f = (await p.access.grants()).locations('conversations.view');
    return f === 'all' ? 'all' : f === 'none' ? [] : f.locationIds;
  };

  /** A Contact the caller may see (Location scope, holds); merged and erased are left to the caller. */
  async function contactSeen(p: PipelineContext, req: FastifyRequest, id: string): Promise<ContactRecord> {
    const grants = await p.access.grants();
    if (!grants.hasAny('contacts.view')) throw new ProblemError('forbidden');
    const rec = isUuid(id) ? await getContact(p.tx, id) : undefined;
    if (!rec || !grants.has('contacts.view', rec.locationId ?? undefined))
      throw new ProblemError('not_found');
    await assertHeldVisible(p.tx, grants, rec, actorOf(req, p));
    return rec;
  }
  /** For a write: an active Contact (merged 409, erased 410 during the lag, then 404). */
  async function activeContact(p: PipelineContext, req: FastifyRequest, id: string): Promise<ContactRecord> {
    const rec = await contactSeen(p, req, id);
    if (rec.status === 'merged') throw new ProblemError('record_merged');
    if (rec.status === 'erased') throw await erasedProblem(p.tx, clock, rec.id);
    return rec;
  }

  /**
   * An Inquiry the caller may see (inquiries.view in its Location). Answers whether the caller may also change it
   * (inquiries.manage there): only then does a link copy the thread's ad data and visit to it (M16-06).
   */
  async function inquirySeen(p: PipelineContext, id: string): Promise<boolean> {
    const grants = await p.access.grants();
    const r = isUuid(id)
      ? await p.tx.db
          .selectFrom('inquiry.inquiry')
          .select('location_id')
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    if (!r || !grants.has('inquiries.view', r.location_id)) throw new ProblemError('not_found');
    return grants.has('inquiries.manage', r.location_id);
  }

  const reply200 = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).send(r.body);
  };

  // ---- conversations ------------------------------------------------------------------------------------------------

  app.get<{
    Querystring: {
      limit?: number;
      cursor?: string;
      contact_id?: string;
      status?: Status;
      identity_state?: ConversationIdentityState;
      channel?: ConversationChannel;
      mine?: boolean;
      unassigned?: boolean;
      held?: boolean;
      needs_reply?: boolean;
      folder?: Folder;
      team_id?: string;
      tag_id?: string;
    };
  }>(
    '/v1/conversations',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...PAGING,
            contact_id: ID,
            status: { type: 'string', enum: STATUSES },
            identity_state: { type: 'string', enum: IDENTITY_STATES },
            channel: { type: 'string', enum: CHANNELS },
            // M4-08 inbox filters: true applies the filter, false (or absent) does not; they combine with AND
            mine: { type: 'boolean' },
            unassigned: { type: 'boolean' },
            held: { type: 'boolean' },
            needs_reply: { type: 'boolean' },
            // M15-IX (schema 114): a folder of the inbox, and the chats of one team or with one chat tag (ids only)
            folder: { type: 'string', enum: FOLDERS },
            team_id: ID,
            tag_id: ID,
          },
        },
        response: { 200: pageOf(conversationSchema) },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        if (!(await p.access.grants()).hasAny('conversations.view')) throw new ProblemError('forbidden');
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const qy = req.query;
        const none = { data: [], next_cursor: null };
        // "mine" is a person's: a service client has no threads of its own
        if (qy.mine && p.principal.kind !== 'membership') return none;
        if (qy.held && qy.identity_state !== undefined && qy.identity_state !== 'held_for_staff') return none;
        const identityState = qy.held ? 'held_for_staff' : qy.identity_state;
        // M15-IX folders: below schema 114 the new filters find nothing; Mentions (group B) below schema 115
        const folder = qy.folder;
        const newFilters = folder !== undefined || qy.team_id !== undefined || qy.tag_id !== undefined;
        if (newFilters && !(await inboxReady(p.tx))) return none;
        if (folder === 'mentions' && !(await notesReady(p.tx))) return none;
        if (
          (folder === 'mine' || folder === 'pinned' || folder === 'mentions') &&
          p.principal.kind !== 'membership'
        )
          return none;
        const folderStatus =
          folder === 'unassigned' || folder === 'mine' || folder === 'open'
            ? ('open' as const)
            : folder === 'resolved'
              ? ('closed' as const)
              : undefined;
        if (folderStatus && qy.status && qy.status !== folderStatus) return none;
        const status = folderStatus ?? qy.status;
        const rows = await listConversations(p.tx, {
          limit: limit + 1,
          locations: await locationsOf(p),
          ...(after ? { after } : {}),
          ...(qy.contact_id ? { contactId: qy.contact_id } : {}),
          ...(status ? { status } : {}),
          ...(identityState ? { identityState } : {}),
          ...(qy.channel ? { channel: qy.channel } : {}),
          ...(qy.mine || folder === 'mine' ? { assigneeMembershipId: p.principal.id } : {}),
          ...(qy.unassigned || folder === 'unassigned' ? { unassigned: true } : {}),
          ...(qy.needs_reply ? { needsReply: true } : {}),
          ...(folder === 'pinned' ? { pinnedBy: p.principal.id } : {}),
          ...(folder === 'mentions' ? { mentionedBy: p.principal.id } : {}),
          ...(qy.team_id ? { teamId: qy.team_id } : {}),
          ...(qy.tag_id ? { tagId: qy.tag_id } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        const contacts = new Map<string, ContactRecord | undefined>();
        return {
          data: await presentAll(p, req, await seeable(p, req, page, contacts), true, contacts),
          next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
        };
      }),
  );

  /*
   * M15-IX-5 (PADR-109 points 5 to 7): POST /v1/conversations/search. The words travel in the body only and are never logged,
   * stored, put in a URL or in an audit row. The chats are the list's (the caller's `conversations.view` Locations, the held rule,
   * the same rows and previews); a staff member also matches message text of the last days the ops console allows, and a text
   * hit carries a snippet; a service client matches name and phone only and never gets text. The minimum length and the window
   * are read live from the platform settings. One audit row per page, `conversation.searched`: the ids shown and a count.
   */
  app.post<{ Body: { text: string; limit?: number; cursor?: string } }>(
    '/v1/conversations/search',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: {
            text: { type: 'string', maxLength: SEARCH_TEXT_MAX },
            limit: { type: 'integer', minimum: 1, maximum: SEARCH_PAGE_MAX, default: SEARCH_PAGE_MAX },
            cursor: PAGING.cursor,
          },
        },
        response: { 200: pageOf(searchHitSchema) },
      },
    },
    async (req) =>
      runSearch(pipeline, deps.limiter, req, async (p) => {
        const grants = await p.access.grants();
        if (!grants.hasAny('conversations.view')) throw new ProblemError('forbidden');
        const limits = await inboxSearchLimits(p.tx.db);
        const text = req.body.text.normalize('NFKC').replace(/\s+/g, ' ').trim();
        if ([...text].length < limits.minChars) bad('text', 'too_short');
        const staff = p.principal.kind === 'membership';
        const limit = req.body.limit ?? SEARCH_PAGE_MAX;
        const before = req.body.cursor === undefined ? undefined : decodeCursor(req.body.cursor);
        const since = new Date(clock.now().getTime() - limits.windowDays * 86_400_000);
        const contactReach = grants.locations('contacts.view');
        const telemetry = deps.searchTelemetry;
        const started = clock.now().getTime();
        let hits: Awaited<ReturnType<typeof searchConversations>>;
        try {
          hits = await searchConversations(p.tx, {
            text,
            locations: await locationsOf(p),
            contactLocations:
              contactReach === 'all' ? 'all' : contactReach === 'none' ? [] : contactReach.locationIds,
            textLocations: staff ? await textReach(p, grants) : [],
            since,
            minChars: limits.minChars,
            ...(before ? { before } : {}),
            limit,
          });
        } catch (e) {
          const code = (e as { code?: unknown } | null)?.code;
          telemetry?.failed('text', clock.now().getTime() - started, code === '57014' ? 'timeout' : 'error');
          // a search stopped at the statement limit is the retryable "Service not ready", never a 500 (no new code)
          if (code === '57014') throw new ProblemError('database_unavailable', undefined, 5);
          throw e;
        }
        const page = hits.slice(0, limit);
        const on = new Map<string, SearchMatch[]>(page.map((h) => [h.id, h.on]));
        const contacts = new Map<string, ContactRecord | undefined>();
        const shown = await seeable(
          p,
          req,
          await getConversations(
            p.tx,
            page.map((h) => h.id),
          ),
          contacts,
        );
        const rows = await presentAll(p, req, shown, true, contacts);
        // a snippet for a staff member's text hit only, built live from the message row
        const snippets = staff
          ? await snippetsOf(
              p.tx,
              shown.filter((r) => on.get(r.id)?.includes('message')).map((r) => r.id),
              text,
              since,
            )
          : new Map<string, string>();
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'conversation.searched',
          entityType: 'conversation',
          data: { conversation_ids: shown.map((r) => r.id), count: shown.length },
        });
        telemetry?.done('text', clock.now().getTime() - started, shown.length);
        const last = page.at(-1);
        return {
          data: rows.map((r) => {
            const s = snippets.get(r.id);
            return {
              conversation: r,
              matched_on: on.get(r.id) ?? [],
              ...(s !== undefined ? { snippet: s } : {}),
            };
          }),
          next_cursor: hits.length > limit && last ? encodeCursor(last.id) : null,
        };
      }),
  );

  interface CreateBody {
    channel: ConversationChannel;
    contact_id?: string;
    location_id?: string;
    inquiry_id?: string;
    flagged_for_staff?: boolean;
    first_touch?: FirstTouchBody;
    identifiers?: {
      ctwa_clid?: string;
      meta_lead_id?: string;
      wa_source_url?: string;
      wa_headline?: string;
      raw_source_value?: string;
    };
  }
  app.post<{ Body: CreateBody }>(
    '/v1/conversations',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['channel'],
          properties: {
            channel: { type: 'string', enum: CHANNELS },
            contact_id: BODY_ID,
            location_id: BODY_ID,
            inquiry_id: BODY_ID,
            flagged_for_staff: { type: 'boolean' },
            first_touch: {
              type: 'object',
              additionalProperties: false,
              properties: {
                source_category: { type: 'string', maxLength: 64 },
                source_id: ID,
                campaign_id: CODE,
                adset_id: CODE,
                ad_id: CODE,
                form_id: CODE,
                organic: { type: 'boolean' },
                wa_source_type: CODE,
                first_touch_at: { type: 'string', format: 'date-time' },
              },
            },
            identifiers: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ctwa_clid: { type: 'string', maxLength: 500 },
                meta_lead_id: { type: 'string', maxLength: 500 },
                wa_source_url: { type: 'string', maxLength: 500 },
                wa_headline: { type: 'string', maxLength: 500 },
                raw_source_value: { type: 'string', maxLength: 500 },
              },
            },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const b = req.body;
        const grants = await p.access.grants();
        if (!grants.hasAny('conversations.manage')) throw new ProblemError('forbidden');
        const contact = b.contact_id !== undefined ? await activeContact(p, req, b.contact_id) : undefined;
        const fillsLead = b.inquiry_id !== undefined ? await inquirySeen(p, b.inquiry_id) : false;
        const locationId = b.location_id ?? contact?.locationId ?? undefined;
        if (locationId === undefined) return bad('location_id', 'required');
        await p.access.require('conversations.manage', locationId);
        const ids = b.identifiers ?? {};
        const firstTouch = firstTouchIn(b.first_touch);
        const rec = await createConversation(ctxOf(req, p), {
          channel: b.channel,
          ...(contact ? { contactId: contact.id } : {}),
          locationId,
          ...(b.inquiry_id !== undefined ? { inquiryId: b.inquiry_id } : {}),
          ...(b.flagged_for_staff !== undefined ? { flaggedForStaff: b.flagged_for_staff } : {}),
          ...(firstTouch ? { firstTouch } : {}),
          fillsLead,
          identifiers: {
            ...(ids.ctwa_clid !== undefined ? { ctwaClid: ids.ctwa_clid } : {}),
            ...(ids.meta_lead_id !== undefined ? { metaLeadId: ids.meta_lead_id } : {}),
            ...(ids.wa_source_url !== undefined ? { waSourceUrl: ids.wa_source_url } : {}),
            ...(ids.wa_headline !== undefined ? { waHeadline: ids.wa_headline } : {}),
            ...(ids.raw_source_value !== undefined ? { rawSourceValue: ids.raw_source_value } : {}),
          },
        });
        return { status: 201, body: { id: rec.id, version: rec.version } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('location', `/v1/conversations/${r.body.id}`).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/conversations/:id',
    { schema: { response: { 200: conversationSchema } } },
    async (req, reply) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        reply.header('etag', `"${rec.version}"`);
        const [out] = await presentAll(p, req, [rec], false);
        // the click-to-WhatsApp ad's headline: kept with the thread's identifiers (erasable), shown only to staff who
        // work the thread (`conversations.manage` in its Location), never to a reader with conversations.view alone
        const grants = await p.access.grants();
        const headline = grants.has('conversations.manage', rec.locationId)
          ? await referralHeadlineOf(p.tx, rec.id)
          : undefined;
        return {
          ...out,
          ...(headline ? { referral_headline: headline } : {}),
          ...(await siteFactsOf(p, rec)),
        };
      }),
  );

  app.patch<{
    Params: { id: string };
    Body: {
      contact_id?: string;
      inquiry_id?: string | null;
      location_id?: string;
      flagged_for_staff?: boolean;
      status?: Status;
    };
  }>(
    '/v1/conversations/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            contact_id: BODY_ID,
            inquiry_id: { type: ['string', 'null'], minLength: 1, maxLength: 200 },
            location_id: BODY_ID,
            flagged_for_staff: { type: 'boolean' },
            status: { type: 'string', enum: STATUSES },
          },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) =>
      staleAs412(reply, async () => {
        const r = await pipeline.runWrite(req, async (p) => {
          const cur = await visible(p, req, req.params.id);
          await p.access.require('conversations.manage', cur.locationId);
          const expectedVersion = ifMatch(req);
          const b = req.body;
          if (Object.keys(b).length === 0) bad('body', 'no_writable_field');
          // linking needs the Contact visible and active; it moves the thread to the Contact's Location
          const contact = b.contact_id !== undefined ? await activeContact(p, req, b.contact_id) : undefined;
          const fillsLead =
            b.inquiry_id !== undefined && b.inquiry_id !== null ? await inquirySeen(p, b.inquiry_id) : false;
          const target =
            b.location_id ??
            (contact && cur.contactId === null ? (contact.locationId ?? undefined) : undefined);
          // moving it to another Location needs the right there too
          if (target !== undefined && target !== cur.locationId)
            await p.access.require('conversations.manage', target);
          const rec = await updateConversation(ctxOf(req, p), cur.id, {
            ...(b.contact_id !== undefined ? { contactId: b.contact_id } : {}),
            ...(b.inquiry_id !== undefined ? { inquiryId: b.inquiry_id } : {}),
            ...(b.location_id !== undefined ? { locationId: b.location_id } : {}),
            ...(b.flagged_for_staff !== undefined ? { flaggedForStaff: b.flagged_for_staff } : {}),
            ...(b.status !== undefined ? { status: b.status } : {}),
            expectedVersion,
            fillsLead,
          });
          return { status: 200, body: { id: rec.id, version: rec.version } };
        });
        return reply200(reply, r);
      }),
  );

  // ---- messages -----------------------------------------------------------------------------------------------------

  app.get<{
    Params: { id: string };
    Querystring: { limit?: number; cursor?: string; order?: 'oldest' | 'newest' };
  }>(
    '/v1/conversations/:id/messages',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          // order: `oldest` (the default, time order, as before M4-08) or `newest` (the inbox: latest first)
          properties: { ...PAGING, order: { type: 'string', enum: ['oldest', 'newest'] } },
        },
        response: { 200: pageOf(messageSchema) },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeMessageCursor(req.query.cursor);
        const rows = await listMessages(p.tx, rec.id, {
          limit: limit + 1,
          order: req.query.order ?? 'oldest',
          ...(after ? { after } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        const order = req.query.order ?? 'oldest';
        const withBody = bodiesVisibleTo(await p.access.grants(), rec.locationId);
        const delivery = await deliveryOf(
          p.tx,
          page.flatMap((m) => (m.attemptId !== null ? [m.attemptId] : [])),
        );
        // every read that shows bodies is audited once: the thread and how many messages, never the text (09:309)
        if (withBody && page.length > 0)
          await audit(p.tx, {
            ...actorOf(req, p),
            action: 'conversation.messages_read',
            entityType: 'conversation',
            entityId: rec.id,
            data: { count: page.length },
          });
        return {
          data: page.map((m) =>
            presentMessage(m, withBody, m.attemptId ? delivery.get(m.attemptId) : undefined),
          ),
          next_cursor: rows.length > limit && last ? encodeMessageCursor(last, order) : null,
        };
      }),
  );

  // M15-S111: the saved photo, voice note, video or file of one message. The thread as GET /v1/conversations/{id} (another
  // tenant's, another Location's, a held one: 404), then the body rule (health_data.view or clinical_record.view in the thread's
  // Location): without it the same 404, so the route never says a file exists. Never cached; audited with ids only.
  app.get<{ Params: { id: string; messageId: string } }>(
    '/v1/conversations/:id/messages/:messageId/media',
    async (req, reply) => {
      const out = await pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        if (!bodiesVisibleTo(await p.access.grants(), rec.locationId) || !isUuid(req.params.messageId))
          throw new ProblemError('not_found');
        const media = await storedMediaOf(p.tx, rec.id, req.params.messageId);
        if (!media) throw new ProblemError('not_found');
        if (!deps.files) throw new ProblemError('database_unavailable');
        let bytes: Buffer;
        try {
          // the tenant is the session's, never taken from the message or the path
          bytes = await deps.files.get(p.principal.tenantId, media.key);
        } catch (e) {
          if (e instanceof FilesError && e.code === 'not_found') throw new ProblemError('not_found');
          throw new ProblemError('internal_error');
        }
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'conversation.media_read',
          entityType: 'conversation',
          entityId: rec.id,
          data: { message_id: req.params.messageId },
        });
        return { bytes, mime: media.mime };
      });
      return reply
        .header('cache-control', 'private, no-store')
        .header('content-type', out.mime)
        .header('content-disposition', INLINE_TYPE.test(out.mime) ? 'inline' : 'attachment')
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cross-origin-resource-policy', 'same-origin')
        .send(out.bytes);
    },
  );

  app.post<{
    Params: { id: string };
    Body: {
      direction: 'inbound' | 'outbound';
      body?: string;
      provider_message_id?: string;
      sent_at?: string;
    };
  }>(
    '/v1/conversations/:id/messages',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['direction'],
          properties: {
            direction: { type: 'string', enum: ['inbound', 'outbound'] },
            body: { type: 'string', maxLength: 10_000 },
            provider_message_id: { type: 'string', minLength: 1, maxLength: 200 },
            sent_at: { type: 'string', format: 'date-time' },
          },
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await visible(p, req, req.params.id);
        await p.access.require('conversations.manage', cur.locationId);
        const b = req.body;
        let sentAt: Date | undefined;
        if (b.sent_at !== undefined) {
          sentAt = new Date(b.sent_at);
          if (Number.isNaN(sentAt.getTime())) bad('sent_at', 'invalid');
        }
        const m = await recordMessageStub(ctxOf(req, p), cur.id, {
          direction: b.direction,
          ...(b.body !== undefined ? { body: b.body } : {}),
          ...(b.provider_message_id !== undefined ? { providerMessageId: b.provider_message_id } : {}),
          ...(sentAt ? { sentAt } : {}),
        });
        // the message id and the thread's new version only: the idempotency store never holds the body
        const now = (await getConversation(p.tx, cur.id)) as ConversationRecord;
        return { status: 201, body: { id: m.id, version: now.version } };
      });
      return reply200(reply, r);
    },
  );

  // ---- shared inbox actions (M4-08) --------------------------------------------------------------------------------

  /** A thread the caller may see AND change: 404 like an unknown one, then 403 without `conversations.manage` there. */
  /** May this Membership see threads of this Location: its own grants, asked of the one permission point (fix pass, item 4). */
  const mayViewIn =
    (tx: TenantTx): AssigneeCheck =>
    async (assignee, locationId) =>
      (await loadGrants(tx, deps.permissions, { kind: 'membership', id: assignee }, clock.now())).has(
        'conversations.view',
        locationId,
      );

  /**
   * M15-IX group B: may this Membership be named on a note of this chat. A note's text is read like a message body, so the
   * person sees the chat (`conversations.view` in its Location), its bodies (`bodiesVisibleTo`) and, when the chat's Contact
   * is on hold, held records (`retention_hold.view`, as `visible` asks). Grants from the one permission point.
   */
  const noteReadersOf = (tx: TenantTx, rec: ConversationRecord): AssigneeCheck => {
    let held: Promise<false | string | null> | undefined;
    // false: no hold; otherwise the held Contact's Location (null: a Contact without one)
    const heldAt = () => {
      held ??= (async () => {
        if (rec.contactId === null || !(await activeHold(tx, 'contact', rec.contactId))) return false;
        return (await getContact(tx, rec.contactId))?.locationId ?? null;
      })();
      return held;
    };
    return async (member, locationId) => {
      const g = await loadGrants(tx, deps.permissions, { kind: 'membership', id: member }, clock.now());
      if (!g.has('conversations.view', locationId) || !bodiesVisibleTo(g, locationId)) return false;
      const at = await heldAt();
      return at === false || g.has('retention_hold.view', at ?? undefined);
    };
  };

  async function manageable(
    p: PipelineContext,
    req: FastifyRequest,
    id: string,
  ): Promise<ConversationRecord> {
    const cur = await visible(p, req, id);
    await p.access.require('conversations.manage', cur.locationId);
    return cur;
  }

  /**
   * assign / unassign / resolve / reopen: If-Match (428 without, 412 when stale), {id, version} only. The body is
   * checked by `read` AFTER the thread and the permission (a caller without the right gets 403 or 404 whatever it
   * sent), so no Fastify body schema here.
   */
  function versionedAction<B>(
    path: string,
    read: (body: unknown) => B,
    act: (
      c: ConversationCtx,
      cur: ConversationRecord,
      expectedVersion: number,
      body: B,
    ) => Promise<ConversationRecord>,
  ): void {
    app.post<{ Params: { id: string } }>(
      path,
      { schema: { response: { 200: writtenSchema } } },
      async (req, reply) =>
        staleAs412(reply, async () => {
          const r = await pipeline.runWrite(req, async (p) => {
            const cur = await manageable(p, req, req.params.id);
            // the precondition before the body (428, then 412, then 400), as every other versioned write; `act` checks
            // the version again under its row lock
            const expectedVersion = ifMatch(req);
            if (cur.version !== expectedVersion) throw new StaleConversationVersion(cur.version);
            const body = read(req.body);
            const rec = await act(ctxOf(req, p), cur, expectedVersion, body);
            return { status: 200, body: { id: rec.id, version: rec.version } };
          });
          return reply200(reply, r);
        }),
    );
  }

  const idIn = (v: unknown, field: string): string | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || v.length === 0 || v.length > 200) return bad(field, 'invalid');
    return v;
  };
  versionedAction(
    '/v1/conversations/:id/assign',
    (body) => {
      const b = objectBody(body, ['membership_id', 'team_id']);
      const membershipId = idIn(b.membership_id, 'membership_id');
      const teamId = idIn(b.team_id, 'team_id');
      // a person, a team, or a person of a team (M15-IX)
      if (membershipId === undefined && teamId === undefined) return bad('membership_id', 'invalid');
      return { membershipId, teamId };
    },
    // the assignee must be able to see the thread: `conversations.view` in its Location, asked of the one permission
    // point for that Membership's own grants (fix pass, item 4); a team needs a member who may (M15-IX)
    async (c, cur, v, target) => {
      const mayView = mayViewIn(c.tx);
      if (target.teamId === undefined)
        return assignConversation(c, cur.id, target.membershipId as string, v, mayView);
      if (!(await inboxReady(c.tx))) throw new ProblemError('schema_out_of_range');
      return assignConversationTeam(
        c,
        cur.id,
        { teamId: target.teamId, membershipId: target.membershipId ?? null },
        v,
        mayView,
      );
    },
  );
  versionedAction('/v1/conversations/:id/unassign', emptyBody, (c, cur, v) =>
    assignConversation(c, cur.id, null, v),
  );
  // resolve = status closed; reopen = open (the thread stays; a later patient message is recorded on it and opens it
  // again, fix pass item 1)
  versionedAction('/v1/conversations/:id/resolve', emptyBody, (c, cur, v) =>
    updateConversation(c, cur.id, { status: 'closed', expectedVersion: v }),
  );
  versionedAction('/v1/conversations/:id/reopen', emptyBody, (c, cur, v) =>
    updateConversation(c, cur.id, { status: 'open', expectedVersion: v }),
  );

  // Reply through the ONE send path, in this request's transaction: the outbound message is recorded on the thread and
  // the attempt queued together, or neither (a refusal rolls both back). Text is a `reply` (inside the window only); a
  // template is `transactional` (the send path then applies the template's effective category: a marketing template
  // needs marketing consent and is refused after a STOP). Marketing never goes through here as its own category.
  interface ReplyBody {
    text?: string;
    template_name?: string;
    language?: string;
    body_values?: Record<string, string>;
    /** what replaces `{{1}}` in each link button of the template, by the button's 0-based position */
    button_values?: { index: number; text: string }[];
    /**
     * M15-IX group B (PADR-111): a photo or file the caller uploaded for this chat; `text` is then its caption. With a template
     * (M15-TPL-SEND follow-up): the file of the template's image, video or document header.
     */
    attachment_id?: string;
  }
  app.post<{ Params: { id: string }; Body: ReplyBody }>(
    '/v1/conversations/:id/reply',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: NOTHING,
          properties: {
            text: { type: 'string', minLength: 1, maxLength: REPLY_TEXT_MAX },
            template_name: { type: 'string', minLength: 1, maxLength: 512 },
            language: { type: 'string', minLength: 1, maxLength: 20 },
            body_values: {
              type: 'object',
              maxProperties: 50,
              additionalProperties: { type: 'string', maxLength: 1024 },
            },
            button_values: {
              type: 'array',
              maxItems: 10,
              items: {
                type: 'object',
                required: ['index', 'text'],
                additionalProperties: NOTHING,
                properties: {
                  index: { type: 'integer', minimum: 0, maximum: 9 },
                  text: { type: 'string', minLength: 1, maxLength: 512 },
                },
              },
            },
            attachment_id: BODY_ID,
          },
        },
        response: { 202: replySchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await manageable(p, req, req.params.id);
        const b = req.body ?? {};
        const isFile = b.attachment_id !== undefined;
        const isText = b.text !== undefined && !isFile;
        const isTemplate =
          b.template_name !== undefined ||
          b.language !== undefined ||
          b.body_values !== undefined ||
          b.button_values !== undefined;
        // a file goes alone (a photo or file with its caption) or as the header file of a template (which has no text of ours)
        if (isFile && isTemplate && (b.template_name === undefined || b.text !== undefined))
          bad('body', 'text_or_template');
        if (!isFile && isText === isTemplate) bad('body', 'text_or_template');
        const plainFile = isFile && !isTemplate;
        if (isText && (b.text ?? '').trim().length === 0) bad('text', 'required');
        // M15-IX group B (PADR-111): a staff file is the caller's own upload on this chat (404 otherwise), sent inside the window
        // only (the send path refuses it `outside_window` as a text); its caption is the text, none for audio
        if (isFile) {
          if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
          await requireNotes(p.tx);
          if (
            plainFile &&
            b.text !== undefined &&
            (b.text.trim().length === 0 || b.text.length > CAPTION_MAX)
          )
            bad('text', 'invalid');
        }
        if (isTemplate && (b.template_name === undefined || b.language === undefined))
          bad(b.template_name === undefined ? 'template_name' : 'language', 'required');
        const field = plainFile ? 'attachment_id' : isText ? 'text' : 'template_name';
        const sendPath = deps.sendPath;
        if (!sendPath) throw new Error('conversation reply: no send path wired');
        const ch = (await threadChannelsOf(p.tx, [cur.id])).get(cur.id);
        if (!ch) bad(field, 'no_connection');
        const channel = ch as ThreadChannel;
        // M15-TPL-SEND: a template the sync has read is checked before anything is queued. Every variable needs a value
        // (one field error per missing one: WhatsApp would otherwise fail it after Gallabox accepted it, code 132000);
        // a template our send cannot fill yet (a media header file, a button with a value) is refused with its own
        // code. Only the template's own variables are sent, by NAME, and the thread records the filled text. A template
        // the sync has not read yet goes as before.
        let bodyValues: Record<string, string> = b.body_values ?? {};
        let recorded: string | null = isText ? (b.text as string) : null;
        let headerKind: 'image' | 'video' | 'document' | null = null;
        let urlButtonValues: { index: number; text: string }[] = [];
        if (isTemplate) {
          const shape = await sendableTemplateShape(
            p.tx,
            channel.connectionId,
            b.template_name as string,
            b.language as string,
          );
          if (shape) {
            if (shape.unsupported !== null) bad('template_name', 'template_not_supported');
            const missing = missingVariables(shape, bodyValues);
            if (missing.length > 0)
              throw new ProblemError('bad_request', {
                errors: missing.map((v) => ({ field: `body_values.${v}`, code: 'required' })),
              });
            const given = bodyValues;
            bodyValues = Object.fromEntries(shape.variables.map((v) => [v, (given[v] as string).trim()]));
            recorded = fillTemplate(shape.body, bodyValues).slice(0, BODY_MAX);
            // The header file of an image, video or document header, and the text of each link button that ends in a
            // variable: both are asked for by the template itself, so a value the template does not have is refused
            // (a file) or left out (a button), never sent.
            headerKind =
              shape.header === 'image' || shape.header === 'video' || shape.header === 'document'
                ? shape.header
                : null;
            if (headerKind !== null && !isFile) bad('attachment_id', 'required');
            if (headerKind === null && isFile) bad('attachment_id', 'not_needed');
            const given2 = new Map((b.button_values ?? []).map((v) => [v.index, v.text.trim()]));
            const lacking = shape.urlButtons.filter((u) => (given2.get(u.index) ?? '') === '');
            if (lacking.length > 0)
              throw new ProblemError('bad_request', {
                errors: lacking.map((u) => ({ field: `button_values.${u.index}`, code: 'required' })),
              });
            // a link in the business's name must not point somewhere else: the text may not carry a space, a control character
            // or a backslash, and the full address keeps the template's own origin. The text is never named in the refusal.
            const wrong = shape.urlButtons.filter((u) => !linkEndingOk(u.url, given2.get(u.index) as string));
            if (wrong.length > 0)
              throw new ProblemError('bad_request', {
                errors: wrong.map((u) => ({ field: `button_values.${u.index}`, code: 'invalid' })),
              });
            urlButtonValues = shape.urlButtons.map((u) => ({
              index: u.index,
              text: given2.get(u.index) as string,
            }));
          } else if (isFile) bad('attachment_id', 'template_not_read'); // a header file only for a template the sync has read
        }
        // the sender before the Contact and the thread, in the order an erasure takes them (M12-21)
        await lockSender(p.tx, channel.contactWaId);
        // the upload after the sender lock, as an erasure deletes it (M15-IX group B)
        const file: AttachmentRecord | undefined = isFile
          ? await takeAttachment(p.tx, {
              conversationId: cur.id,
              id: b.attachment_id,
              uploader: p.principal.id,
            })
          : undefined;
        if (file?.kind === 'audio' && b.text !== undefined) bad('text', 'caption_not_allowed');
        // the file must be of the kind the template's header names (the upload route holds the type lists); a document
        // that is not a PDF is only warned about by the screen, not refused (PADR-112 point 5)
        if (file !== undefined && isTemplate && file.kind !== headerKind) bad('attachment_id', 'header_type');
        const content: OutboundContent =
          plainFile && file
            ? {
                kind: 'media',
                media: file.kind,
                fileKey: mediaKeyOf(file.id),
                mimeType: file.mime,
                ...(b.text !== undefined ? { caption: b.text } : {}),
              }
            : isText
              ? { kind: 'text', body: b.text as string }
              : {
                  kind: 'template',
                  templateName: b.template_name as string,
                  language: b.language as string,
                  bodyValues,
                  ...(file && headerKind
                    ? {
                        header: {
                          media: headerKind,
                          fileKey: mediaKeyOf(file.id),
                          mimeType: file.mime,
                          name: HEADER_FILE_NAME[file.mime] ?? 'file',
                        },
                      }
                    : {}),
                  ...(urlButtonValues.length > 0 ? { urlButtonValues } : {}),
                };
        // the outbound message on the thread, recorded with its send attempt: the text a staff member wrote (a template
        // has no free text of ours); its provider id stays empty (the stored id can only ever be cleared, 000026).
        // The send leaves from the thread's OWN connection or not at all: a thread moved to a Location that another
        // connection serves is refused `no_connection` (fix pass, item 5), never sent from the other number.
        const m = await recordReply(
          ctxOf(req, p),
          cur.id,
          {
            body: plainFile ? (b.text !== undefined ? (b.text as string) : null) : recorded,
            sentAt: clock.now(),
            ...(file ? { file: { id: file.id, kind: file.kind, mime: file.mime, bytes: file.bytes } } : {}),
          },
          async () => {
            const sent = await sendPath.requestSend(p.tx, {
              category: isText || plainFile ? 'reply' : 'transactional',
              locationId: cur.locationId,
              connectionId: channel.connectionId,
              ...(cur.contactId !== null && cur.identityState === 'resolved'
                ? { contactId: cur.contactId }
                : {}),
              senderKey: channel.contactWaId,
              to:
                channel.senderKind === 'phone'
                  ? { kind: 'phone', digits: channel.contactWaId }
                  : { kind: 'provider_user', id: channel.contactWaId },
              content,
              correlationId: String(req.id),
              ...(p.principal.kind === 'membership' ? { membershipId: p.principal.id } : {}),
            });
            // a refusal: its code only, and the whole request (nothing recorded, nothing queued) rolls back
            if (!sent.ok) return bad(field, sent.code);
            return sent.attemptId;
          },
        );
        // M15-TPL-SEND (owner, 2027-01-02, as Gallabox does): a template sent on a chat that nobody and no team has is
        // given to the staff member who sent it, through the one assign command (its checks, version and log). Someone
        // who cannot own chats (an operator's look) leaves it as it is: the send stands either way.
        if (!isText && p.principal.kind === 'membership') {
          const now = await getConversation(p.tx, cur.id);
          if (now && now.assigneeMembershipId === null && now.assigneeTeamId === null) {
            try {
              await assignConversation(ctxOf(req, p), cur.id, p.principal.id, now.version, mayViewIn(p.tx));
            } catch (e) {
              if (!(e instanceof ProblemError)) throw e;
            }
          }
        }
        return { status: 202, body: { id: m.id } };
      });
      return reply200(reply, r);
    },
  );

  // The templates a reply may use on this thread: the sendable ones of the thread's connection, with the effective
  // category (so the screen can say which need marketing consent). M15-TPL-SEND: once the sync has read a template, its
  // body (the business's own text), its variable names, its header kind, whether it is a provider's sample and what our
  // send cannot fill yet, so staff fill each variable before it goes.
  app.get<{ Params: { id: string } }>(
    '/v1/conversations/:id/templates',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['name', 'language', 'category'],
                  properties: {
                    name: { type: 'string' },
                    language: { type: 'string' },
                    category: { type: 'string' },
                    meta_category: { type: 'string' },
                    body: { type: 'string' },
                    variables: { type: 'array', items: { type: 'string' } },
                    header: { type: 'string' },
                    sample: { type: 'boolean' },
                    unsupported: { type: 'string' },
                    url_buttons: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          index: { type: 'integer' },
                          url: { type: 'string' },
                          text: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        const ch = (await threadChannelsOf(p.tx, [rec.id])).get(rec.id);
        const rows = ch ? await sendableTemplates(p.tx, ch.connectionId) : [];
        return {
          data: rows.map((r) => ({
            name: r.name,
            language: r.language,
            category: r.category,
            meta_category: r.metaCategory,
            ...(r.shape
              ? {
                  body: r.shape.body,
                  variables: [...r.shape.variables],
                  header: r.shape.header,
                  sample: r.shape.sample,
                  ...(r.shape.unsupported !== null ? { unsupported: r.shape.unsupported } : {}),
                  ...(r.shape.urlButtons.length > 0
                    ? {
                        url_buttons: r.shape.urlButtons.map((u) => ({
                          index: u.index,
                          url: u.url,
                          ...(u.text !== undefined ? { text: u.text } : {}),
                        })),
                      }
                    : {}),
                }
              : {}),
          })),
        };
      }),
  );

  // Resolve a hold: staff pick the Contact of a thread held for staff (a shared number). Only a held thread (any other
  // answers 409 conversation_already_linked); the Contact must be visible and active (404 like an unknown one) and use
  // the thread's number (400 contact_does_not_use_number). The API never lists candidates: staff find the Contact
  // through search. Idempotency-Key; no If-Match (the hold resolves once; a second pick is 409).
  app.post<{ Params: { id: string }; Body: { contact_id: string } }>(
    '/v1/conversations/:id/resolve-hold',
    {
      schema: {
        body: {
          type: 'object',
          required: ['contact_id'],
          additionalProperties: NOTHING,
          properties: { contact_id: BODY_ID },
        },
        response: { 200: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const cur = await manageable(p, req, req.params.id);
        if (!(await p.access.grants()).hasAny('contacts.view')) throw new ProblemError('forbidden');
        if (cur.identityState !== 'held_for_staff' || cur.contactId !== null)
          throw new ProblemError('conversation_already_linked');
        const contact = await activeContact(p, req, req.body.contact_id);
        const ch = (await threadChannelsOf(p.tx, [cur.id])).get(cur.id);
        const e164 = ch?.senderKind === 'phone' ? normalizePhone(`+${ch.contactWaId}`, '')?.e164 : undefined;
        const uses =
          e164 !== undefined &&
          (await listContactPoints(p.tx, contact.id)).some((x) => x.kind === 'phone' && x.value === e164);
        if (!uses) bad('contact_id', 'contact_does_not_use_number');
        // linking moves the thread to the Contact's Location: the right is needed there too
        const target = contact.locationId ?? undefined;
        if (target !== undefined && target !== cur.locationId)
          await p.access.require('conversations.manage', target);
        const rec = await updateConversation(ctxOf(req, p), cur.id, {
          contactId: contact.id,
          flaggedForStaff: false,
        });
        return { status: 200, body: { id: rec.id, version: rec.version } };
      });
      return reply200(reply, r);
    },
  );

  // The threads of a Contact: merged answers 301 to the survivor's list, erased 410 during the lag, then 404.
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string; status?: Status } }>(
    '/v1/contacts/:id/conversations',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { ...PAGING, status: { type: 'string', enum: STATUSES } },
        },
        response: { 200: pageOf(conversationSchema) },
      },
    },
    async (req, reply) => {
      const result = await pipeline.run(req, async (p) => {
        const grants = await p.access.grants();
        if (!grants.hasAny('conversations.view')) throw new ProblemError('forbidden');
        const rec = await contactSeen(p, req, req.params.id);
        if (rec.status === 'erased') throw await erasedProblem(p.tx, clock, rec.id);
        if (rec.status === 'merged') {
          const survivor = rec.mergedInto ? await getContact(p.tx, rec.mergedInto) : undefined;
          // a survivor the caller cannot see is not shown: the record answers like one outside their scope
          if (
            !survivor ||
            !grants.has('contacts.view', survivor.locationId ?? undefined) ||
            !(await heldVisibleTo(p.tx, grants, survivor))
          )
            throw new ProblemError('not_found');
          return { mergedInto: survivor.id };
        }
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const rows = await listConversations(p.tx, {
          limit: limit + 1,
          locations: await locationsOf(p),
          contactId: rec.id,
          ...(req.query.status ? { status: req.query.status } : {}),
          ...(after ? { after } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        // contactSeen already refused a held Contact to anyone without retention_hold.view
        if (await activeHold(p.tx, 'contact', rec.id)) await auditHeldList(p, req, page.length, rec.id);
        return {
          body: {
            data: await presentAll(p, req, page),
            next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
          },
        };
      });
      if ('mergedInto' in result)
        return reply
          .code(301)
          .header('location', `/v1/contacts/${result.mergedInto}/conversations`)
          .header('cache-control', 'no-store')
          .type(PROBLEM_CONTENT_TYPE)
          .send({ ...problemBody('record_merged', { merged_into: result.mergedInto }), status: 301 });
      return result.body;
    },
  );

  // M15-IX group A: teams, pins, counts, chat tags, the preview switch, automatic sharing and availability
  registerInboxRoutes(app, pipeline, {
    clock,
    ctxOf,
    visible,
    locationsOf,
    manageable,
    mayViewIn,
    ...(deps.staffEmails ? { staffEmails: deps.staffEmails } : {}),
  });
  // M15-IX group B: internal notes with mentions, quick replies and the upload of a photo or file to send
  registerNotesRoutes(app, pipeline, {
    clock,
    ctxOf,
    visible,
    manageable,
    locationsOf,
    noteReadersOf,
    bodiesVisibleTo,
    files: deps.files,
  });
  // M15-IX group C: a summary, a reply draft and an assist, through the one AI gateway (nothing sent, nothing stored)
  registerConversationAiRoutes(app, pipeline, {
    visible,
    bodiesVisibleTo,
    ai: deps.ai,
    limiter: deps.limiter,
  });
}
