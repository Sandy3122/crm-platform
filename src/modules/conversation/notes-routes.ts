// The staff inbox's group B routes (M15-IX, owner 2027-01-01; PADR-111): internal notes with @mentions, the Mentions read mark,
// quick replies (Settings) and the upload of a photo or file to send. Registered by registerConversationRoutes with its thread
// visibility helpers, so a chat is seen and changed exactly as everywhere else in this module. Below schema 115 every route here
// answers 503 schema_out_of_range.
//
//  * Notes: reading needs what reading the chat needs (`conversations.view` in its Location, holds as for the thread); writing
//    needs what replying needs (`conversations.manage` there), a staff member (the author is a Membership) and the right to
//    read the texts. A note's text follows the message-body rule: it goes only to a staff member (not a service client, not an
//    operator's hand-off session, `principal.view`) who passes `bodiesVisibleTo` at the chat's Location (`health_data.view` or
//    `clinical_record.view`); anyone else gets the note without `body`. A person named on a note must pass the same check
//    (and, on a held Contact's chat, hold `retention_hold.view`). A read that shows texts writes one audit row
//    `conversation.notes_read` (the chat's id and a count). Writes answer ids only, so the idempotency store never holds a
//    note's text.
//  * Mentions: `POST /v1/conversations/{id}/mentions/read` marks the caller's unread mentions on the chat read (a person's own).
//  * Quick replies: listing needs `conversations.view` somewhere (or `inbox.manage`); a person sees the business-wide ones and
//    those of the Locations where they see chats, the inbox manager sees every one. Managing needs `inbox.manage`.
//  * Upload: `POST /v1/conversations/{id}/attachments`, the file's bytes as the body with its own Content-Type (no form, no
//    name): `conversations.manage` in the chat's Location and a staff member. The answer is the upload's id, kind, type and size;
//    `POST /v1/conversations/{id}/reply` with `attachment_id` sends it through the one send path.
// Ids only in paths; texts travel in bodies and are never logged. Another business's chat, note, reply or upload answers 404 like
// an unknown one. Every write takes Idempotency-Key.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { Files } from '../../platform/files/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { storeAttachment, UPLOAD_MAX_BYTES, uploadType } from './attachments.ts';
import type { AssigneeCheck, ConversationCtx, ConversationRecord } from './commands.ts';
import { mediaKeyOf } from './media.ts';
import {
  createNote,
  deleteNote,
  editNote,
  listNotes,
  MENTIONS_MAX,
  markMentionsRead,
  NOTE_MAX,
  type NoteRecord,
} from './notes.ts';
import {
  createQuickReply,
  deleteQuickReply,
  listQuickReplies,
  QUICK_REPLY_MAX,
  type QuickReplyRecord,
  updateQuickReply,
} from './quick-replies.ts';
import { requireNotes } from './ready.ts';

const MANAGE = 'inbox.manage';
const DEFAULT_LIMIT = 50;
const NOTHING = { not: {} } as const;
const ID = { type: 'string', minLength: 1, maxLength: 200 } as const;

export interface NotesRouteHelpers {
  clock: Clock;
  ctxOf: (req: FastifyRequest, p: PipelineContext) => ConversationCtx;
  visible: (p: PipelineContext, req: FastifyRequest, id: string) => Promise<ConversationRecord>;
  manageable: (p: PipelineContext, req: FastifyRequest, id: string) => Promise<ConversationRecord>;
  locationsOf: (p: PipelineContext) => Promise<'all' | string[]>;
  /** who may be named on a note of this chat: sees it, its bodies and, when held, held records (routes.ts) */
  noteReadersOf: (tx: PipelineContext['tx'], rec: ConversationRecord) => AssigneeCheck;
  /** the one check for message bodies (routes.ts); a note's text follows it */
  bodiesVisibleTo: (grants: Grants, locationId: string) => boolean;
  /** the one files helper; absent, the upload answers 503 */
  files?: Files | undefined;
}

const iso = (d: Date) => d.toISOString();

/**
 * Whether a note's text is shown to this caller: a staff member's own session (not a service client, not an operator's
 * hand-off session) that may read the chat's message bodies (`bodiesVisible`, from the one body check).
 */
export const noteTextShown = (principal: PipelineContext['principal'], bodiesVisible: boolean): boolean =>
  principal.kind === 'membership' && principal.view === undefined && bodiesVisible;

const noteSchema = {
  type: 'object',
  required: ['id', 'conversation_id', 'author_membership_id', 'created_at', 'edited_at', 'mention_ids'],
  properties: {
    id: { type: 'string' },
    conversation_id: { type: 'string' },
    author_membership_id: { type: 'string' },
    body: { type: 'string' },
    created_at: { type: 'string' },
    edited_at: { type: ['string', 'null'] },
    mention_ids: { type: 'array', items: { type: 'string' } },
    mention_unread: { type: 'boolean' },
  },
} as const;

const quickReplySchema = {
  type: 'object',
  required: ['id', 'location_id', 'shortcut', 'body', 'version', 'created_at', 'updated_at'],
  properties: {
    id: { type: 'string' },
    location_id: { type: ['string', 'null'] },
    shortcut: { type: 'string' },
    body: { type: 'string' },
    version: { type: 'integer' },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
  },
} as const;

const attachmentSchema = {
  type: 'object',
  required: ['id', 'conversation_id', 'kind', 'mime', 'bytes', 'created_at'],
  properties: {
    id: { type: 'string' },
    conversation_id: { type: 'string' },
    kind: { type: 'string' },
    mime: { type: 'string' },
    bytes: { type: 'integer' },
    created_at: { type: 'string' },
  },
} as const;

const idSchema = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } as const;

const presentNote = (n: NoteRecord, withBody: boolean, me: string | null) => ({
  id: n.id,
  conversation_id: n.conversationId,
  author_membership_id: n.authorMembershipId,
  ...(withBody ? { body: n.body } : {}),
  created_at: iso(n.createdAt),
  edited_at: n.editedAt ? iso(n.editedAt) : null,
  mention_ids: n.mentionIds,
  ...(me !== null && n.mentionIds.includes(me) ? { mention_unread: n.unreadIds.includes(me) } : {}),
});

const presentReply = (r: QuickReplyRecord) => ({
  id: r.id,
  location_id: r.locationId,
  shortcut: r.shortcut,
  body: r.body,
  version: r.version,
  created_at: iso(r.createdAt),
  updated_at: iso(r.updatedAt),
});

/** An opaque cursor of a note page: the last note's id. */
const encodeCursor = (id: string) => Buffer.from(id).toString('base64url');
function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) throw new ProblemError('bad_request', { errors: [{ field: 'cursor', code: 'invalid' }] });
  return id;
}

/** An upload's bytes, kept beside the request: the idempotency fingerprint sees only their SHA-256 and size. */
const uploads = new WeakMap<FastifyRequest, Buffer>();

export function registerNotesRoutes(app: FastifyInstance, pipeline: Pipeline, h: NotesRouteHelpers): void {
  const { clock, ctxOf } = h;
  const send = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    reply.header('cache-control', 'no-store').code(r.status);
    return r.status === 204 ? reply.send() : reply.send(r.body);
  };
  /** a staff member writing for themselves: the author of a note is a Membership */
  const person = (p: PipelineContext): string => {
    if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
    return p.principal.id;
  };
  /**
   * The note texts of this chat go to a staff member only (never a service client or an operator's hand-off session) who may
   * read its message bodies at the chat's Location.
   */
  const textAllowed = async (p: PipelineContext, rec: ConversationRecord) =>
    noteTextShown(p.principal, h.bodiesVisibleTo(await p.access.grants(), rec.locationId));
  /** writing a note needs reading one: 403 otherwise */
  const requireText = async (p: PipelineContext, rec: ConversationRecord) => {
    if (!(await textAllowed(p, rec))) throw new ProblemError('forbidden');
  };

  // ---- notes ----------------------------------------------------------------------------------------------------------------

  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    '/v1/conversations/:id/notes',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'next_cursor'],
            properties: {
              data: { type: 'array', items: noteSchema },
              next_cursor: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const rec = await h.visible(p, req, req.params.id);
        await requireNotes(p.tx);
        const limit = req.query.limit ?? DEFAULT_LIMIT;
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        const rows = await listNotes(p.tx, rec.id, { limit: limit + 1, ...(after ? { after } : {}) });
        const page = rows.slice(0, limit);
        const withBody = await textAllowed(p, rec);
        // a read that shows note texts is audited once: the chat and how many, never the text
        if (withBody && page.length > 0)
          await audit(p.tx, {
            ...ctxOf(req, p).actor,
            action: 'conversation.notes_read',
            entityType: 'conversation',
            entityId: rec.id,
            data: { count: page.length },
          });
        const me = p.principal.kind === 'membership' ? p.principal.id : null;
        const last = page.at(-1);
        return {
          data: page.map((n) => presentNote(n, withBody, me)),
          next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Params: { id: string }; Body: { body: string; mention_ids?: string[] } }>(
    '/v1/conversations/:id/notes',
    {
      schema: {
        body: {
          type: 'object',
          required: ['body'],
          additionalProperties: NOTHING,
          properties: {
            body: { type: 'string', minLength: 1, maxLength: NOTE_MAX },
            mention_ids: { type: 'array', maxItems: MENTIONS_MAX, items: ID },
          },
        },
        response: { 201: idSchema },
      },
    },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          const rec = await h.manageable(p, req, req.params.id);
          const me = person(p);
          await requireText(p, rec);
          await requireNotes(p.tx);
          const id = await createNote(
            ctxOf(req, p),
            rec.id,
            me,
            { body: req.body.body, mentionIds: req.body.mention_ids },
            h.noteReadersOf(p.tx, rec),
          );
          return { status: 201, body: { id } };
        }),
      ),
  );

  type NoteParams = { Params: { id: string; note_id: string } };
  app.put<NoteParams & { Body: { body: string } }>(
    '/v1/conversations/:id/notes/:note_id',
    {
      schema: {
        body: {
          type: 'object',
          required: ['body'],
          additionalProperties: NOTHING,
          properties: { body: { type: 'string', minLength: 1, maxLength: NOTE_MAX } },
        },
        response: { 200: idSchema },
      },
    },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          const rec = await h.manageable(p, req, req.params.id);
          const me = person(p);
          await requireText(p, rec);
          await requireNotes(p.tx);
          await editNote(ctxOf(req, p), rec.id, req.params.note_id, me, { body: req.body.body });
          return { status: 200, body: { id: req.params.note_id } };
        }),
      ),
  );

  app.delete<NoteParams>('/v1/conversations/:id/notes/:note_id', async (req, reply) =>
    send(
      reply,
      await pipeline.runWrite(req, async (p) => {
        const rec = await h.manageable(p, req, req.params.id);
        const me = person(p);
        await requireNotes(p.tx);
        await deleteNote(ctxOf(req, p), rec.id, req.params.note_id, me);
        return { status: 204, body: null };
      }),
    ),
  );

  app.post<{ Params: { id: string } }>('/v1/conversations/:id/mentions/read', async (req, reply) =>
    send(
      reply,
      await pipeline.runWrite(req, async (p) => {
        const me = person(p);
        const rec = await h.visible(p, req, req.params.id);
        await requireNotes(p.tx);
        await markMentionsRead(p.tx, clock, rec.id, me);
        return { status: 204, body: null };
      }),
    ),
  );

  // ---- quick replies ----------------------------------------------------------------------------------------------------------

  app.get(
    '/v1/quick-replies',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: quickReplySchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const g = await p.access.grants();
        const manager = g.has(MANAGE);
        if (!manager && !g.hasAny('conversations.view')) throw new ProblemError('forbidden');
        await requireNotes(p.tx);
        // the inbox manager sees every reply; anyone else the business-wide ones and their Locations'
        const rows = await listQuickReplies(p.tx, manager ? 'all' : await h.locationsOf(p));
        return { data: rows.map(presentReply) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  const replyBody = (required: boolean) =>
    ({
      type: 'object',
      ...(required ? { required: ['shortcut', 'body'] } : {}),
      additionalProperties: NOTHING,
      properties: {
        shortcut: { type: 'string', minLength: 1, maxLength: 32 },
        body: { type: 'string', minLength: 1, maxLength: QUICK_REPLY_MAX },
        location_id: { type: ['string', 'null'], maxLength: 200 },
      },
    }) as const;

  app.post<{ Body: { shortcut: string; body: string; location_id?: string | null } }>(
    '/v1/quick-replies',
    { schema: { body: replyBody(true), response: { 201: quickReplySchema } } },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          await requireNotes(p.tx);
          const r = await createQuickReply(
            ctxOf(req, p),
            { shortcut: req.body.shortcut, body: req.body.body, locationId: req.body.location_id },
            p.principal.kind === 'membership' ? p.principal.id : null,
          );
          return { status: 201, body: presentReply(r) };
        }),
      ),
  );

  app.put<{
    Params: { id: string };
    Body: { shortcut?: string; body?: string; location_id?: string | null };
  }>(
    '/v1/quick-replies/:id',
    { schema: { body: replyBody(false), response: { 200: quickReplySchema } } },
    async (req, reply) =>
      send(
        reply,
        await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          await requireNotes(p.tx);
          const r = await updateQuickReply(ctxOf(req, p), req.params.id, {
            ...(req.body.shortcut !== undefined ? { shortcut: req.body.shortcut } : {}),
            ...(req.body.body !== undefined ? { body: req.body.body } : {}),
            ...(req.body.location_id !== undefined ? { locationId: req.body.location_id } : {}),
          });
          return { status: 200, body: presentReply(r) };
        }),
      ),
  );

  app.delete<{ Params: { id: string } }>('/v1/quick-replies/:id', async (req, reply) =>
    send(
      reply,
      await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        await requireNotes(p.tx);
        await deleteQuickReply(ctxOf(req, p), req.params.id);
        return { status: 204, body: null };
      }),
    ),
  );

  // ---- the upload of a photo or file to send (PADR-111 point 1) -----------------------------------------------------------------

  // A child scope, so the raw-body parser and the larger cap apply to this route only. Every type is read as bytes; the route
  // checks it against the allowed list (anything else is 400 type_not_allowed), so a JSON or form body is refused as well.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: UPLOAD_MAX_BYTES }, (req, body, done) => {
      const bytes = body as Buffer;
      uploads.set(req, bytes);
      // what the idempotency fingerprint sees: the file's SHA-256 and size, never its bytes
      done(null, { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength });
    });
    scope.post<{ Params: { id: string } }>(
      '/v1/conversations/:id/attachments',
      { schema: { response: { 201: attachmentSchema } } },
      async (req, reply) => {
        // No file without a row: the key of the file written, so a failure after it (the row, the audit, the idempotency
        // record, the commit) deletes the file again. The original error is what the caller gets.
        let stored: { tenantId: string; key: string } | undefined;
        let r: Awaited<ReturnType<Pipeline['runWrite']>>;
        try {
          r = await pipeline.runWrite(req, async (p) => {
            const rec = await h.manageable(p, req, req.params.id);
            const me = person(p);
            await requireNotes(p.tx);
            if (!h.files) throw new ProblemError('database_unavailable');
            const bytes = uploads.get(req);
            if (!bytes) throw new ProblemError('bad_request', { errors: [{ field: 'body', code: 'empty' }] });
            const a = await storeAttachment(ctxOf(req, p), h.files, {
              conversationId: rec.id,
              uploader: me,
              mime: uploadType(req.headers['content-type']),
              body: bytes,
            });
            stored = { tenantId: p.tx.tenantId, key: mediaKeyOf(a.id) };
            return {
              status: 201,
              body: {
                id: a.id,
                conversation_id: a.conversationId,
                kind: a.kind,
                mime: a.mime,
                bytes: a.bytes,
                created_at: iso(a.createdAt),
              },
            };
          });
        } catch (e) {
          if (stored && h.files) await h.files.delete(stored.tenantId, stored.key).catch(() => undefined);
          throw e;
        }
        return send(reply, r);
      },
    );
  });
}
