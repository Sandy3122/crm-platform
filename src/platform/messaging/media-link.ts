// The short-lived media link (PADR-111 points 2, 3 and 5; M15-IX group B): how a provider that fetches media by link (Gallabox's
// send body takes a `path`) reaches a file that the one files helper keeps encrypted in the application. Provider-neutral.
//
//  * The token: 64 bytes in base64url (86 characters): the business's id (16 bytes, readable by anyone who decodes the token, so
//    the public route knows which tenant transaction to open; the token "names the business", PADR-111 Security), 32 random
//    bytes (256 bits) and a 16-byte tag, HMAC-SHA256 over the first 48 bytes with a server key. The route checks the tag before
//    any database work, so a forged or changed token costs nothing. Only the token's SHA-256 is stored, with the file's key and
//    type, the expiry and a fetch count. The file comes from the row, never from the request. A well-tagged token naming another
//    business finds no row there (row level security): the same 404.
//  * The server key (`mediaLinkKey`) is derived (HKDF, its own label) from the files encryption key, which the API (the route)
//    and the worker (the send that mints links) both hold wherever files are kept; no new secret. Changing that key ends the
//    links in flight (they live an hour at most).
//  * Valid for the ops-console setting `media_link_minutes` (default 60) and at most `media_link_fetches` fetches (default 5),
//    read live from the platform settings each time a link is made (PADR-111 point 3: applied live, no restart).
//  * An unknown, expired or used-up token answers the same 404 (the route). Each fetch is counted in ONE statement, so two fetches
//    at once cannot both take the last one.
//  * The token is never logged, put in the feed, a webhook, an audit row, a work item or an error: it lives in the provider's
//    request only. The link carries no file name or message text.
//  * Purge (PADR-111 point 5): each new link of a business first deletes that business's expired and used-up rows; an erasure
//    deletes the rows of the files it clears (deleteMediaLinksOf).
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import {
  DEFAULT_MEDIA_LINK_FETCHES,
  DEFAULT_MEDIA_LINK_MINUTES,
  readPlatformSetting,
} from '../settings/index.ts';

/** The public route's path; the link is `<public base URL>/v1/media-links/<token>`. */
export const MEDIA_LINK_PATH = '/v1/media-links/:token';
/** 16 bytes of business id, 32 random bytes and a 16-byte tag, in base64url without padding */
export const MEDIA_TOKEN_SHAPE = /^[A-Za-z0-9_-]{86}$/;
const RANDOM_BYTES = 32;
const TAG_BYTES = 16;
const BODY_BYTES = 16 + RANDOM_BYTES;

/** The media links' server key: derived from the files encryption key with its own label (32 bytes). */
export function mediaLinkKey(filesEncryptionKey: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', filesEncryptionKey, Buffer.alloc(0), 'crm.media_link.v1', 32));
}

const tagOf = (key: Buffer, body: Buffer): Buffer =>
  createHmac('sha256', key).update(body).digest().subarray(0, TAG_BYTES);
/** a file key a link may name: a message's own media (ids only) */
const FILE_KEY = /^conversation-media\/[0-9a-f-]{36}$/;
const PLAIN_TYPE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;

const uuidBytes = (id: string): Buffer => Buffer.from(id.replace(/-/g, ''), 'hex');
const uuidOf = (b: Buffer): string => {
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

/** A new token for one business, tagged with the server key (`random` is for tests only). */
export function newMediaToken(key: Buffer, tenantId: string, random = randomBytes(RANDOM_BYTES)): string {
  if (!isUuid(tenantId)) throw new Error('tenant id must be a uuid');
  if (random.length !== RANDOM_BYTES) throw new Error('media token: 32 random bytes');
  const body = Buffer.concat([uuidBytes(tenantId), random]);
  return Buffer.concat([body, tagOf(key, body)]).toString('base64url');
}

/**
 * The business a token names, or undefined for anything that is not a token of ours: the wrong shape, or a tag the server key
 * did not make (checked in constant time, before any database work). Says nothing about expiry or use.
 */
export function tenantOfMediaToken(token: unknown, key: Buffer): string | undefined {
  if (typeof token !== 'string' || !MEDIA_TOKEN_SHAPE.test(token)) return undefined;
  const raw = Buffer.from(token, 'base64url');
  if (raw.length !== BODY_BYTES + TAG_BYTES) return undefined;
  const body = raw.subarray(0, BODY_BYTES);
  if (!timingSafeEqual(raw.subarray(BODY_BYTES), tagOf(key, body))) return undefined;
  const id = uuidOf(raw.subarray(0, 16));
  return isUuid(id) ? id : undefined;
}

/** The schema that has inbound.media_link (M15-IX group B, 115); below it the route answers 404, the same as an unknown token. */
export const MEDIA_LINK_SCHEMA = 115;
let ready = false;
export async function mediaLinksReady(tx: TenantTx): Promise<boolean> {
  if (ready) return true;
  const r = await sql<{ v: number | null }>`select platform.schema_version() as v`.execute(tx.db);
  ready = (r.rows[0]?.v ?? 0) >= MEDIA_LINK_SCHEMA;
  return ready;
}

/** Whether the business may be served: an active one (a suspended, offboarding or deleted business's links answer 404). */
export async function businessServes(tx: TenantTx): Promise<boolean> {
  const t = await tx.db.selectFrom('platform.tenant').select('state').executeTakeFirst();
  return t?.state === 'active';
}

export const mediaTokenDigest = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

export interface MediaLinkLimits {
  minutes: number;
  fetches: number;
}

/** The two ops-console settings in force (no row = the PADR-111 defaults), read in the caller's transaction. */
export async function mediaLinkLimits(tx: TenantTx): Promise<MediaLinkLimits> {
  return {
    minutes: (await readPlatformSetting(tx.db, 'media_link_minutes')) ?? DEFAULT_MEDIA_LINK_MINUTES,
    fetches: (await readPlatformSetting(tx.db, 'media_link_fetches')) ?? DEFAULT_MEDIA_LINK_FETCHES,
  };
}

/**
 * Makes one link to one stored file, inside the caller's tenant transaction (the send's run-time transaction, committed before
 * the provider is called, so the link exists when the provider fetches it). Answers the full URL; the caller hands it to the
 * adapter only. `baseUrl` is the platform's public https address without a trailing slash.
 */
export async function mintMediaLink(
  tx: TenantTx,
  clock: Clock,
  a: { fileKey: string; mime: string; baseUrl: string; key: Buffer },
): Promise<string> {
  if (!FILE_KEY.test(a.fileKey)) throw new Error('media link: not a media key');
  if (!PLAIN_TYPE.test(a.mime) || a.mime.length > 100) throw new Error('media link: not a plain type');
  if (!/^https?:\/\/[^/]+$/.test(a.baseUrl)) throw new Error('media link: the base URL is not an origin');
  const now = clock.now();
  await purgeMediaLinks(tx, now);
  const limits = await mediaLinkLimits(tx);
  const token = newMediaToken(a.key, tx.tenantId);
  await tx.db
    .insertInto('inbound.media_link')
    .values({
      token_digest: mediaTokenDigest(token),
      file_key: a.fileKey,
      mime: a.mime,
      expires_at: new Date(now.getTime() + limits.minutes * 60_000),
      max_fetches: limits.fetches,
      created_at: now,
    })
    .execute();
  return `${a.baseUrl}/v1/media-links/${token}`;
}

/**
 * One fetch of a link: the file's key and type, counted in one statement, or undefined when the token is unknown to this business,
 * expired or used up. The caller opened the tenant transaction of the business the token names.
 */
export async function redeemMediaLink(
  tx: TenantTx,
  clock: Clock,
  token: string,
): Promise<{ fileKey: string; mime: string } | undefined> {
  if (!MEDIA_TOKEN_SHAPE.test(token)) return undefined;
  const r = await tx.db
    .updateTable('inbound.media_link')
    .set((eb) => ({ fetches: eb('fetches', '+', 1) }))
    .where('token_digest', '=', mediaTokenDigest(token))
    .where('expires_at', '>', clock.now())
    .where((eb) => eb('fetches', '<', eb.ref('max_fetches')))
    .returning(['file_key', 'mime'])
    .executeTakeFirst();
  return r ? { fileKey: r.file_key, mime: r.mime } : undefined;
}

/** Deletes this business's expired and used-up links (at most 500 at a time). */
export async function purgeMediaLinks(tx: TenantTx, now: Date): Promise<number> {
  const due = await tx.db
    .selectFrom('inbound.media_link')
    .select('id')
    .where((eb) => eb.or([eb('expires_at', '<=', now), eb('fetches', '>=', eb.ref('max_fetches'))]))
    .limit(500)
    .execute();
  if (due.length === 0) return 0;
  const gone = await tx.db
    .deleteFrom('inbound.media_link')
    .where(
      'id',
      'in',
      due.map((d) => d.id),
    )
    .returning('id')
    .execute();
  return gone.length;
}

/** An erasure: the links of these files go with them (valid or not). */
export async function deleteMediaLinksOf(tx: TenantTx, fileKeys: readonly string[]): Promise<number> {
  const keys = fileKeys.filter((k) => FILE_KEY.test(k));
  if (keys.length === 0) return 0;
  const gone = await tx.db
    .deleteFrom('inbound.media_link')
    .where('file_key', 'in', keys)
    .returning('id')
    .execute();
  return gone.length;
}
