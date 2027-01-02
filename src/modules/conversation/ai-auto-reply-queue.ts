// The queueing half of the AI's automatic reply (M15-IX group C; see ai-auto-reply.ts for the rules). Apart from the kind so the
// message command can queue it without importing the gateway.

import { aiReady, readAutoReplySwitch } from '../../platform/ai/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { enqueue, type WorkRegistry } from '../../platform/work/index.ts';

interface QueueCtx {
  tx: TenantTx;
  clock: Clock;
  registry: WorkRegistry;
  actor: { correlationId: string };
}

export const AI_AUTO_REPLY_KIND = 'conversation.ai_auto_reply';

/** Whether this process can queue the reply (the API and the worker register it; a narrow test registry may not). */
export const aiAutoReplyRegistered = (registry: WorkRegistry): boolean =>
  registry.all().some((k) => k.name === AI_AUTO_REPLY_KIND);

/**
 * The ordering key: one reply at a time per chat, in its own space (the work queue's ordering keys are shared by every kind, and
 * the automatic sharing uses the bare chat id).
 */
export const aiReplyOrderingKey = (conversationId: string): string => `ai_reply:${conversationId}`;

/**
 * Queued in the transaction that records a customer's text message, when the business has AI and the automatic reply on and
 * the chat matches its rule (`unassigned`: nobody has it). Ids only in the item; one waiting item per chat (dedupe key). The
 * item reads every rule again when it runs (and right before it sends), so a switch turned off meanwhile sends nothing.
 */
export async function enqueueAiAutoReply(
  c: QueueCtx,
  chat: { id: string; assigneeMembershipId: string | null },
): Promise<void> {
  if (!aiAutoReplyRegistered(c.registry) || !(await aiReady(c.tx))) return;
  const s = await readAutoReplySwitch(c.tx);
  if (!s.on) return;
  if (s.when === 'unassigned' && chat.assigneeMembershipId !== null) return;
  await enqueue(c.tx, c.registry, c.clock, {
    kind: AI_AUTO_REPLY_KIND,
    correlationId: c.actor.correlationId,
    refType: 'conversation',
    refId: chat.id,
    orderingKey: aiReplyOrderingKey(chat.id),
    dedupeKey: chat.id,
  });
}
