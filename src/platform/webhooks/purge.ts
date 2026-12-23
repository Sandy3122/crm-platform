// The daily purge of the webhooks (M12-14): deliveries go with the feed window of 30 days, and a deleted endpoint's row goes when
// nothing hangs on it any more.
//
//  * Finished deliveries only. One that still waits is ended first, by a sender: `dropped` when its change has left the feed, and the
//    administrators are told (outcome.ts). Then it is finished, and goes with the next run.
//  * Deliveries first, then endpoints: the foreign key holds an endpoint that still has a delivery. One that still has a key stays until
//    the key sweep has removed the secret and the row that names it; nothing is armed for it before that, and the hourly check finds it afterwards.
//  * One run per tenant and day, armed by the worker's hourly check when something is due; a full batch comes back a minute later.
//  * Suspended: runs. Maintenance: waits, as the purge of the feed.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { FEED_RETENTION_DAYS } from '../feed/index.ts';
import { enqueue, ranWithinADay, type WorkKind, type WorkRegistry } from '../work/index.ts';
import type { WebhookDeliveryAlert } from './alert.ts';

export const WEBHOOK_PURGE_KIND = 'platform.webhook_purge';
export const WEBHOOK_PURGE_BATCH = 5_000;
const SOON_MS = 60_000;
const DEDUPE_KEY = 'webhook_purge';

const cutoffOf = (now: Date): Date => new Date(now.getTime() - FEED_RETENTION_DAYS * 86_400_000);
const FINISHED = sql`('delivered', 'dead', 'dropped')`;

/** Deleted endpoints (`e`) that nothing names any more, 30 days after they were deleted. */
const overAndEmpty = (before: Date) => sql<boolean>`
  e.deleted_at < ${before}
  and not exists (select 1 from platform.webhook_key k where k.tenant_id = e.tenant_id and k.endpoint_id = e.id)
  and not exists (select 1 from platform.webhook_delivery d where d.tenant_id = e.tenant_id and d.endpoint_id = e.id)`;

export async function purgeWebhooks(
  tx: TenantTx,
  before: Date,
  batch = WEBHOOK_PURGE_BATCH,
): Promise<{ deliveries: number; endpoints: number; more: boolean }> {
  // the state is asked twice: a replay can take a row between the choice and the deletion
  const gone = await sql`
    delete from platform.webhook_delivery
     where state in ${FINISHED}
       and id in (select id from platform.webhook_delivery
                   where created_at < ${before} and state in ${FINISHED} order by created_at limit ${batch})`.execute(
    tx.db,
  );
  const deliveries = Number(gone.numAffectedRows ?? 0n);
  // its subscriptions went when it was deleted
  const ended = await sql`delete from platform.webhook_endpoint e where ${overAndEmpty(before)}`.execute(
    tx.db,
  );
  return { deliveries, endpoints: Number(ended.numAffectedRows ?? 0n), more: deliveries === batch };
}

/** The worker's hourly call for each runnable tenant. Arms a run when one is due; answers whether it did. */
export async function ensureWebhookPurge(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const now = clock.now();
  const before = cutoffOf(now);
  const due = await sql<{ due: boolean }>`
    select (exists (select 1 from platform.webhook_delivery where created_at < ${before} and state in ${FINISHED})
            or exists (select 1 from platform.webhook_endpoint e where ${overAndEmpty(before)}))
       and not ${ranWithinADay(WEBHOOK_PURGE_KIND, now)} as due`.execute(tx.db);
  if (!due.rows[0]?.due) return false;
  await enqueue(tx, registry, clock, { kind: WEBHOOK_PURGE_KIND, correlationId, dedupeKey: DEDUPE_KEY });
  return true;
}

export function webhookPurgeKind(deps: {
  clock: Clock;
  registry: () => WorkRegistry;
  alert?: WebhookDeliveryAlert | undefined;
}): WorkKind {
  return {
    name: WEBHOOK_PURGE_KIND,
    pool: 'b', // the database only
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a late run still deletes the same rows' },
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    onDeadLetter: (item, errorCode) =>
      deps.alert?.purgeDied({ tenantId: item.tenantId, workItemId: item.id, errorCode }),
    handler: async (ctx) => {
      const { correlationId } = await ctx.details();
      const now = deps.clock.now();
      const count = await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return 0; // the pool records "fenced"
        const r = await purgeWebhooks(tx, cutoffOf(now));
        if (r.more)
          await enqueue(tx, deps.registry(), deps.clock, {
            kind: WEBHOOK_PURGE_KIND,
            correlationId,
            dedupeKey: DEDUPE_KEY,
            notBefore: new Date(now.getTime() + SOON_MS),
          });
        await ctx.completeIn(tx);
        return r.deliveries + r.endpoints;
      });
      // after the commit: a rolled-back or fenced run says nothing
      if (count > 0) deps.alert?.purged({ tenantId: ctx.item.tenantId, workItemId: ctx.item.id, count });
      return { status: 'done' };
    },
  };
}
