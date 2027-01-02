// The website visit joined to a thread, and what a thread hands to a linked Lead (M16-06; PADR-052, 101 amendment).
//
// `writeConversationVisit` is THE one way a visit reaches conversation.conversation_visit: it cleans the visit again, takes the
// click-id names out of its URL values (the table refuses the keys click_ids, clickIds, clicked_at and clickedAt in the visit),
// and keeps the click ids apart only with the click time the visit itself gives, copied unchanged, never "now". Click ids 90 days
// old or older are left out; a visit without click ids has no click time. A newer joined visit replaces an older one (the time
// it was joined is when the customer's message was sent); an older one never replaces a newer.
// The caller holds the thread locked (Contact FOR SHARE, then the thread FOR UPDATE).
// M15-S7 (S7-3, schema 108): the joined visit's script visitor id goes to `conversation_visit.visitor_id`, and what matched the
// visit (the site's own id, or the code) to the thread's identifier row (`site_visitor_id`, `whatsapp_ref`, an empty place only).
// Nothing here logs; no visit, click id, page, site id or code goes to an audit row, the feed or an event.
import type { TenantTx } from '../../platform/db/index.ts';
import { splitVisitClicks } from '../../platform/inbound/visit-envelope.ts';
import { websiteWhatsappReady } from '../../platform/inbound/websites.ts';
import type { ChatFill } from '../inquiry/index.ts';

/** What matched a joined visit (M15-S7): the website's own visitor id, or the code of a tap. */
export interface VisitMarks {
  readonly siteVisitorId?: string | undefined;
  readonly whatsappRef?: string | undefined;
}
/** the table's own checks (current.sql, schema 108): a value they would refuse is left out, never cut */
const SITE_ID_KEPT = /^[A-Za-z0-9._:-]{6,100}$/;
const REF_KEPT = /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/;
const VISITOR_KEPT = /^[A-Za-z0-9_-]{1,64}$/;

/** The same click ids by their contents (names and values), whatever the order of the keys (jsonb keeps its own order). */
function sameClickIds(a: unknown, b: unknown): boolean {
  const map = (v: unknown): Record<string, unknown> | null =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  const x = map(a);
  const y = map(b);
  if (x === null || y === null) return x === y;
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => Object.hasOwn(y, k) && x[k] === y[k]);
}

/** Writes (or replaces) the thread's joined visit. Answers whether a row was written. */
export async function writeConversationVisit(
  tx: TenantTx,
  conversationId: string,
  raw: unknown,
  joinedAt: Date,
  now: Date,
): Promise<boolean> {
  const split = splitVisitClicks(raw, now);
  if (!split) return false;
  // schema 108 only: a worker of this build on a 107 database writes the visit as before
  const vid = split.visit.visitor_id;
  const visitor = (await websiteWhatsappReady(tx))
    ? { visitor_id: typeof vid === 'string' && VISITOR_KEPT.test(vid) ? vid : null }
    : {};
  const cur = await tx.db
    .selectFrom('conversation.conversation_visit')
    .select(['click_ids', 'clicked_at', 'joined_at'])
    .where('conversation_id', '=', conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (!cur) {
    await tx.db
      .insertInto('conversation.conversation_visit')
      .values({
        conversation_id: conversationId,
        visit: JSON.stringify(split.visit),
        click_ids: split.clickIds === null ? null : JSON.stringify(split.clickIds),
        clicked_at: split.clickedAt,
        joined_at: joinedAt,
        ...visitor,
      })
      .execute();
    return true;
  }
  // an older message's visit never replaces a newer one
  if (new Date(cur.joined_at).getTime() > joinedAt.getTime()) return false;
  // The click ids and their time change together: the same ids keep their time; new ids come with a time of their own
  // (the same time with other ids would be a re-timing, which the table refuses: the older ids stay then)
  let clicks: { click_ids: string | null; clicked_at: Date | null } | undefined;
  if (split.clickIds === null) clicks = { click_ids: null, clicked_at: null };
  // the same ids (by their contents) keep their stored time, also when this visit names another time
  else if (sameClickIds(split.clickIds, cur.click_ids)) clicks = undefined;
  else if (cur.clicked_at !== null && new Date(cur.clicked_at).getTime() === split.clickedAt?.getTime())
    clicks = undefined;
  else clicks = { click_ids: JSON.stringify(split.clickIds), clicked_at: split.clickedAt };
  await tx.db
    .updateTable('conversation.conversation_visit')
    .set({ visit: JSON.stringify(split.visit), joined_at: joinedAt, ...(clicks ?? {}), ...visitor })
    .where('conversation_id', '=', conversationId)
    .execute();
  return true;
}

/**
 * Fills the thread's empty `site_visitor_id` and `whatsapp_ref` (M15-S7) from what matched its joined visit; a filled one is never
 * changed (the table refuses it too). A value the table's checks would refuse is left out. Nothing on schema 107. The caller holds
 * the thread locked. Answers whether anything was written.
 */
export async function writeVisitMarks(
  tx: TenantTx,
  conversationId: string,
  marks: VisitMarks,
): Promise<boolean> {
  const site =
    typeof marks.siteVisitorId === 'string' && SITE_ID_KEPT.test(marks.siteVisitorId)
      ? marks.siteVisitorId
      : null;
  const ref =
    typeof marks.whatsappRef === 'string' && REF_KEPT.test(marks.whatsappRef) ? marks.whatsappRef : null;
  if (site === null && ref === null) return false;
  if (!(await websiteWhatsappReady(tx))) return false;
  const row = await tx.db
    .selectFrom('conversation.conversation_identifier')
    .select(['site_visitor_id', 'whatsapp_ref'])
    .where('conversation_id', '=', conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) {
    await tx.db
      .insertInto('conversation.conversation_identifier')
      .values({
        conversation_id: conversationId,
        ctwa_clid: null,
        meta_lead_id: null,
        wa_source_url: null,
        wa_headline: null,
        raw_source_value: null,
        site_visitor_id: site,
        whatsapp_ref: ref,
      })
      .execute();
    return true;
  }
  const fill = {
    ...(row.site_visitor_id === null && site !== null ? { site_visitor_id: site } : {}),
    ...(row.whatsapp_ref === null && ref !== null ? { whatsapp_ref: ref } : {}),
  };
  if (Object.keys(fill).length === 0) return false;
  await tx.db
    .updateTable('conversation.conversation_identifier')
    .set(fill)
    .where('conversation_id', '=', conversationId)
    .execute();
  return true;
}

const has = (v: string | null | undefined): v is string => typeof v === 'string' && v.length > 0;

/**
 * What this thread could give a linked Lead: its WhatsApp ad (identifier row, and the codes of its first touch when the row
 * names no ad of a later click) and its joined visit. Undefined when there is nothing. Read only; the caller holds the thread.
 */
export async function chatFillOf(tx: TenantTx, conversationId: string): Promise<ChatFill | undefined> {
  const conv = await tx.db
    .selectFrom('conversation.conversation')
    .select(['first_touch', 'created_at'])
    .where('id', '=', conversationId)
    .executeTakeFirst();
  if (!conv) return undefined;
  const ids = await tx.db
    .selectFrom('conversation.conversation_identifier')
    .select(['ctwa_clid', 'clicked_at', 'wa_source_url', 'wa_headline', 'wa_ad_id', 'wa_ad_type'])
    .where('conversation_id', '=', conversationId)
    .executeTakeFirst();
  const ft = (conv.first_touch && typeof conv.first_touch === 'object' ? conv.first_touch : {}) as Record<
    string,
    unknown
  >;
  const ftAd = typeof ft.ad_id === 'string' ? ft.ad_id : null;
  const ftType = typeof ft.wa_source_type === 'string' ? ft.wa_source_type : null;
  // a later ad click (decision 6) fills the identifier row only, so the ad id and type of one ad are never mixed with another's
  const laterAd = has(ids?.wa_ad_id) || has(ids?.wa_ad_type);
  const ad =
    ids && (has(ids.ctwa_clid) || has(ids.wa_source_url) || has(ids.wa_headline) || laterAd)
      ? {
          ctwaClid: ids.ctwa_clid,
          // an older thread's click id has no time of its own: it counts from when the thread began (as its deletion does)
          clickedAt: ids.clicked_at ?? (has(ids.ctwa_clid) ? new Date(conv.created_at) : null),
          sourceUrl: ids.wa_source_url,
          headline: ids.wa_headline,
          adId: laterAd ? ids.wa_ad_id : ftAd,
          adType: laterAd ? ids.wa_ad_type : ftType,
        }
      : ftAd !== null || ftType !== null
        ? { ctwaClid: null, clickedAt: null, sourceUrl: null, headline: null, adId: ftAd, adType: ftType }
        : undefined;
  const v = await tx.db
    .selectFrom('conversation.conversation_visit')
    .select(['visit', 'click_ids', 'clicked_at'])
    .where('conversation_id', '=', conversationId)
    .executeTakeFirst();
  const visit = v
    ? {
        visit: v.visit,
        clickIds: (v.click_ids as Record<string, string> | null) ?? null,
        clickedAt: v.clicked_at === null ? null : new Date(v.clicked_at),
      }
    : undefined;
  // M15-S7: what matched the visit goes with it, and the site's own id alone when no click was recorded (amendment B; schema 108)
  const m = (await websiteWhatsappReady(tx))
    ? await tx.db
        .selectFrom('conversation.conversation_identifier')
        .select(['site_visitor_id', 'whatsapp_ref'])
        .where('conversation_id', '=', conversationId)
        .executeTakeFirst()
    : undefined;
  const marks =
    m && (m.site_visitor_id !== null || m.whatsapp_ref !== null)
      ? { siteVisitorId: m.site_visitor_id, whatsappRef: m.whatsapp_ref }
      : undefined;
  if (!ad && !visit && !marks) return undefined;
  return { ...(ad ? { ad } : {}), ...(visit ? { visit } : {}), ...(marks ? { marks } : {}) };
}

/**
 * M15-S7 (PADR-105): the newest other chat of this business that the same website visitor wrote from (the site's own id on its
 * identifier row, then the script's visitor id of its joined visit), with the lead it is linked to, if any. For the New / Returning
 * label of a lead made from a chat (src/app/chat-lead.ts): `except` is that chat itself. Inside the tenant only (row level security);
 * an erased person's chat has no identifier row and no joined visit left. Undefined when there is none, or on schema 107.
 */
export async function earlierChatOfVisitor(
  tx: TenantTx,
  ids: { readonly siteVisitorId?: string | undefined; readonly visitorId?: string | undefined },
  except?: string,
): Promise<{ conversationId: string; inquiryId: string | null } | undefined> {
  if (!(await websiteWhatsappReady(tx))) return undefined;
  if (typeof ids.siteVisitorId === 'string' && SITE_ID_KEPT.test(ids.siteVisitorId)) {
    const r = await tx.db
      .selectFrom('conversation.conversation_identifier as i')
      .innerJoin('conversation.conversation as c', 'c.id', 'i.conversation_id')
      .select(['c.id', 'c.inquiry_id'])
      .where('i.site_visitor_id', '=', ids.siteVisitorId)
      .$if(except !== undefined, (q) => q.where('c.id', '<>', except as string))
      .orderBy('c.created_at', 'desc')
      .orderBy('c.id', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (r) return { conversationId: r.id, inquiryId: r.inquiry_id };
  }
  if (typeof ids.visitorId === 'string' && VISITOR_KEPT.test(ids.visitorId)) {
    const r = await tx.db
      .selectFrom('conversation.conversation_visit as v')
      .innerJoin('conversation.conversation as c', 'c.id', 'v.conversation_id')
      .select(['c.id', 'c.inquiry_id'])
      .where('v.visitor_id', '=', ids.visitorId)
      .$if(except !== undefined, (q) => q.where('c.id', '<>', except as string))
      .orderBy('c.created_at', 'desc')
      .orderBy('c.id', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (r) return { conversationId: r.id, inquiryId: r.inquiry_id };
  }
  return undefined;
}

/** M15-S7: the website marks of these chats, for the chat answer (`website_match`); undefined on schema 107. Never logged. */
export async function chatMarksOf(
  tx: TenantTx,
  conversationIds: readonly string[],
): Promise<Map<string, { site_visitor_id: string | null; whatsapp_ref: string | null }> | undefined> {
  if (!(await websiteWhatsappReady(tx))) return undefined;
  const out = new Map<string, { site_visitor_id: string | null; whatsapp_ref: string | null }>();
  if (conversationIds.length === 0) return out;
  const rows = await tx.db
    .selectFrom('conversation.conversation_identifier')
    .select(['conversation_id', 'site_visitor_id', 'whatsapp_ref'])
    .where('conversation_id', 'in', [...conversationIds])
    .where((eb) => eb.or([eb('site_visitor_id', 'is not', null), eb('whatsapp_ref', 'is not', null)]))
    .execute();
  for (const r of rows)
    out.set(r.conversation_id, { site_visitor_id: r.site_visitor_id, whatsapp_ref: r.whatsapp_ref });
  return out;
}
