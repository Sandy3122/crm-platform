// The queueing half of the automatic sharing of new chats (M15-IX group A, IX-2; see auto-assign.ts for the rules). Apart from
// auto-assign.ts so the message command can queue it without importing the work kind.
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { enqueue, type WorkRegistry } from '../../platform/work/index.ts';
import { inboxReady } from './ready.ts';

/** The part of a command's context the queueing needs (a ConversationCtx is one; no import of commands.ts, which calls this). */
interface QueueCtx {
  tx: TenantTx;
  clock: Clock;
  registry: WorkRegistry;
  actor: { correlationId: string };
}

export const AUTO_ASSIGN_KIND = 'conversation.auto_assign';

/** Whether this process can queue the sharing (the API and the worker register it; a narrow test registry may not). */
export const autoAssignRegistered = (registry: WorkRegistry): boolean =>
  registry.all().some((k) => k.name === AUTO_ASSIGN_KIND);

/**
 * Queued in the transaction that records a new thread's first inbound message, when its Location has a round-robin rule and
 * nobody has the thread yet (the item checks both again when it runs). Ids only; one item per thread (dedupe and ordering key).
 */
export async function enqueueAutoAssign(
  c: QueueCtx,
  conversationId: string,
  locationId: string,
): Promise<void> {
  if (!autoAssignRegistered(c.registry) || !(await inboxReady(c.tx))) return;
  const rule = await c.tx.db
    .selectFrom('conversation.auto_assign_rule')
    .select('mode')
    .where('location_id', '=', locationId)
    .executeTakeFirst();
  if (rule?.mode !== 'round_robin') return;
  await enqueue(c.tx, c.registry, c.clock, {
    kind: AUTO_ASSIGN_KIND,
    correlationId: c.actor.correlationId,
    refType: 'conversation',
    refId: conversationId,
    orderingKey: conversationId,
    dedupeKey: conversationId,
  });
}
