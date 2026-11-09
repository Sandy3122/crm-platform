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
// filter, never in a URL, a log, an error or the idempotency store.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { ConversationChannel, ConversationIdentityState } from '../../platform/db/schema.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Grants, PermissionCatalogue } from '../../platform/policy/index.ts';
import { activeHold } from '../../platform/retention/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import {
  assertHeldVisible,
  type ContactRecord,
  erasedProblem,
  getContact,
  heldVisibleTo,
} from '../contact/index.ts';
import {
  CHANNELS,
  type ConversationCtx,
  type ConversationFirstTouch,
  type ConversationRecord,
  createConversation,
  getConversation,
  listConversations,
  listMessages,
  type MessageStubRecord,
  recordMessageStub,
  StaleConversationVersion,
  updateConversation,
} from './commands.ts';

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

/** The health tier permissions (src/platform/policy/fields.ts): either one shows message bodies. */
const BODY_PERMISSIONS = ['health_data.view', 'clinical_record.view'] as const;

/** The one check for message bodies: the health tier permission in the thread's Location (M4 reuses it). */
export function bodiesVisibleTo(grants: Grants, locationId: string): boolean {
  return BODY_PERMISSIONS.some((p) => grants.has(p, locationId));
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

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) return bad('cursor', 'invalid');
  return id;
}
const encodeCursor = (id: string) => Buffer.from(id).toString('base64url');

/** A message cursor: the last message's time and id (no text in it). */
function decodeMessageCursor(cursor: string): { sentAt: Date; id: string } {
  const [t, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const sentAt = new Date(t ?? '');
  if (id === undefined || !isUuid(id) || Number.isNaN(sentAt.getTime())) return bad('cursor', 'invalid');
  return { sentAt, id };
}
const encodeMessageCursor = (m: MessageStubRecord) =>
  Buffer.from(`${m.sentAt.toISOString()}|${m.id}`).toString('base64url');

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

const present = (r: ConversationRecord) => ({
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
});

/**
 * A message for a viewer: `body` only when bodies are visible to them, else the key is left out. `provider_message_id`
 * gets the same treatment, not just `body`: a WhatsApp wamid is an identifier that can embed the recipient's number,
 * and erasure treats it as personal data (the hook nulls it), so it is never shown to a caller without that permission.
 */
const presentMessage = (m: MessageStubRecord, withBody: boolean) => ({
  id: m.id,
  conversation_id: m.conversationId,
  direction: m.direction,
  has_body: m.body !== null,
  ...(withBody ? { body: m.body, provider_message_id: m.providerMessageId } : {}),
  sent_at: iso(m.sentAt),
  created_at: iso(m.createdAt),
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
}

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
  ): Promise<ConversationRecord[]> {
    const grants = await p.access.grants();
    const out: ConversationRecord[] = [];
    const contacts = new Map<string, ContactRecord | undefined>();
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

  /** An Inquiry the caller may see (inquiries.view in its Location). */
  async function inquirySeen(p: PipelineContext, id: string): Promise<void> {
    const grants = await p.access.grants();
    const r = isUuid(id)
      ? await p.tx.db
          .selectFrom('inquiry.inquiry')
          .select('location_id')
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    if (!r || !grants.has('inquiries.view', r.location_id)) throw new ProblemError('not_found');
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
        const rows = await listConversations(p.tx, {
          limit: limit + 1,
          locations: await locationsOf(p),
          ...(after ? { after } : {}),
          ...(qy.contact_id ? { contactId: qy.contact_id } : {}),
          ...(qy.status ? { status: qy.status } : {}),
          ...(qy.identity_state ? { identityState: qy.identity_state } : {}),
          ...(qy.channel ? { channel: qy.channel } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          data: (await seeable(p, req, page)).map(present),
          next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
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
        if (b.inquiry_id !== undefined) await inquirySeen(p, b.inquiry_id);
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
        return present(rec);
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
          if (b.inquiry_id !== undefined && b.inquiry_id !== null) await inquirySeen(p, b.inquiry_id);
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
          });
          return { status: 200, body: { id: rec.id, version: rec.version } };
        });
        return reply200(reply, r);
      }),
  );

  // ---- messages -----------------------------------------------------------------------------------------------------

  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    '/v1/conversations/:id/messages',
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: { ...PAGING } },
        response: { 200: pageOf(messageSchema) },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        const rec = await visible(p, req, req.params.id);
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeMessageCursor(req.query.cursor);
        const rows = await listMessages(p.tx, rec.id, { limit: limit + 1, ...(after ? { after } : {}) });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        const withBody = bodiesVisibleTo(await p.access.grants(), rec.locationId);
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
          data: page.map((m) => presentMessage(m, withBody)),
          next_cursor: rows.length > limit && last ? encodeMessageCursor(last) : null,
        };
      }),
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
            data: page.map(present),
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
}
