// Inbox processing (PADR-045, 049): the webhook route only STORES; processing is a work item enqueued in the same
// transaction. While the tenant is suspended or in maintenance the item is held (the retry clock stops) and it
// runs when the pause ends, so a paused tenant's notifications are accepted, never lost and never processed early.
// For now processing marks the entry processed; creating the lead or message record arrives with M1/M11.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';

export const INBOUND_PROCESS_KIND = 'inbound.process_inbox';

/** Call in the same transaction that stored the entry (skip it for a duplicate). */
export async function enqueueInboxProcessing(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  inboxId: string,
  correlationId: string,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: INBOUND_PROCESS_KIND,
    correlationId,
    refType: 'inbox_entry',
    refId: inboxId,
    dedupeKey: inboxId,
  });
}

export function inboundProcessKind(clock: Clock): WorkKind {
  return {
    name: INBOUND_PROCESS_KIND,
    pool: 'b',
    priority: 1,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a stored notification must be processed however late' },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 20_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: async (ctx) => {
      const details = await ctx.details();
      if (details.refType !== 'inbox_entry' || !details.refId)
        return { status: 'dead', errorCode: 'bad_work_item' };
      const id = details.refId;
      return ctx.inTenant(async (tx) => {
        const r = await tx.db
          .updateTable('inbound.inbox')
          .set({ processed: true, processed_at: clock.now() })
          .where('id', '=', id)
          .where('processed', '=', false)
          .returning('id')
          .executeTakeFirst();
        if (!r) {
          // "record not found" is an error, not "nothing to do" (PADR-019); already processed is fine
          const exists = await tx.db
            .selectFrom('inbound.inbox')
            .select('id')
            .where('id', '=', id)
            .executeTakeFirst();
          if (!exists) return { status: 'dead' as const, errorCode: 'inbox_entry_missing' };
        }
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}
