// The AI log's end (M15-IX group C; PADR-110 point 10, PADR-049): rows of ai.reply_log older than 13 months are deleted, built
// like the chat click ids' purge (click-id-purge.ts). The log holds ids, codes, counts and times only.
//  * One item per tenant and day, armed by the worker's hourly check when a row is due (schema 116 and later). A full batch comes
//    back in a minute.
//  * Suspended: runs. Maintenance: waits and catches up after. Offboarding: does not run (the tenant's rows go as a whole). Moved
//    to another tenant: runs.
//  * A row another transaction holds is skipped (`for update skip locked`); nothing is waited for.
import { AI_LOG_RETENTION_DAYS, aiLogDue, aiReady, purgeAiLog } from '../../platform/ai/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { lifecycleLock } from '../../platform/tenancy/lifecycle-lock.ts';
import { clearingStandingIn } from '../../platform/tenancy/suspension.ts';
import {
  enqueue,
  ranWithinADay,
  releaseForMovedOut,
  type WorkKind,
  type WorkRegistry,
} from '../../platform/work/index.ts';

export const AI_LOG_PURGE_KIND = 'conversation.ai_log_purge';
const DAY_MS = 86_400_000;
const SOON_MS = 60_000;
const DEDUPE_KEY = 'purge_ai_log';

const cutoffOf = (now: Date) => new Date(now.getTime() - AI_LOG_RETENTION_DAYS * DAY_MS);

/** Queues the day's purge when a row is due and none ran within a day. Answers whether it queued one. */
export async function ensureAiLogPurge(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const now = clock.now();
  if (!(await aiReady(tx))) return false;
  // under the lock: the deletion (step 5) takes it alone before it empties the work queue, so nothing is armed after that
  await lifecycleLock(tx, tx.tenantId, 'shared');
  const standing = await clearingStandingIn(tx);
  if (standing === 'closed') return false;
  const movedOut = standing === 'moved_out';
  if (movedOut) await releaseForMovedOut(tx, registry, AI_LOG_PURGE_KIND);
  const recent = await sql<{ ran: boolean }>`
    select ${ranWithinADay(AI_LOG_PURGE_KIND, now)} as ran`.execute(tx.db);
  if (recent.rows[0]?.ran || !(await aiLogDue(tx, cutoffOf(now)))) return false;
  await enqueue(tx, registry, clock, {
    kind: AI_LOG_PURGE_KIND,
    correlationId,
    dedupeKey: DEDUPE_KEY,
    runsWhenMovedOut: movedOut,
  });
  return true;
}

export function aiLogPurgeKind(deps: { clock: Clock; registry: () => WorkRegistry }): WorkKind {
  return {
    name: AI_LOG_PURGE_KIND,
    // housekeeping in the database, no vendor call
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a late run still deletes the same old rows' },
    // the AI log is not in an export (not-exported.ts): deleting old rows beside one is harmless
    pause: { maintenance: 'hold', suspended: 'run', movedOutByItem: true, besideExport: 'harmless' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const { correlationId } = await ctx.details();
      const now = deps.clock.now();
      const result = await ctx.inTenant(async (tx) => {
        await lifecycleLock(tx, ctx.item.tenantId, 'shared');
        const standing = await clearingStandingIn(tx);
        if (standing === 'closed' || standing === 'maintenance') return 'not_now' as const;
        if (!(await ctx.stillClaimedIn(tx))) return 'fenced' as const; // the pool records "fenced"
        if (!(await aiReady(tx))) {
          await ctx.completeIn(tx);
          return 'done' as const;
        }
        const r = await purgeAiLog(tx, cutoffOf(now));
        if (r.more)
          await enqueue(tx, deps.registry(), deps.clock, {
            kind: AI_LOG_PURGE_KIND,
            correlationId,
            dedupeKey: DEDUPE_KEY,
            notBefore: new Date(now.getTime() + SOON_MS),
            runsWhenMovedOut: standing === 'moved_out',
          });
        await ctx.completeIn(tx);
        return 'done' as const;
      });
      // the worker's next hourly check arms a fresh item, held until maintenance ends
      if (result === 'not_now') return { status: 'dropped', reason: 'tenant_paused' };
      return { status: 'done' };
    },
  };
}
