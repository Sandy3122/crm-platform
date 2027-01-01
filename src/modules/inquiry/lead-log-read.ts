// M15-L3 (PADR-106): where a lead came from, for the lead log's detail: the URL values of its first touch (the five utm_ names,
// the latest touch where the first has none), the NAMES of its click ids (never a value) and (M15-L5c) the ad campaign, ad set
// and ad ids its first touch keeps (a Meta lead ad's, or an ad chat's). M15-S111: from schema 111 a Meta lead ad's lead also
// keeps the campaign, ad set and ad NAMES Meta returned with it; an older lead, or one from an ad chat, has ids only, and the
// log shows the id where there is no name. The caller shows it only to a viewer who may see the lead.
import type { TenantTx } from '../../platform/db/index.ts';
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

export async function leadAttributionOf(
  tx: TenantTx,
  inquiryId: string,
): Promise<{ utm: LeadUtm; clickIds: string[]; ads: LeadAdIds } | undefined> {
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
  const utm = Object.fromEntries(UTM.map((n) => [n, null])) as LeadUtm;
  for (const kind of ['latest', 'first'] as const)
    for (const v of values) if (v.kind === kind) utm[v.name as (typeof UTM)[number]] = v.value;
  const id = (v: string | null | undefined) => (v ? v : null);
  return {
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
