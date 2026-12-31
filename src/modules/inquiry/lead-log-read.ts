// M15-L3 (PADR-106): where a lead came from, for the lead log's detail: the URL values of its first touch (the five utm_ names,
// the latest touch where the first has none) and the NAMES of its click ids (never a value). The caller shows it only to a
// viewer who may see the lead.
import type { TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';

const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;
export type LeadUtm = Record<(typeof UTM)[number], string | null>;

export async function leadAttributionOf(
  tx: TenantTx,
  inquiryId: string,
): Promise<{ utm: LeadUtm; clickIds: string[] } | undefined> {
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
  const utm = Object.fromEntries(UTM.map((n) => [n, null])) as LeadUtm;
  for (const kind of ['latest', 'first'] as const)
    for (const v of values) if (v.kind === kind) utm[v.name as (typeof UTM)[number]] = v.value;
  return { utm, clickIds: [...new Set(clicks.map((c) => c.name))] };
}
