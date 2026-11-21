// The delivery state of staff replies (M4-08 fix pass, item 3): the published read over `inbound.message_attempt` that
// the conversation module uses, so no module reads the send path's table itself. Ids and status codes only; the
// provider's message id and the recipient hash are never read here.
//
// The state a reader sees (`DeliveryStatus`):
//   queued    the attempt is waiting for its call (`queued`, or `pending` while the call is being made);
//   accepted  the provider took it;
//   sent, delivered, read   the provider's delivery events (they never move backwards, see `mergeStatus`);
//   failed    refused, failed on delivery, or expired (status `failed`, error code `expired`, set by the send sweep).
// `outcome_unknown` (the call may have reached the patient) has no delivery state: it is not "failed", because a
// failed reply asks staff to answer again and the patient would get the message twice. The send path raises its own
// alert for it.
import { type RawBuilder, sql, type TenantTx } from '../db/index.ts';
import type { MessageAttemptStatus } from '../db/schema.ts';
import { isUuid } from '../ids.ts';

export type DeliveryStatus = 'queued' | 'accepted' | 'sent' | 'delivered' | 'read' | 'failed';

const STATE: Readonly<Record<MessageAttemptStatus, DeliveryStatus | undefined>> = {
  queued: 'queued',
  pending: 'queued',
  accepted: 'accepted',
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed',
  outcome_unknown: undefined,
};

/** The delivery state of each attempt (one query for a page); an unknown id or an unknown outcome is absent. */
export async function deliveryStatusesOf(
  tx: TenantTx,
  attemptIds: readonly string[],
): Promise<Map<string, DeliveryStatus>> {
  const ids = [...new Set(attemptIds.filter(isUuid))];
  const out = new Map<string, DeliveryStatus>();
  if (ids.length === 0) return out;
  const rows = await tx.db
    .selectFrom('inbound.message_attempt')
    .select(['id', 'status'])
    .where('id', 'in', ids)
    .execute();
  for (const r of rows) {
    const s = STATE[r.status];
    if (s !== undefined) out.set(r.id, s);
  }
  return out;
}

/**
 * A SQL condition for a list filter: the attempt named by `attemptIdColumn` (a column reference such as
 * `l.attempt_id`) ended `failed` (refused, failed on delivery or expired). Read under the caller's RLS.
 */
export function attemptFailedSql(attemptIdColumn: string): RawBuilder<boolean> {
  return sql<boolean>`exists (select 1 from inbound.message_attempt a
    where a.id = ${sql.ref(attemptIdColumn)} and a.status = 'failed')`;
}
