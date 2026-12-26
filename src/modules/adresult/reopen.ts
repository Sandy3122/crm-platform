// M16-12a part 2b: results that ended `no_click_id` open again when the business switches the hashed phone or e-mail ON, or (M16-13c)
// Meta's website leads ON (`setAdResultSwitches`, one call; Meta's window of a website lead is the same 7 days). Only rows that were never tried: `not_sent` / `no_click_id`, no first attempt and no attempt, the
// main way, inside the window of a hash-only result (Meta 7 days, Google 63), at or after going live (test mode: switching test on)
// and after the business's last restore or move in; only while the mode is test or live. The 000092 guard binds rows with a first
// attempt only, so these may open; a row that was counted, refused or tried is never in the set.
// They become `waiting`, due at the later of now and the time of the event plus the rule's waiting time (test mode: now). Every
// opened row passes the whole check before sending again (opted out, corrected, too old, still no key: it ends again). The pace
// keeps a flood slow (20 a minute per business and platform, 10 a run, 240 a minute per process); the set is bounded by the window.
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { tenantOpenIn } from '../../platform/tenancy/index.ts';
import { AD_MATCH_KEY_MAX_AGE_MS } from './match-keys.ts';
import { listAdRules } from './rules.ts';
import type { AdPlatform } from './types.ts';

/** Opens the rows; answers how many, and the earliest time one is due (null: none). In the caller's transaction. */
export async function reopenNoClickIdRows(
  tx: TenantTx,
  now: Date,
  platform: AdPlatform,
): Promise<{ opened: number; dueAt: Date | null }> {
  const setting = await tx.db
    .selectFrom('adresult.setting')
    .select(['mode', 'live_since', 'test_since'])
    .where('platform', '=', platform)
    .executeTakeFirst();
  const mode = setting?.mode ?? 'off';
  const since = mode === 'live' ? setting?.live_since : mode === 'test' ? setting?.test_since : null;
  if (!since) return { opened: 0, dueAt: null };
  const { lastRestoreAt } = await tenantOpenIn(tx);
  const oldest = new Date(now.getTime() - AD_MATCH_KEY_MAX_AGE_MS[platform]);
  // SKIP LOCKED: a row a sender turn or an erasure holds now is not one of these (they are never tried); none is waited for
  const rows = await sql<{ id: string; occurred_at: Date; rule_id: string | null }>`
    select x.id, x.occurred_at, x.rule_id from adresult.ad_result x
     where x.platform = ${platform} and x.channel = 'main'
       and x.state = 'not_sent' and x.reason = 'no_click_id'
       and x.first_attempt_at is null and x.attempts = 0 and x.event_id is not null
       and x.occurred_at > ${oldest} and x.occurred_at >= ${new Date(since)}
       and (${lastRestoreAt}::timestamptz is null or x.occurred_at >= ${lastRestoreAt}::timestamptz)
     order by x.id
     for update skip locked`.execute(tx.db);
  if (rows.rows.length === 0) return { opened: 0, dueAt: null };
  // the rule's waiting time through the one reader of the rules (a rule removed since: no wait)
  const wait = new Map((await listAdRules(tx, { platform })).map((ru) => [ru.id, ru.waitMinutes]));
  const ids = rows.rows.map((x) => x.id);
  const dues = rows.rows.map((x) =>
    mode === 'test'
      ? now
      : new Date(
          Math.max(
            now.getTime(),
            new Date(x.occurred_at).getTime() + (x.rule_id ? (wait.get(x.rule_id) ?? 0) : 0) * 60_000,
          ),
        ),
  );
  const r = await sql<{ next_attempt_at: Date }>`
    update adresult.ad_result a
       set state = 'waiting', reason = null, finished_at = null, lease_until = null, next_attempt_at = d.due
      from unnest(${ids}::uuid[], ${dues.map((d) => d.toISOString())}::timestamptz[]) as d (id, due)
     where a.id = d.id and a.state = 'not_sent' and a.reason = 'no_click_id' and a.first_attempt_at is null
    returning a.next_attempt_at`.execute(tx.db);
  const due = r.rows.map((x) => new Date(x.next_attempt_at).getTime());
  return { opened: due.length, dueAt: due.length > 0 ? new Date(Math.min(...due)) : null };
}
