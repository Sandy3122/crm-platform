// The visit of a click on a WhatsApp link of a website that puts its own visitor id in the message (M15-S7, S7-3; PADR-105
// decisions 9 to 12). The script sends `{site_id, visit}` to the public tap route; we keep only a keyed fingerprint of (website
// id, id), never the id, with the cleaned visit, for at most 7 days, and at most 3 visits per fingerprint (the oldest goes).
// The fingerprint is HMAC-SHA256 under the tenant's erasure fingerprint key (retention: FingerprintKeys), not a plain hash: a
// short id of a known shape could be found again from a copy of the table by trying them all. New rows use the current key
// version; a message and an erasure try every configured version. Without a key nothing is stored and nothing is matched.
//
// The message that carries the id takes the NEWEST visit recorded before it (2 minutes' grace for a phone clock a little
// behind) that has not expired when the message was sent, and deletes every visit of that fingerprint up to then in the same
// `delete ... returning` ("taken once"): two messages with one id at the same moment give the visit to one of them. Visits
// recorded after the message stay for a later message. Another business's visit is not found (row level security: the
// message's own tenant); the fingerprint holds the website too, so one website's id never takes another website's visit.
// Nothing here logs. An id, its hash and a visit are never in a log, a metric, an error, an audit row, a work item, the change
// feed, an event or an address.
import { createHmac } from 'node:crypto';
import { sql, type TenantTx } from '../db/index.ts';
import type { FingerprintKeys } from '../retention/index.ts';
import { type CompiledSiteIdPattern, siteIdsIn } from './site-id-pattern.ts';
import { WHATSAPP_TAP_TTL_MS } from './whatsapp-taps.ts';

/** The most visits kept per fingerprint (decision 11). */
export const SITE_VISITS_PER_ID = 3;
/** A visit recorded up to this long AFTER the message's sent time still counts (a phone clock a little behind ours). */
export const SITE_VISIT_GRACE_MS = 2 * 60_000;

/** The keyed fingerprint of a website's own visitor id (32 bytes): the only form an id is ever stored in. */
export const siteIdHash = (key: Buffer, websiteId: string, id: string): Buffer =>
  createHmac('sha256', key).update(`whatsapp_site_visit:${websiteId}:${id}`, 'utf8').digest();

/** The fingerprints of an id under every configured key version of the tenant, current first. */
export const siteIdHashes = (
  keys: FingerprintKeys,
  tenantId: string,
  websiteId: string,
  id: string,
): Buffer[] => keys.versions.map((v) => siteIdHash(keys.forTenant(tenantId, v), websiteId, id));

/**
 * Stores the visit of a click for 7 days from `now`, then keeps only the 3 newest of its fingerprint (a fourth click drops the
 * oldest). Always writes a row; the caller has checked the id against the website's pattern.
 */
export async function storeWhatsappSiteVisit(
  tx: TenantTx,
  v: { websiteId: string; idHash: Buffer; visit: object; now: Date },
): Promise<void> {
  await tx.db
    .insertInto('inbound.whatsapp_site_visit')
    .values({
      website_id: v.websiteId,
      id_hash: v.idHash,
      visit: JSON.stringify(v.visit),
      created_at: v.now,
      expires_at: new Date(v.now.getTime() + WHATSAPP_TAP_TTL_MS),
    })
    .execute();
  // the newest by time, then by id (uuidv7: the later insert of the same moment)
  await sql`
    delete from inbound.whatsapp_site_visit
     where id_hash = ${v.idHash}
       and id not in (
         select id from inbound.whatsapp_site_visit
          where id_hash = ${v.idHash}
          order by created_at desc, id desc
          limit ${SITE_VISITS_PER_ID})`.execute(tx.db);
}

/** How many visits of a website wait for their message (expired ones not yet deleted included). */
export async function waitingSiteVisits(tx: TenantTx, websiteId: string): Promise<number> {
  const r = await tx.db
    .selectFrom('inbound.whatsapp_site_visit')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('website_id', '=', websiteId)
    .executeTakeFirst();
  return Number(r?.n ?? 0);
}

export interface TakenSiteVisit {
  readonly websiteId: string;
  /** the site's own id as the message carried it (it matched the website's pattern); written on the chat, never logged */
  readonly siteVisitorId: string;
  /** the visit as it was stored (cleaned when it was stored; the caller cleans it again) */
  readonly visit: unknown;
}

/**
 * Takes the visit of the first id in the text that has one: for each website (in the order given), its ids in the order the
 * inbox tries them (start, end, anywhere; at most 3 of the first 4,096 characters, siteIdsIn). Deletes, in the caller's
 * transaction, every visit of that fingerprint recorded up to the message (with the grace) and answers the newest of them that
 * had not expired when the message was sent. Undefined: no id, or none with a visit in time of this business.
 */
export async function takeWhatsappSiteVisit(
  tx: TenantTx,
  keys: FingerprintKeys,
  websites: readonly { readonly websiteId: string; readonly pattern: CompiledSiteIdPattern }[],
  text: string | null | undefined,
  sentAt: Date,
): Promise<TakenSiteVisit | undefined> {
  // the grace is in the match only: a row's own expiry is its created_at + 7 days (the table's check)
  const upTo = new Date(sentAt.getTime() + SITE_VISIT_GRACE_MS);
  for (const site of websites) {
    for (const id of siteIdsIn(site.pattern, text)) {
      const hashes = siteIdHashes(keys, tx.tenantId, site.websiteId, id);
      const r = await sql<{ visit: unknown; created_at: Date; expires_at: Date; id: string }>`
        delete from inbound.whatsapp_site_visit
         where id_hash = any(${hashes}::bytea[]) and created_at <= ${upTo}
        returning id, visit, created_at, expires_at`.execute(tx.db);
      const newest = r.rows
        .filter((row) => new Date(row.expires_at).getTime() > sentAt.getTime())
        .sort(
          (a, b) =>
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime() || (b.id < a.id ? -1 : 1),
        )[0];
      if (newest) return { websiteId: site.websiteId, siteVisitorId: id, visit: newest.visit };
    }
  }
  return undefined;
}

/**
 * Erasure (M15-S7): the unused visits of the erased person's own visitor ids, for every website of the business (a chat's id
 * does not record its website, and a website's mode may have changed since), under every key version. Answers how many rows
 * went. Nothing is said about which ids or websites.
 */
export async function deleteSiteVisitsOfIds(
  tx: TenantTx,
  keys: FingerprintKeys,
  siteVisitorIds: readonly string[],
): Promise<number> {
  const ids = [...new Set(siteVisitorIds)];
  if (ids.length === 0) return 0;
  const sites = await tx.db.selectFrom('inbound.website').select('id').execute();
  const hashes = sites.flatMap((w) => ids.flatMap((id) => siteIdHashes(keys, tx.tenantId, w.id, id)));
  if (hashes.length === 0) return 0;
  const r = await sql<{ n: number }>`
    with gone as (
      delete from inbound.whatsapp_site_visit where id_hash = any(${hashes}::bytea[]) returning 1
    ) select count(*)::int as n from gone`.execute(tx.db);
  return r.rows[0]?.n ?? 0;
}
