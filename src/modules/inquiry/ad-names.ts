// M15-S111: the Meta campaign, ad set and ad NAMES a lead ad's lead keeps on its first touch (inquiry.first_touch's
// campaign_name, adset_name, ad_name; schema 111). Written once by lead intake, read by the lead log's detail. Both only once the
// database holds schema 111 (adNamesReady), so the rolling deploy works on 110: there the names are simply not kept.
import { sql, type TenantTx } from '../../platform/db/index.ts';

const MAX_AD_NAME = 400;

let ready = false;
/** Whether the database holds schema 111 (the three name columns and their insert grant). Asked once until it answers yes. */
export async function adNamesReady(tx: TenantTx): Promise<boolean> {
  if (ready) return true;
  const r = await sql<{ v: number | null }>`select platform.schema_version() as v`.execute(tx.db);
  ready = (r.rows[0]?.v ?? 0) >= 111;
  return ready;
}

/** The column's own check (1-400 characters): a value it would refuse is left out, never cut. */
export function adNameOrNull(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length > 0 && t.length <= MAX_AD_NAME ? t : null;
}
