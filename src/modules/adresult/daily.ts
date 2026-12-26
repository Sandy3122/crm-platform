// M16-12a part 2b: the notice "nothing was accepted for a day" (`ad_results_none_accepted`), from the worker's hourly ad-results
// block. Per platform, when the `results` connection is active with health ok (an expired or blocked one has its own notice) and
// the platform has a dry spell (`drySpellStart`, dry-spell.ts: live, and a main-way try more than 24 hours old after the latest
// accepted try that was not accepted; the one measure, also for the key and for "still true").
// Once per dry spell: the key holds the connection and the minute of the start, so the hourly call may run as often as the worker
// likes and a late acceptance of an older try makes no new key; a newer accepted try followed by a new dry spell is a new notice.
// It goes as a Task first, then an e-mail to the holders of the notice permission, codes only (notice.ts).
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { drySpellMinute, drySpellStart } from './dry-spell.ts';
import { queueAdResultConnectionNotice } from './notice.ts';
import { AD_PLATFORMS } from './types.ts';

/** The hourly check of one business; answers how many notices it queued. */
export async function noneAcceptedCheck(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<number> {
  const now = clock.now();
  let queued = 0;
  for (const platform of AD_PLATFORMS) {
    const c = await sql<{ connection_id: string }>`
      select c.id as connection_id
        from adresult.setting s
        join adresult.connection c on c.platform = s.platform and c.purpose = 'results'
                                  and c.status = 'active' and c.health = 'ok'
       where s.platform = ${platform} and s.mode = 'live' and s.live_since is not null
       limit 1`.execute(tx.db);
    const connectionId = c.rows[0]?.connection_id;
    if (!connectionId) continue;
    const start = await drySpellStart(tx, platform, now);
    if (!start) continue;
    if (
      await queueAdResultConnectionNotice(tx, registry, clock, {
        code: 'ad_results_none_accepted',
        connectionId,
        correlationId,
        keyPart: drySpellMinute(start),
      })
    )
      queued++;
  }
  return queued;
}
