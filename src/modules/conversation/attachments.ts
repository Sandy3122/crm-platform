// Photos and files staff send (M15-IX group B, IX-10; PADR-111 point 1). A staff member uploads the file for one chat first (the
// composer shows it), then sends it with the reply: the one send path, inside the 24-hour window only.
//
//  * The file is stored encrypted through the ONE files helper under `conversation-media/<id>`, ids only. `<id>` is the upload's
//    id and becomes the message's id when it is sent, so the message owns the file from then on exactly as a received photo does
//    (M15-S111: the media route, the preview kind, the erasure and its media_delete item).
//  * Type and size are checked before the file is stored, against WhatsApp's own limits for each kind (Meta's "supported media
//    types", as M15-S111's MEDIA_TYPES): photos JPEG or PNG up to 5 MB; videos MP4 or 3GPP up to 16 MB; audio AAC, AMR, MP3, MP4
//    or OGG up to 16 MB; documents (text, PDF, Word, Excel, PowerPoint) up to 16 MB. WhatsApp allows documents up to 100 MB; ours
//    stop at 16 MB because the files helper holds a file in memory to decrypt it (PADR-111 Future Migration Path). A photo and a
//    PDF must also start as one (their magic bytes), so a page cannot be passed off as a photo. No SVG, HTML, script or archive.
//  * An upload is its uploader's: only they can send it (another person's answers 404). It waits at most a day: the business's
//    next upload deletes older unsent ones (the row, and the file by the media_delete item). A customer's erasure deletes the unsent uploads of their chats.
//  * Nothing here logs; the audit holds ids, the kind and the size only (never a file name).
import { audit } from '../../platform/audit/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { AttachmentKind } from '../../platform/db/schema.ts';
import type { Files } from '../../platform/files/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import type { ConversationCtx } from './commands.ts';
import { enqueueMediaDelete, mediaKeyOf } from './media.ts';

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

/** The first bytes a file of these types always starts with. */
const MAGIC: Readonly<Record<string, readonly number[]>> = {
  'image/jpeg': [0xff, 0xd8, 0xff],
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  'application/pdf': [0x25, 0x50, 0x44, 0x46, 0x2d],
};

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
  const magic = MAGIC[a.mime];
  if (magic && !magic.every((b, i) => a.body[i] === b)) return bad('content-type', 'type_mismatch');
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
