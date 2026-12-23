// What became of a message we sent (delivered, read, failed), told by the provider (M12-02d). In a clinic at work it is applied at once.
// In maintenance nothing of the clinic may change: an export may be read just then, and after a move the old clinic never works again, so
// a staff Task made there would be seen by nobody. The notice is then kept as an inbox entry, and `inbound.process`, which maintenance
// holds, applies it once when the maintenance ends. In a move the step `set-up-reminders` shows the failed ones (old-clinic.ts).
//
// The entry holds ids, a status word, the provider's numeric codes and a time: no number, no name, no text.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { SendPath } from '../messaging/send.ts';
import { hasMessagingChecks, scheduleReconcile } from '../messaging/templates.ts';
import { MESSAGE_STATUSES, type MessageStatus } from '../messaging/types.ts';
import type { WorkRegistry } from '../work/index.ts';
import { DELIVERY_NOTICE } from './event-types.ts';
import { storeInboxEntry } from './index.ts';

export type DeliveryPort = Pick<SendPath, 'applyDeliveryStatus'>;

export interface DeliveryNotice {
  attemptId: string;
  connectionId: string;
  providerMessageId: string;
  status: MessageStatus;
  failureCodes: readonly number[];
  at: Date;
}
interface Deps {
  registry: WorkRegistry;
  clock: Clock;
}

/** Applies it through the one send path (never backwards), and has a failure read back from the provider at once. */
export async function applyDeliveryNotice(
  tx: TenantTx,
  { registry, clock }: Deps,
  delivery: DeliveryPort,
  n: DeliveryNotice,
  correlationId: string,
): Promise<void> {
  await delivery.applyDeliveryStatus(tx, {
    providerMessageId: n.providerMessageId,
    status: n.status,
    failureCodes: n.failureCodes,
    at: n.at,
    attempt: { id: n.attemptId, connectionId: n.connectionId },
  });
  if (n.status === 'failed' && hasMessagingChecks(registry))
    await scheduleReconcile(tx, registry, clock, n.connectionId, correlationId, clock.now());
}

/** Keeps it until the maintenance ends (the caller queues a new entry). The same status of the same message told twice is one entry. */
export async function holdDeliveryNotice(
  tx: TenantTx,
  clock: Clock,
  routeId: string,
  n: DeliveryNotice,
): Promise<{ id: string; duplicate: boolean }> {
  return storeInboxEntry(tx, {
    routeId,
    system: 'gallabox',
    vendorEventId: `delivery:${n.attemptId}:${n.status}`,
    eventType: DELIVERY_NOTICE,
    payload: {
      delivery_notice: {
        attempt_id: n.attemptId,
        connection_id: n.connectionId,
        provider_message_id: n.providerMessageId,
        status: n.status,
        failure_codes: n.failureCodes,
        at: n.at.toISOString(),
      },
    },
    receivedAt: clock.now(),
  });
}

/** The notice a stored entry holds; undefined: it cannot be read. */
export function readDeliveryNotice(payload: unknown): DeliveryNotice | undefined {
  const n = (payload as { delivery_notice?: Record<string, unknown> } | null)?.delivery_notice;
  const at = new Date(String(n?.at));
  if (
    typeof n?.attempt_id !== 'string' ||
    typeof n.connection_id !== 'string' ||
    typeof n.provider_message_id !== 'string' ||
    !(MESSAGE_STATUSES as readonly unknown[]).includes(n.status) ||
    Number.isNaN(at.getTime())
  )
    return undefined;
  return {
    attemptId: n.attempt_id,
    connectionId: n.connection_id,
    providerMessageId: n.provider_message_id,
    status: n.status as MessageStatus,
    failureCodes: Array.isArray(n.failure_codes)
      ? n.failure_codes.filter((c): c is number => Number.isInteger(c))
      : [],
    at,
  };
}
