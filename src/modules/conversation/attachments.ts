// Photos and files staff send (M15-IX group B, IX-10; PADR-111 point 1). A staff member uploads the file for one chat first (the
// composer shows it), then sends it with the reply: the one send path, inside the 24-hour window only.
//
//  * The file is stored encrypted through the ONE files helper under `conversation-media/<id>`, ids only. `<id>` is the upload's
//    id and becomes the message's id when it is sent, so the message owns the file from then on exactly as a received photo does
//    (M15-S111: the media route, the preview kind, the erasure and its media_delete item).
//  * Type and size are checked before the file is stored, against WhatsApp's own limits for each kind (Meta's "supported media
//    types", as M15-S111's MEDIA_TYPES): photos JPEG or PNG up to 5 MB; videos MP4 or 3GPP up to 16 MB; audio AAC, AMR, MP3, MP4
//    or OGG up to 16 MB; documents (text, PDF, Word, Excel, PowerPoint) up to 16 MB. WhatsApp allows documents up to 100 MB; ours
//    stop at 16 MB because the files helper holds a file in memory to decrypt it (PADR-111 Future Migration Path). Every type
//    must also start as one (its magic bytes, `startsAsType`), so a page cannot be passed off as a photo; a text file has no NUL
//    byte and is valid UTF-8. No SVG, HTML, script or archive.
//  * An upload is its uploader's: only they can send it (another person's answers 404). It waits at most a day: the upload
//    queues one `conversation.attachment_expire` item for a day later, which deletes the row if it is still unsent and queues
//    the file's media_delete; the business's next upload also deletes older unsent ones the same way. A customer's erasure
//    deletes the unsent uploads of their chats.
//  * No file without a row: a failure after the file was written (the row, the audit, the commit) deletes the file again (here
//    and in the route, around the whole transaction).
//  * Nothing here logs; the audit holds ids, the kind and the size only (never a file name).
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { AttachmentKind } from '../../platform/db/schema.ts';
import type { Files } from '../../platform/files/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import type { ConversationCtx } from './commands.ts';
import { enqueueMediaDelete, mediaKeyOf } from './media.ts';

export const ATTACHMENT_EXPIRE_KIND = 'conversation.attachment_expire';

const MB = 1024 * 1024;
/** the largest upload the route reads (the biggest kind's limit) */
export const UPLOAD_MAX_BYTES = 16 * MB;
/** an unsent upload older than this is deleted by the business's next upload */
export const UPLOAD_KEEP_MS = 24 * 3_600_000;

/** Each type staff may send, with what it is sent as and the largest size (WhatsApp's limits). */
export const UPLOAD_TYPES: Readonly<Record<string, { kind: AttachmentKind; max: number }>> = {
  'image/jpeg': { kind: 'image', max: 5 * MB },
  'image/png': { kind: 'image', max: 5 * MB },
  'video/mp4': { kind: 'video', max: 16 * MB },
  'video/3gpp': { kind: 'video', max: 16 * MB },
  'audio/aac': { kind: 'audio', max: 16 * MB },
  'audio/amr': { kind: 'audio', max: 16 * MB },
  'audio/mpeg': { kind: 'audio', max: 16 * MB },
  'audio/mp4': { kind: 'audio', max: 16 * MB },
  'audio/ogg': { kind: 'audio', max: 16 * MB },
  'text/plain': { kind: 'document', max: 16 * MB },
  'application/pdf': { kind: 'document', max: 16 * MB },
  'application/msword': { kind: 'document', max: 16 * MB },
  'application/vnd.ms-excel': { kind: 'document', max: 16 * MB },
  'application/vnd.ms-powerpoint': { kind: 'document', max: 16 * MB },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    kind: 'document',
    max: 16 * MB,
  },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { kind: 'document', max: 16 * MB },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
    kind: 'document',
    max: 16 * MB,
  },
};

const at = (body: Buffer, offset: number, bytes: readonly number[]): boolean =>
  body.length >= offset + bytes.length && bytes.every((b, i) => body[offset + i] === b);
const ascii = (t: string): number[] => [...t].map((ch) => ch.charCodeAt(0));

const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]; // the old Office formats (doc, xls, ppt)
const ZIP = [0x50, 0x4b, 0x03, 0x04]; // the new ones (docx, xlsx, pptx) are zip files
const ftyp = (b: Buffer) => at(b, 4, ascii('ftyp')); // MP4 and 3GPP
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** How a file of each allowed type always starts (its magic bytes); a text file: no NUL byte and valid UTF-8. */
const STARTS: Readonly<Record<string, (b: Buffer) => boolean>> = {
  'image/jpeg': (b) => at(b, 0, [0xff, 0xd8, 0xff]),
  'image/png': (b) => at(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'application/pdf': (b) => at(b, 0, ascii('%PDF-')),
  'video/mp4': ftyp,
  'video/3gpp': ftyp,
  'audio/mp4': ftyp,
  'audio/ogg': (b) => at(b, 0, ascii('OggS')),
  // an ID3 tag, or straight away an MPEG audio frame (11 bits of frame sync)
  'audio/mpeg': (b) =>
    at(b, 0, ascii('ID3')) || (b.length >= 2 && b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0),
  'audio/amr': (b) => at(b, 0, ascii('#!AMR')),
  // ADTS: MPEG-4 (0xFFF1) or MPEG-2 (0xFFF9), no CRC
  'audio/aac': (b) => at(b, 0, [0xff, 0xf1]) || at(b, 0, [0xff, 0xf9]),
  'application/msword': (b) => at(b, 0, OLE),
  'application/vnd.ms-excel': (b) => at(b, 0, OLE),
  'application/vnd.ms-powerpoint': (b) => at(b, 0, OLE),
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': (b) => at(b, 0, ZIP),
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': (b) => at(b, 0, ZIP),
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': (b) => at(b, 0, ZIP),
  'text/plain': (b) => {
    if (b.includes(0)) return false;
    try {
      utf8.decode(b);
      return true;
    } catch {
      return false;
    }
  },
};

/** Whether the bytes start as the declared type; false for a type that is not allowed. */
export function startsAsType(mime: string, body: Buffer): boolean {
  return STARTS[mime]?.(body) ?? false;
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** `image/JPEG; x=y` -> `image/jpeg`; undefined for anything that is not a plain type. */
export function uploadType(header: unknown): string | undefined {
  if (typeof header !== 'string') return undefined;
  const t = header.split(';')[0]?.trim().toLowerCase();
  return t !== undefined && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(t) && t.length <= 100 ? t : undefined;
}

export interface AttachmentRecord {
  id: string;
  conversationId: string;
  kind: AttachmentKind;
  mime: string;
  bytes: number;
  createdAt: Date;
}

/**
 * The business's unsent uploads older than a day (at most 50 at a time): the rows go here, their files through the one
 * media_delete work item queued in this transaction (a file cannot be removed inside it; deleting a missing one is harmless).
 * No FOR UPDATE (the table has no update right): two uploads purging at once delete in the same order, the second skips.
 */
async function purgeOld(c: ConversationCtx, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - UPLOAD_KEEP_MS);
  const old = await c.tx.db
    .deleteFrom('conversation.attachment')
    .where(
      'id',
      'in',
      c.tx.db
        .selectFrom('conversation.attachment')
        .select('id')
        .where('created_at', '<', cutoff)
        .orderBy('created_at')
        .orderBy('id')
        .limit(50),
    )
    .returning('id')
    .execute();
  for (const o of old) await enqueueMediaDelete(c.tx, c.registry, c.clock, o.id, c.actor.correlationId);
}

/**
 * Stores one upload of `uploader` for the chat (the caller checked that they may reply on it): type and size first, then the file
 * through the files helper, then the row. A failure after the file was written deletes it again. Answers the upload.
 */
export async function storeAttachment(
  c: ConversationCtx,
  files: Files,
  a: { conversationId: string; uploader: string; mime: string | undefined; body: Buffer },
): Promise<AttachmentRecord> {
  const rule = a.mime !== undefined ? UPLOAD_TYPES[a.mime] : undefined;
  if (a.mime === undefined || rule === undefined) return bad('content-type', 'type_not_allowed');
  if (a.body.byteLength === 0) return bad('body', 'empty');
  if (a.body.byteLength > rule.max) return bad('body', 'too_big');
  if (!startsAsType(a.mime, a.body)) return bad('content-type', 'type_mismatch');
  const now = c.clock.now();
  await purgeOld(c, now);
  const id = uuidv7(now.getTime());
  const key = mediaKeyOf(id);
  await files.put(c.tx.tenantId, key, a.body);
  try {
    await c.tx.db
      .insertInto('conversation.attachment')
      .values({
        id,
        conversation_id: a.conversationId,
        uploaded_by: a.uploader,
        content_kind: rule.kind,
        mime: a.mime,
        bytes: a.body.byteLength,
        created_at: now,
      })
      .execute();
    await audit(c.tx, {
      ...c.actor,
      action: 'conversation.attachment_uploaded',
      entityType: 'conversation',
      entityId: a.conversationId,
      data: { attachment_id: id, kind: rule.kind, bytes: a.body.byteLength },
    });
    // the end of an unsent upload, a day from now (ids only); nothing happens if it was sent or deleted before
    await enqueue(c.tx, c.registry, c.clock, {
      kind: ATTACHMENT_EXPIRE_KIND,
      correlationId: c.actor.correlationId,
      refType: 'attachment',
      refId: id,
      dedupeKey: id,
      notBefore: new Date(now.getTime() + UPLOAD_KEEP_MS),
    });
  } catch (e) {
    await files.delete(c.tx.tenantId, key);
    throw e;
  }
  return {
    id,
    conversationId: a.conversationId,
    kind: rule.kind,
    mime: a.mime,
    bytes: a.body.byteLength,
    createdAt: now,
  };
}

/**
 * The uploader's unsent upload on this chat, locked and removed in the caller's transaction (the reply that sends it records the
 * message with the same id, which owns the file from then on). Another person's, another chat's, another business's or an unknown
 * upload is not_found.
 */
export async function takeAttachment(
  tx: TenantTx,
  a: { conversationId: string; id: unknown; uploader: string },
): Promise<AttachmentRecord> {
  if (typeof a.id !== 'string' || !isUuid(a.id)) throw new ProblemError('not_found');
  const r = await tx.db
    .deleteFrom('conversation.attachment')
    .where('id', '=', a.id)
    .where('conversation_id', '=', a.conversationId)
    .where('uploaded_by', '=', a.uploader)
    .returning(['id', 'conversation_id', 'content_kind', 'mime', 'bytes', 'created_at'])
    .executeTakeFirst();
  if (!r) throw new ProblemError('not_found');
  return {
    id: r.id,
    conversationId: r.conversation_id,
    kind: r.content_kind,
    mime: r.mime,
    bytes: r.bytes,
    createdAt: new Date(r.created_at),
  };
}

/**
 * `conversation.attachment_expire` (PADR-049): the end of one unsent upload, a day after it was made. Deletes the row if it is
 * still there (a sent upload's row is gone: the message owns the file) and, in the same transaction, queues the file's
 * media_delete. Idempotent: a second run finds no row. Ids only.
 */
export function attachmentExpireKind(deps: { clock: Clock; registry: () => WorkRegistry }): WorkKind {
  return {
    name: ATTACHMENT_EXPIRE_KIND,
    pool: 'd', // clean-up, with the media deletion
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'an unsent file must go however late' },
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 10_000, maxDelayMs: 600_000 },
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'attachment' || !d.refId || !isUuid(d.refId))
        return { status: 'dead', errorCode: 'bad_work_item' };
      const id = d.refId;
      return ctx.inTenant(async (tx) => {
        const gone = await tx.db
          .deleteFrom('conversation.attachment')
          .where('id', '=', id)
          .returning('id')
          .executeTakeFirst();
        if (gone) await enqueueMediaDelete(tx, deps.registry(), deps.clock, id, d.correlationId);
        await ctx.completeIn(tx);
        return { status: 'done' } as const;
      });
    },
  };
}
