// M16-12a part 2b: the ONE measure of the notice "nothing accepted for a day" (daily.ts finds and keys it, notice.ts checks it is
// still true when sent): the START OF THE DRY SPELL, the first try of the EARLIEST counted row. A row counts when it is on the main
// way (the `results` connection's), was first tried at or after going live (`live_since`) and more than 24 hours ago, after the
// first try of the latest accepted main-way row (or none was ever accepted), and is not accepted, tested or still `checking`.
// null: no dry spell (or the platform is not live). A late acceptance of an older try does not move the start; a newer accepted try
// ends the spell or moves it forward. Exact times inside the SQL; minutes only in the key (`drySpellMinute`).
// Known and accepted: a row tried even earlier that ends refused later (it left `checking`) moves the start back once (one more
// notice).
// The latest accepted try reads only the accepted rows (ad_result_log_idx: tenant_id, platform, state, id desc).
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { AdPlatform } from './types.ts';

const DAY_MS = 86_400_000;

/** The start of this platform's dry spell at `now`, or null. */
export async function drySpellStart(tx: TenantTx, platform: AdPlatform, now: Date): Promise<Date | null> {
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const r = await sql<{ start: Date | string | null }>`
    with last as (
      select max(first_attempt_at) as at from adresult.ad_result
       where platform = ${platform} and state = 'accepted' and channel = 'main')
    select min(a.first_attempt_at) as start
      from adresult.setting s
      cross join last
      join adresult.ad_result a on a.platform = s.platform
     where s.platform = ${platform} and s.mode = 'live' and s.live_since is not null
       and a.channel = 'main'
       and a.first_attempt_at < ${dayAgo} and a.first_attempt_at >= s.live_since
       and (last.at is null or a.first_attempt_at > last.at)
       and a.state not in ('checking', 'accepted', 'tested')`.execute(tx.db);
  const start = r.rows[0]?.start ?? null;
  return start === null ? null : new Date(start);
}

/** The start as the minute in the notice key. */
export const drySpellMinute = (start: Date): number => Math.floor(start.getTime() / 60_000);
