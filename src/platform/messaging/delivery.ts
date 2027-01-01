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
  const out = new Map<string, DeliveryStatus>();
  for (const [id, d] of await deliveryOf(tx, attemptIds)) out.set(id, d.status);
  return out;
}

/**
 * M15-TPL-SEND: a delivery state with, for a failed attempt, why: our own code (`delivery_failed` when WhatsApp failed
 * it, `expired`, a refusal code...) and WhatsApp's first error code when the provider sent one (131047, 132000...).
 * Codes only: never the provider's text.
 */
export interface Delivery {
  status: DeliveryStatus;
  errorCode?: string;
  failureCode?: number;
}

export async function deliveryOf(
  tx: TenantTx,
  attemptIds: readonly string[],
): Promise<Map<string, Delivery>> {
  const ids = [...new Set(attemptIds.filter(isUuid))];
  const out = new Map<string, Delivery>();
  if (ids.length === 0) return out;
  const rows = await tx.db
    .selectFrom('inbound.message_attempt')
    .select(['id', 'status', 'error_code', 'failure_codes'])
    .where('id', 'in', ids)
    .execute();
  for (const r of rows) {
    const s = STATE[r.status];
    if (s === undefined) continue;
    if (s !== 'failed') {
      out.set(r.id, { status: s });
      continue;
    }
    const code = (r.failure_codes ?? []).find((n) => Number.isInteger(n) && n > 0);
    out.set(r.id, {
      status: s,
      ...(r.error_code ? { errorCode: r.error_code } : {}),
      ...(code !== undefined ? { failureCode: code } : {}),
    });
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
