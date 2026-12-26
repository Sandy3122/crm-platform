// M16-12a part 2b: the emergency stop of one ad platform by operations (tools/ops/ad-results-stop.ts), written into the pace
// column `slow_until` of a business's setting as a marker far in the future (no column of its own):
//   * platform-wide (every business): now + 100 years;  one business (`--tenant`): now + 200 years.
//   * Every writer of `slow_until` keeps the later time (outcome.ts), so no answer of a platform shortens a stop, and a business
//     stopped on its own keeps its longer marker through a platform-wide stop.
//   * A platform-wide resume clears only a marker between 50 and 150 years ahead; a business resume only one beyond 150 years.
//   * A business in maintenance is stopped too (nothing is skipped). A request already in the air finishes and is recorded.
//   * Limit: a business that first saves its setting after a platform-wide stop has no row to mark; the config value
//     CRM_AD_RESULTS_STOPPED covers it (runbook).
// One audit row per business that changed, codes only: `ad_result.ops_stopped` / `ad_result.ops_resumed` with platform, scope and
// the reason from the closed list.
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { wakeAdResultSender } from './sender.ts';
import type { AdPlatform } from './types.ts';

export const AD_RESULT_STOP_REASONS = ['incident', 'platform_request', 'abuse', 'other'] as const;
export type AdResultStopReason = (typeof AD_RESULT_STOP_REASONS)[number];
export type AdResultStopScope = 'platform' | 'business';

const YEAR_MS = 365 * 86_400_000;
const MARKER_YEARS: Record<AdResultStopScope, number> = { platform: 100, business: 200 };

/** The marker of a scope, from `now`. */
export const stopMarker = (now: Date, scope: AdResultStopScope): Date =>
  new Date(now.getTime() + MARKER_YEARS[scope] * YEAR_MS);

/** Whether the business has a setting row for the platform (the dry run lists only those). */
export async function adResultStopTarget(
  tx: TenantTx,
  platform: AdPlatform,
): Promise<{ hasSetting: boolean; open: number }> {
  const s = await tx.db
    .selectFrom('adresult.setting')
    .select('platform')
    .where('platform', '=', platform)
    .executeTakeFirst();
  const n = await sql<{ n: string }>`
    select count(*) as n from adresult.ad_result
     where platform = ${platform} and state in ('waiting', 'sending', 'checking')`.execute(tx.db);
  return { hasSetting: s !== undefined, open: Number(n.rows[0]?.n ?? 0) };
}

/** Stops the platform in this business (in the caller's transaction); answers whether a row changed. */
export async function stopAdResults(
  tx: TenantTx,
  now: Date,
  o: { platform: AdPlatform; scope: AdResultStopScope; reason: AdResultStopReason; correlationId: string },
): Promise<boolean> {
  const marker = stopMarker(now, o.scope);
  const r = await sql`
    update adresult.setting set slow_until = greatest(slow_until, ${marker}::timestamptz)
     where platform = ${o.platform} and (slow_until is null or slow_until < ${marker}::timestamptz)`.execute(
    tx.db,
  );
  if (r.numAffectedRows !== 1n) return false;
  await audit(tx, {
    actorType: 'system',
    actorId: null,
    action: 'ad_result.ops_stopped',
    entityType: 'ad_result_setting',
    correlationId: o.correlationId,
    data: { platform: o.platform, scope: o.scope, reason: o.reason },
  });
  return true;
}

/**
 * Clears the marker of this scope only, and wakes the sender (in the caller's transaction; the work registry must know the send
 * kind). Answers whether a row changed.
 */
export async function resumeAdResults(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  o: { platform: AdPlatform; scope: AdResultStopScope; reason: AdResultStopReason; correlationId: string },
): Promise<boolean> {
  const now = clock.now();
  const from = new Date(now.getTime() + (o.scope === 'platform' ? 50 : 150) * YEAR_MS);
  const to = o.scope === 'platform' ? new Date(now.getTime() + 150 * YEAR_MS) : null;
  const r = await sql`
    update adresult.setting set slow_until = null
     where platform = ${o.platform} and slow_until > ${from}
       and (${to}::timestamptz is null or slow_until <= ${to}::timestamptz)`.execute(tx.db);
  if (r.numAffectedRows !== 1n) return false;
  await audit(tx, {
    actorType: 'system',
    actorId: null,
    action: 'ad_result.ops_resumed',
    entityType: 'ad_result_setting',
    correlationId: o.correlationId,
    data: { platform: o.platform, scope: o.scope, reason: o.reason },
  });
  await wakeAdResultSender(tx, registry, clock, o.platform, now, o.correlationId);
  return true;
}
