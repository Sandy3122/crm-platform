// The ad connections' part of the operator console's system health (M17-19, PADR-102 point 8). This module owns
// adresult.connection, so it counts its own rows inside the business's tenant transaction the console opens; the platform
// never reads them. Counts and one time only: no account id, token reference, health code or name.
//   meta_ads_broken / google_ads_broken: connections that need a new sign-in (`needs_token`), or are active with an access
//   problem (health not ok); the oldest is measured from its last health change (or its last change at all).
import { sql } from '../../platform/db/index.ts';
import type { HealthSignal, OpsHealthSource } from '../../platform/ops/index.ts';

export const adResultHealthSource: OpsHealthSource = {
  key: 'ad_results',
  async read(tx) {
    const rows = await sql<{ platform: 'meta' | 'google'; n: string; oldest: Date | null }>`
      select platform, count(*) as n, min(coalesce(health_changed_at, updated_at)) as oldest
        from adresult.connection
       where status = 'needs_token' or (status = 'active' and health <> 'ok')
       group by platform`.execute(tx.db);
    return rows.rows.map(
      (r): HealthSignal => ({
        code: r.platform === 'google' ? 'google_ads_broken' : 'meta_ads_broken',
        count: Number(r.n),
        oldestAt: r.oldest ? new Date(r.oldest) : null,
      }),
    );
  },
};
