// WhatsApp media saved and shown in the staff chat (M15-S111; owner 2027-01-01 "If we have any images we should show").
//
// A received photo, voice note, audio, video, sticker or file is written with `media_status = 'pending'` and, in the same
// transaction, one `conversation.media_fetch` item (ids only). The item:
//  1. reads the message and, by its provider id, the signed link in the raw inbox entry (rawMediaOf). The link is held in
//     memory for this one call and never copied into a row, an item, an event, an error or a log;
//  2. downloads it through the egress guard (public https only, no redirect, no credentials of ours), at most MEDIA_MAX_BYTES;
//  3. checks the type against MEDIA_TYPES (the file's own type, or the declared one when the file says only "bytes");
//  4. stores the bytes through the ONE files helper under `conversation-media/<message id>` (ids only, never a name);
//  5. marks the message `stored` with its type and size, fenced by the attempt (completeIn), in the tenant's transaction.
// An end that is not a file marks `failed` (no usable link, a refused address or type, a provider's 4xx, the last attempt) or
// `too_big`; the chat then says so. A message erased while its file was being fetched has no status any more: the file just
// written is deleted again. The erasure hook (commands.ts) clears the columns and enqueues one `conversation.media_delete` per
// stored file, in the erasure's transaction. Messages are never deleted one by one; a tenant's deletion removes its whole
// files folder (offboarding).
// Nothing here logs; the work item's error code is a fixed code.
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { MessageContentKind } from '../../platform/db/schema.ts';
import { EgressError, type MediaDownloader } from '../../platform/egress/index.ts';
import type { Files } from '../../platform/files/index.ts';
import { rawMediaOf } from '../../platform/inbound/raw-messages.ts';
import { enqueue, type Outcome, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';

export const MEDIA_FETCH_KIND = 'conversation.media_fetch';
export const MEDIA_DELETE_KIND = 'conversation.media_delete';
/** 16 MB: WhatsApp's own limit for audio and video; a bigger file (a long document) is marked too big. */
export const MEDIA_MAX_BYTES = 16 * 1024 * 1024;
const MEDIA_FETCH_ATTEMPTS = 5;

/** The kinds that carry a file (a location, a contact card and a reply do not). */
export const MEDIA_KINDS: ReadonlySet<MessageContentKind> = new Set([
  'image',
  'sticker',
  'voice',
  'audio',
  'video',
  'document',
]);

/**
 * The types we keep, and serve back: WhatsApp's supported media (Meta's "supported media types"). No SVG, HTML, script or
 * archive: a file is served with its stored type, so only types a browser shows or downloads without running are allowed.
 */
export const MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'audio/aac',
  'audio/amr',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'video/mp4',
  'video/3gpp',
  'text/plain',
  'application/pdf',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

/** The files helper's key of a message's media: ids only. */
export const mediaKeyOf = (messageId: string): string => `conversation-media/${messageId}`;

/** `image/jpeg; charset=x` -> `image/jpeg`; lowercase; undefined for anything that is not a plain type. */
export function plainType(v: string | undefined): string | undefined {
  const t = v?.split(';')[0]?.trim().toLowerCase();
  return t !== undefined && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(t) && t.length <= 100 ? t : undefined;
}

/** The type to keep: the file's own, or the declared one when the file says only "some bytes"; undefined = refused. */
export function keptType(answered: string | undefined, declared: string | undefined): string | undefined {
  const own = plainType(answered);
  const type = own === undefined || own === 'application/octet-stream' ? plainType(declared) : own;
  return type !== undefined && MEDIA_TYPES.has(type) ? type : undefined;
}

// ---- the schema gate ------------------------------------------------------------------------------------------------------

let ready = false;
/** Whether the database holds schema 111 (the message kind and media columns). Asked once until it answers yes. */
export async function mediaReady(tx: TenantTx): Promise<boolean> {
  if (ready) return true;
  const r = await sql<{ v: number | null }>`select platform.schema_version() as v`.execute(tx.db);
  ready = (r.rows[0]?.v ?? 0) >= 111;
  return ready;
}

/** Whether this process can queue the media work (the worker and the API register it; a narrow test registry may not). */
export const mediaWorkRegistered = (registry: WorkRegistry): boolean =>
  registry.all().some((k) => k.name === MEDIA_FETCH_KIND);

/** Queued in the transaction that wrote the message (ids only; one item per message). */
export async function enqueueMediaFetch(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  messageId: string,
  correlationId: string,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: MEDIA_FETCH_KIND,
    correlationId,
    refType: 'message_stub',
    refId: messageId,
    dedupeKey: messageId,
  });
}

/** Queued by the erasure hook, in the erasure's transaction, for every file it cleared. */
export async function enqueueMediaDelete(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  messageId: string,
  correlationId: string,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: MEDIA_DELETE_KIND,
    correlationId,
    refType: 'message_stub',
    refId: messageId,
    dedupeKey: messageId,
  });
}

export interface MediaDeps {
  clock: Clock;
  /** the one files helper; absent = nothing can be stored (the message is marked failed, the item ends dead) */
  files: Files | undefined;
  /** the egress download (createMediaDownloader); tests pass a fake */
  download: MediaDownloader | undefined;
}

type End = 'failed' | 'too_big';
const dead = (errorCode: string): Outcome => ({ status: 'dead', errorCode });

/** A pending message ends without a file. Only from pending (the guard refuses anything else). */
async function markEnd(tx: TenantTx, messageId: string, end: End): Promise<void> {
  await tx.db
    .updateTable('conversation.message_stub')
    .set({ media_status: end })
    .where('id', '=', messageId)
    .where('media_status', '=', 'pending')
    .execute();
}

/** EgressError codes that a later attempt cannot change: the address itself is refused. */
const PERMANENT_EGRESS = new Set(['address_invalid', 'address_refused', 'request_invalid']);

export function mediaFetchKind(deps: MediaDeps): WorkKind {
  const { files, download } = deps;
  return {
    name: MEDIA_FETCH_KIND,
    // pool d (bulk, with the exports): a slow download never takes a place the inbox processing (pool b) needs
    pool: 'd',
    priority: 2,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a dropped item would leave the message "loading" for ever; the handler ends it',
    },
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: MEDIA_FETCH_ATTEMPTS, baseDelayMs: 10_000, maxDelayMs: 300_000 },
    leaseMs: 120_000,
    timeoutMs: 90_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'message_stub' || !d.refId) return dead('bad_work_item');
      const messageId = d.refId;
      const last = ctx.item.attempt >= MEDIA_FETCH_ATTEMPTS;
      const endWith = async (end: End): Promise<Outcome> =>
        ctx.inTenant(async (tx) => {
          await markEnd(tx, messageId, end);
          await ctx.completeIn(tx);
          return { status: 'done' };
        });

      // 1. the message, and its link in the raw entry (memory only)
      const plan = await ctx.inTenant(
        async (tx): Promise<Outcome | { url: string; declared: string | undefined }> => {
          const m = await tx.db
            .selectFrom('conversation.message_stub')
            .select(['media_status', 'provider_message_id'])
            .where('id', '=', messageId)
            .executeTakeFirst();
          // "expected record not found" is an error (PADR-019)
          if (!m) return dead('message_missing');
          // stored, ended, or erased meanwhile: nothing to do, except that an earlier attempt of this item may have stored the
          // file and then failed before marking it; after an erasure (status cleared) that file must not stay behind
          if (m.media_status !== 'pending') {
            if (m.media_status === null) await files?.delete(ctx.item.tenantId, mediaKeyOf(messageId));
            await ctx.completeIn(tx);
            return { status: 'done' };
          }
          const ref = m.provider_message_id ? await rawMediaOf(tx, m.provider_message_id) : undefined;
          if (ref?.url === undefined) {
            await markEnd(tx, messageId, 'failed');
            await ctx.completeIn(tx);
            return { status: 'done' };
          }
          return { url: ref.url, declared: ref.declaredMime };
        },
      );
      if ('status' in plan) return plan;
      if (!files || !download) {
        // said through the dead letters (platform operations): the deployment has no file store or no download
        await ctx.inTenant((tx) => markEnd(tx, messageId, 'failed'));
        return dead('files_unavailable');
      }

      // 2. the download, outside any transaction
      let got: Awaited<ReturnType<MediaDownloader['get']>>;
      try {
        got = await download.get(plan.url, { maxBytes: MEDIA_MAX_BYTES, signal: ctx.signal });
      } catch (e) {
        const code = e instanceof EgressError ? e.code : 'download_failed';
        if (PERMANENT_EGRESS.has(code) || last) return endWith('failed');
        return { status: 'retry', errorCode: `media_${code}` };
      }
      if (got.kind === 'too_big') return endWith('too_big');
      if (got.kind === 'status') {
        // a provider's "no" (expired link, not allowed, gone) does not change; busy or broken may
        if ((got.status >= 500 || got.status === 429) && !last)
          return { status: 'retry', errorCode: `media_http_${got.status}` };
        return endWith('failed');
      }
      // 3. the type
      const type = keptType(got.contentType, plan.declared);
      if (type === undefined || got.body.byteLength === 0) return endWith('failed');

      // 4. the bytes, through the one files helper (the tenant is the item's)
      const tenantId = ctx.item.tenantId;
      const key = mediaKeyOf(messageId);
      await files.put(tenantId, key, got.body);

      // 5. the message, fenced by the attempt; erased meanwhile (no status any more): the file goes again
      const kept = await ctx.inTenant(async (tx) => {
        const r = await tx.db
          .updateTable('conversation.message_stub')
          .set({ media_status: 'stored', media_mime: type, media_bytes: got.body.byteLength, media_key: key })
          .where('id', '=', messageId)
          .where('media_status', '=', 'pending')
          .returning('id')
          .executeTakeFirst();
        await ctx.completeIn(tx);
        return r !== undefined;
      });
      if (!kept) await files.delete(tenantId, key);
      return { status: 'done' };
    },
  };
}

export function mediaDeleteKind(deps: Pick<MediaDeps, 'files'>): WorkKind {
  const { files } = deps;
  return {
    name: MEDIA_DELETE_KIND,
    pool: 'd',
    priority: 2,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: "an erased person's file must go however late" },
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 10_000, maxDelayMs: 600_000 },
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'message_stub' || !d.refId) return dead('bad_work_item');
      if (!files) return dead('files_unavailable');
      // deleting a missing key is not an error (a retried item deletes twice)
      await files.delete(ctx.item.tenantId, mediaKeyOf(d.refId));
      return ctx.inTenant(async (tx) => {
        await ctx.completeIn(tx);
        return { status: 'done' } as const;
      });
    },
  };
}

/** A stored file of a thread's message, for the route that serves it; undefined for anything else (RLS hides other tenants). */
export async function storedMediaOf(
  tx: TenantTx,
  conversationId: string,
  messageId: string,
): Promise<{ key: string; mime: string; bytes: number; kind: MessageContentKind } | undefined> {
  if (!(await mediaReady(tx))) return undefined;
  const r = await tx.db
    .selectFrom('conversation.message_stub')
    .select(['media_key', 'media_mime', 'media_bytes', 'content_kind'])
    .where('id', '=', messageId)
    .where('conversation_id', '=', conversationId)
    .where('media_status', '=', 'stored')
    .executeTakeFirst();
  if (!r?.media_key || !r.media_mime || r.media_bytes === null || r.content_kind === null) return undefined;
  return { key: r.media_key, mime: r.media_mime, bytes: r.media_bytes, kind: r.content_kind };
}
