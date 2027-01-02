// M15-L3 (PADR-106): where a lead came from, for the lead log's detail: the URL values of its first touch (the five utm_ names,
// the latest touch where the first has none), the NAMES of its click ids (never a value) and (M15-L5c) the ad campaign, ad set
// and ad ids its first touch keeps (a Meta lead ad's, or an ad chat's). M15-S111: from schema 111 a Meta lead ad's lead also
// keeps the campaign, ad set and ad NAMES Meta returned with it; an older lead, or one from an ad chat, has ids only, and the
// log shows the id where there is no name. The caller shows it only to a viewer who may see the lead.
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';
import { adNamesReady } from './ad-names.ts';

const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;
export type LeadUtm = Record<(typeof UTM)[number], string | null>;
export interface LeadAdIds {
  campaign_id: string | null;
  ad_set_id: string | null;
  ad_id: string | null;
  campaign_name: string | null;
  ad_set_name: string | null;
  ad_name: string | null;
}

/** M15-L6: the page the first touch landed on and the site it came from (the latest touch's where the first has none). */
export interface LeadPages {
  landing_page: string | null;
  referrer: string | null;
}

export async function leadAttributionOf(
  tx: TenantTx,
  inquiryId: string,
): Promise<{ utm: LeadUtm; clickIds: string[]; ads: LeadAdIds; pages: LeadPages } | undefined> {
  if (!isUuid(inquiryId)) return undefined;
  const values = await tx.db
    .selectFrom('inquiry.touch_value')
    .select(['kind', 'name', 'value'])
    .where('inquiry_id', '=', inquiryId)
    .where('name', 'in', [...UTM])
    .execute();
  const clicks = await tx.db
    .selectFrom('inquiry.touch_click_id')
    .select('name')
    .where('inquiry_id', '=', inquiryId)
    .execute();
  const first = await tx.db
    .selectFrom('inquiry.first_touch')
    .select(['campaign_id', 'adset_id', 'ad_id'])
    .where('inquiry_id', '=', inquiryId)
    .executeTakeFirst();
  // the names only on schema 111 (the columns are not there on 110)
  const named =
    first && (await adNamesReady(tx))
      ? await tx.db
          .selectFrom('inquiry.first_touch')
          .select(['campaign_name', 'adset_name', 'ad_name'])
          .where('inquiry_id', '=', inquiryId)
          .executeTakeFirst()
      : undefined;
  const touches = await tx.db
    .selectFrom('inquiry.touch')
    .select(['kind', 'page', 'referrer'])
    .where('inquiry_id', '=', inquiryId)
    .execute();
  const utm = Object.fromEntries(UTM.map((n) => [n, null])) as LeadUtm;
  for (const kind of ['latest', 'first'] as const)
    for (const v of values) if (v.kind === kind) utm[v.name as (typeof UTM)[number]] = v.value;
  const id = (v: string | null | undefined) => (v ? v : null);
  const touch = (k: 'first' | 'latest') => touches.find((t) => t.kind === k);
  return {
    pages: {
      landing_page: id(touch('first')?.page) ?? id(touch('latest')?.page),
      referrer: id(touch('first')?.referrer) ?? id(touch('latest')?.referrer),
    },
    utm,
    clickIds: [...new Set(clicks.map((c) => c.name))],
    ads: {
      campaign_id: id(first?.campaign_id),
      ad_set_id: id(first?.adset_id),
      ad_id: id(first?.ad_id),
      campaign_name: id(named?.campaign_name),
      ad_set_name: id(named?.adset_name),
      ad_name: id(named?.ad_name),
    },
  };
}

/** M15-L6: the short "where it came from" of a list row: the source, medium and campaign, and the ad campaign (its name, else id). */
export interface LeadTrackingBrief {
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  ad_campaign: string | null;
  landing_page: string | null;
}

const BRIEF_UTM = ['utm_source', 'utm_medium', 'utm_campaign'] as const;

/**
 * The brief of many leads at once (one page of the log, at most 100): three reads. The caller passes only leads the viewer may
 * see. The first touch's value wins, as in leadAttributionOf.
 */
export async function leadTrackingOf(
  tx: TenantTx,
  inquiryIds: readonly string[],
): Promise<Map<string, LeadTrackingBrief>> {
  const ids = [...new Set(inquiryIds.filter(isUuid))];
  const out = new Map<string, LeadTrackingBrief>();
  if (ids.length === 0) return out;
  const values = await tx.db
    .selectFrom('inquiry.touch_value')
    .select(['inquiry_id', 'kind', 'name', 'value'])
    .where('inquiry_id', 'in', ids)
    .where('name', 'in', [...BRIEF_UTM])
    .execute();
  const touches = await tx.db
    .selectFrom('inquiry.touch')
    .select(['inquiry_id', 'kind', 'page'])
    .where('inquiry_id', 'in', ids)
    .execute();
  const first = await tx.db
    .selectFrom('inquiry.first_touch')
    .select(['inquiry_id', 'campaign_id'])
    .where('inquiry_id', 'in', ids)
    .execute();
  const named = (await adNamesReady(tx))
    ? await tx.db
        .selectFrom('inquiry.first_touch')
        .select(['inquiry_id', 'campaign_name'])
        .where('inquiry_id', 'in', ids)
        .execute()
    : [];
  const get = (id: string): LeadTrackingBrief => {
    let b = out.get(id);
    if (!b) {
      b = { utm_source: null, utm_medium: null, utm_campaign: null, ad_campaign: null, landing_page: null };
      out.set(id, b);
    }
    return b;
  };
  for (const kind of ['latest', 'first'] as const)
    for (const v of values)
      if (v.kind === kind) get(v.inquiry_id)[v.name as (typeof BRIEF_UTM)[number]] = v.value;
  for (const kind of ['latest', 'first'] as const)
    for (const t of touches) if (t.kind === kind && t.page) get(t.inquiry_id).landing_page = t.page;
  for (const f of first) if (f.campaign_id) get(f.inquiry_id).ad_campaign = f.campaign_id;
  for (const n of named) if (n.campaign_name) get(n.inquiry_id).ad_campaign = n.campaign_name;
  return out;
}

/** `%`, `_` and `\\` typed by a person match themselves. */
const likeOf = (text: string): string => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * M15-L6: the leads made since `since` whose kept URL values, or ad campaign, ad set or ad (name or id), hold `text`. At most 500,
 * newest first. The caller keeps only the leads its viewer may see.
 */
export async function leadIdsByTracking(tx: TenantTx, text: string, since: Date): Promise<string[]> {
  const pat = likeOf(text);
  const names = await adNamesReady(tx);
  const r = await sql<{ id: string }>`
    select i.id from inquiry.inquiry i
     where i.created_at >= ${since}
       and (exists (select 1 from inquiry.touch_value v where v.inquiry_id = i.id and v.value ilike ${pat})
         or exists (select 1 from inquiry.first_touch f where f.inquiry_id = i.id
                     and (f.campaign_id ilike ${pat} or f.adset_id ilike ${pat} or f.ad_id ilike ${pat}
                          ${names ? sql`or f.campaign_name ilike ${pat} or f.adset_name ilike ${pat} or f.ad_name ilike ${pat}` : sql``})))
     order by i.id desc
     limit 500`.execute(tx.db);
  return r.rows.map((x) => x.id);
}

/** M15-L6: the leads of these people (at most 500, newest first): the caller found the people through the one search layer. */
export async function leadIdsOfContacts(tx: TenantTx, contactIds: readonly string[]): Promise<string[]> {
  const ids = [...new Set(contactIds.filter(isUuid))];
  if (ids.length === 0) return [];
  const r = await tx.db
    .selectFrom('inquiry.inquiry')
    .select('id')
    .where('contact_id', 'in', ids)
    .orderBy('id', 'desc')
    .limit(500)
    .execute();
  return r.map((x) => x.id);
}
