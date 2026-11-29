// The monthly automation-action counter (PADR-022, `05e` 102; M6-09). One row per tenant and calendar month (UTC) in
// `platform.usage_counter`, written in the same transaction as the action it counts, so a rolled-back action is not
// counted. The decision itself is the plan-limit check (`checkAllowance`): this file only reads and writes the
// counter and applies the 80 % / 95 % / 100 % marks.
//
// Soft on purpose, like the circuit breaker: the check reads the counter without a lock and the count is added
// after the action, so actions running at the same moment can overshoot the budget by the number in flight, never by
// the backlog. Taking a lock before the action would serialise every action of a tenant for as long as it runs.

import { sql, type TenantTx } from '../db/index.ts';
import { checkAllowance, type Decision, GRACE_DAYS, type PlanLimits, WARN_AT } from '../limits/index.ts';

export const AUTOMATION_ACTIONS = 'automation_actions_month' as const;
const DAY = 86_400_000;

/** First day of the month of `now`, UTC, as a calendar date. */
export function periodOf(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

/** May one more action run now? A transactional action is always allowed; any other stops after the grace. */
export async function checkAutomationAllowance(
  tx: TenantTx,
  plan: PlanLimits,
  now: Date,
  transactional: boolean,
): Promise<Decision> {
  const r = await sql<{ used: string; over_since: Date | null }>`
    select used::text as used, over_since from platform.usage_counter
    where name = ${AUTOMATION_ACTIONS} and period = ${periodOf(now)}::date`.execute(tx.db);
  const row = r.rows[0];
  const graceOver =
    row?.over_since != null && now.getTime() >= new Date(row.over_since).getTime() + GRACE_DAYS * DAY;
  return checkAllowance(plan, AUTOMATION_ACTIONS, Number(row?.used ?? 0), 1, { transactional, graceOver });
}

/**
 * Counts one performed action. Returns the warning level this action newly crossed (80, 95 or 100), or null: each
 * level is raised once per month, by the one action that crosses it (the update that moves `warned` up wins). The
 * first time the budget is reached `over_since` is set, which starts the grace.
 */
export async function recordAutomationAction(
  tx: TenantTx,
  plan: PlanLimits,
  now: Date,
): Promise<80 | 95 | 100 | null> {
  const r = await sql<{ used: string }>`
    insert into platform.usage_counter (name, period, used, updated_at)
    values (${AUTOMATION_ACTIONS}, ${periodOf(now)}::date, 1, ${now})
    on conflict (tenant_id, name, period)
    do update set used = platform.usage_counter.used + 1, updated_at = ${now}
    returning used::text as used`.execute(tx.db);
  const used = Number(r.rows[0]?.used ?? 1);
  const max = plan[AUTOMATION_ACTIONS];
  const level = used >= max ? 100 : used >= max * WARN_AT[1] ? 95 : used >= max * WARN_AT[0] ? 80 : 0;
  if (level === 0) return null;
  const up = await sql<{ warned: number }>`
    update platform.usage_counter
       set warned = ${level},
           over_since = case when ${level} = 100 then coalesce(over_since, ${now}) else over_since end
     where name = ${AUTOMATION_ACTIONS} and period = ${periodOf(now)}::date and warned < ${level}
     returning warned`.execute(tx.db);
  return up.rows[0] ? (level as 80 | 95 | 100) : null;
}
