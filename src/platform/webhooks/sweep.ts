// Removes the webhook signing keys whose time is over (M12-12b): a key made for an endpoint that was never saved (after an
// hour), a replaced key (after 24 hours) and the keys of a deleted endpoint (at once). One rule: the secret first, then the
// row that names it. A crash in between leaves a row whose secret is gone, and the next run deletes it; there is never a
// secret without a row. Before the store is touched the row is claimed: `retire_at` goes far into the past, in its own committed
// step. That step waits for a write that is binding the key right now and then leaves a key that became current alone; a
// claimed key can never be bound. Signing ignores a key from `retire_at` on, swept or not.
//
//  * An item is queued with each of these changes. The worker's hourly pass arms one when a key is due and no run took it.
//  * Maintenance: waits (a restore or a move may be running). Suspended and offboarding: runs.
//  * Logs and the work item hold ids and codes only, never a reference.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Logger, MetricsRegistry } from '../log/index.ts';
import { SecretError, type SecretRef, type SecretStore } from '../secrets/index.ts';
import { enqueue, ranWithinADay, type WorkKind, type WorkRegistry } from '../work/index.ts';

export const WEBHOOK_KEY_SWEEP_KIND = 'platform.webhook_key_sweep';
const BATCH = 50;

export interface WebhookKeySweepAlert {
  deadLettered(info: { tenantId: string; workItemId: string; errorCode: string }): void;
}

export function webhookKeySweepAlert(logger: Logger, metrics: MetricsRegistry): WebhookKeySweepAlert {
  const dead = metrics.counter('webhook_key_sweep_dead_letter_total');
  return {
    deadLettered({ tenantId, workItemId, errorCode }) {
      dead.inc();
      logger.with({ tenantId, correlationId: workItemId }).error('webhook.key_sweep_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        error_code: errorCode,
      });
    },
  };
}

/** The worker's hourly call for each runnable tenant. Arms a run when a key is due; answers whether it did. */
export async function ensureWebhookKeySweep(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const now = clock.now();
  const due = await sql<{ due: boolean }>`
    select exists (select 1 from platform.webhook_key where retire_at <= ${now})
       and not ${ranWithinADay(WEBHOOK_KEY_SWEEP_KIND, now)} as due`.execute(tx.db);
  if (!due.rows[0]?.due) return false;
  await enqueue(tx, registry, clock, { kind: WEBHOOK_KEY_SWEEP_KIND, correlationId });
  return true;
}

/** Set by the claim: a time no reservation can come back from. */
const CLAIMED = new Date(0);

/** Takes a due key for removal, for good; false when it is no longer due (it was bound meanwhile) or already gone. */
async function claimDueKey(tx: TenantTx, id: string, now: Date): Promise<boolean> {
  const r = await tx.db
    .updateTable('platform.webhook_key')
    .set({ retire_at: CLAIMED })
    .where('id', '=', id)
    .where('retire_at', '<=', now)
    .executeTakeFirst();
  return r.numUpdatedRows === 1n;
}

/** Removes one key that nobody can use any more (claimed by the sweep, or its tenant is being deleted): its secret (one that is not there is fine), then its row. */
export async function removeWebhookKey(
  secrets: SecretStore,
  key: { id: string; secret_ref: string },
  inTenant: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  tenantId: string,
): Promise<void> {
  // only "not there" lets the row go: a secret of another deployment or business throws its code and the row stays
  try {
    await secrets.remove(key.secret_ref as SecretRef, tenantId);
  } catch (e) {
    if (!(e instanceof SecretError && e.code === 'not_found')) throw e;
  }
  await inTenant((tx) => tx.db.deleteFrom('platform.webhook_key').where('id', '=', key.id).execute());
}

/** The process that runs the kind passes the secret store; the API only queues it. */
export function registerWebhookKeySweep(
  registry: WorkRegistry,
  deps: { clock: Clock; secrets?: SecretStore | undefined; alert?: WebhookKeySweepAlert | undefined },
): void {
  const kind: WorkKind = {
    name: WEBHOOK_KEY_SWEEP_KIND,
    // housekeeping; the only outside call is the secret store
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a key that is over must go, however late the run is' },
    // beside an export harmless: no export holds a signing key (export/not-exported.ts)
    pause: { maintenance: 'hold', suspended: 'run', offboarding: 'run', besideExport: 'harmless' },
    retry: { maxAttempts: 12, baseDelayMs: 10_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    onDeadLetter: (item, errorCode) =>
      deps.alert?.deadLettered({ tenantId: item.tenantId, workItemId: item.id, errorCode }),
    handler: async (ctx) => {
      const now = deps.clock.now();
      const due = await ctx.inTenant((tx) =>
        tx.db
          .selectFrom('platform.webhook_key')
          .select(['id', 'secret_ref'])
          .where('retire_at', '<=', now)
          .orderBy('retire_at')
          .limit(BATCH)
          .execute(),
      );
      if (due.length > 0 && !deps.secrets) return { status: 'retry', errorCode: 'secret_store_missing' };
      let failed = false;
      for (const key of due) {
        try {
          if (await ctx.inTenant((tx) => claimDueKey(tx, key.id, now)))
            await removeWebhookKey(deps.secrets as SecretStore, key, ctx.inTenant, ctx.item.tenantId);
        } catch {
          failed = true; // the others still go; its row stays, so nothing is lost
        }
      }
      if (failed) return { status: 'retry', errorCode: 'secret_remove_failed' };
      const { correlationId } = await ctx.details();
      await ctx.inTenant(async (tx) => {
        if (due.length === BATCH)
          await enqueue(tx, registry, deps.clock, { kind: WEBHOOK_KEY_SWEEP_KIND, correlationId });
        await ctx.completeIn(tx);
      });
      return { status: 'done' };
    },
  };
  registry.register(kind);
}
