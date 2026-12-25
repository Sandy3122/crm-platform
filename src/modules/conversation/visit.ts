// The website visit joined to a thread, and what a thread hands to a linked Lead (M16-06; PADR-052, 101 amendment).
//
// `writeConversationVisit` is THE one way a visit reaches conversation.conversation_visit: it cleans the visit again, takes the
// click-id names out of its URL values (the table refuses the keys click_ids, clickIds, clicked_at and clickedAt in the visit),
// and keeps the click ids apart only with the click time the visit itself gives, copied unchanged, never "now". Click ids 90 days
// old or older are left out; a visit without click ids has no click time. A newer joined visit replaces an older one (the time
// it was joined is when the customer's message was sent); an older one never replaces a newer.
// The caller holds the thread locked (Contact FOR SHARE, then the thread FOR UPDATE).
// Nothing here logs; no visit, click id or page goes to an audit row, the feed or an event.
import type { TenantTx } from '../../platform/db/index.ts';
import { splitVisitClicks } from '../../platform/inbound/visit-envelope.ts';
import type { ChatFill } from '../inquiry/index.ts';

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
    .set({ visit: JSON.stringify(split.visit), joined_at: joinedAt, ...(clicks ?? {}) })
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
  if (!ad && !visit) return undefined;
  return { ...(ad ? { ad } : {}), ...(visit ? { visit } : {}) };
}
