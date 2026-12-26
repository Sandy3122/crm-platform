// M16-12a part 2b: the notice "nothing was accepted for a day" (`ad_results_none_accepted`), from the worker's hourly ad-results block.
// Per platform, only when all of these hold:
//   * the mode is live (test mode never);
//   * at least one result on the main way (the `results` connection's; WhatsApp ad leads have their own connection) was first tried
//     more than 24 hours ago, after the platform went live (`live_since`; test results never count) and after the last accepted
//     result (or none was ever accepted), and is not accepted, tested or still `checking` (a result the platform is still checking
//     is not an answer yet): a business with few leads gets no notice for results that went through;
//   * nothing was accepted in the last 24 hours (`last_accepted_at` older, or never);
//   * the `results` connection is active and its health is ok (an expired or blocked connection has its own notice).
// Once per dry spell: the key holds the connection and the minute of the last accepted result (0: never), so the hourly call may run
// as often as the worker likes, and a new acceptance followed by a new dry spell is a new notice. It goes as a Task first, then an
// e-mail to the holders of the notice permission, codes only (notice.ts). Still true when sent: live, healthy, nothing accepted since.
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { acceptedMinute, queueAdResultConnectionNotice } from './notice.ts';
import { AD_PLATFORMS } from './types.ts';

const DAY_MS = 86_400_000;

/** The hourly check of one business; answers how many notices it queued. */
export async function noneAcceptedCheck(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<number> {
  const now = clock.now();
  const dayAgo = new Date(now.getTime() - DAY_MS);
  let queued = 0;
  for (const platform of AD_PLATFORMS) {
    const r = await sql<{ connection_id: string; last_accepted_at: Date | null }>`
      select c.id as connection_id, s.last_accepted_at
        from adresult.setting s
        join adresult.connection c on c.platform = s.platform and c.purpose = 'results'
                                  and c.status = 'active' and c.health = 'ok'
       where s.platform = ${platform} and s.mode = 'live'
         and (s.last_accepted_at is null or s.last_accepted_at < ${dayAgo})
         and s.live_since is not null
         and exists (select 1 from adresult.ad_result a
                      where a.platform = s.platform and a.channel = 'main'
                        and a.first_attempt_at < ${dayAgo} and a.first_attempt_at >= s.live_since
                        and (s.last_accepted_at is null or a.first_attempt_at > s.last_accepted_at)
                        and a.state not in ('checking', 'accepted', 'tested'))
       limit 1`.execute(tx.db);
    const row = r.rows[0];
    if (!row) continue;
    if (
      await queueAdResultConnectionNotice(tx, registry, clock, {
        code: 'ad_results_none_accepted',
        connectionId: row.connection_id,
        correlationId,
        keyPart: acceptedMinute(row.last_accepted_at),
      })
    )
      queued++;
  }
  return queued;
}
