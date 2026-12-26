// The holding reply (PADR-098, PADR-031; M11-07): while a tenant is suspended nobody reads its inbox, so a patient who
// writes gets ONE fixed answer per conversation per 24 hours, inside the service window, naming the clinic's own phone:
// "This number is not being monitored right now. Please call the clinic on <phone>." No clinic phone set: no reply.
// It goes through the one send path as a `reply` (it runs while suspended) and is recorded on the staff thread like a
// staff reply (through the identity port), in the processing transaction. The words come from the locale component in
// the Location's language. Nothing here logs: the caller gets a code and logs it (ids only).
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { getLocationLocale, patientText } from '../locale/index.ts';
import type { ContactRef } from '../messaging/types.ts';
import { saidStopAnywhere } from './index.ts';
import type { InboundIdentityPort } from './port.ts';

export const HOLDING_REPLY_EVERY_MS = 24 * 60 * 60 * 1000;

/** The part of the one send path the holding reply uses (structurally the send path's own `requestSend`). */
export interface HoldingReplySender {
  requestSend(
    tx: TenantTx,
    req: {
      category: 'reply';
      locationId: string;
      connectionId: string;
      senderKey: string;
      to: ContactRef;
      content: { kind: 'text'; body: string };
      correlationId: string;
    },
  ): Promise<{ ok: true; attemptId: string } | { ok: false; code: string }>;
}

/**
 * The fixed words in the Location's language, through the locale component (`patientText`), with the clinic's phone in
 * international form.
 */
export function holdingReplyText(clinicPhone: string, formatLocale?: string): string {
  return patientText('inbound.holding_reply', formatLocale, { clinicPhone });
}

export type HoldingReplyResult =
  | 'sent'
  | 'no_clinic_phone'
  | 'window_closed'
  | 'recently_sent'
  | 'no_location'
  | 'not_wired'
  | 'refused'
  /** M16-08f (the audit): the message was a STOP, or the sender said STOP to a number of this business: no answer */
  | 'opted_out';

class Refused extends Error {}

/**
 * Queue the holding reply for this platform conversation row (locked by the caller's upsert in this transaction) when
 * it is due. `holding_reply_at` is set only when the reply was queued, so a refusal is looked at again next message.
 */
export async function maybeHoldingReply(
  tx: TenantTx,
  a: {
    clock: Clock;
    clinicPhone: string | null;
    rowId: string;
    conversationId: string;
    connectionId: string;
    senderKey: string;
    sender: ContactRef;
    windowExpiresAt: Date;
    correlationId: string;
    registry: Parameters<InboundIdentityPort['resolveThread']>[0]['registry'];
    port: InboundIdentityPort;
    send: HoldingReplySender | undefined;
    /** the message itself was the STOP keyword (whatever the dated consent record made of it) */
    stopKeyword?: boolean;
  },
): Promise<HoldingReplyResult> {
  // a STOP is never answered with an automatic message, nor is anyone who said STOP to any number of this business (the
  // same reading as an automated message without a booking, `saidStopAnywhere`)
  if (a.stopKeyword === true || (await saidStopAnywhere(tx, a.senderKey))) return 'opted_out';
  if (a.clinicPhone === null) return 'no_clinic_phone';
  const now = a.clock.now();
  if (now.getTime() >= a.windowExpiresAt.getTime()) return 'window_closed';
  if (a.send === undefined || a.port.recordSystemReply === undefined) return 'not_wired';
  const row = await tx.db
    .selectFrom('inbound.whatsapp_conversation')
    .select('holding_reply_at')
    .where('id', '=', a.rowId)
    .executeTakeFirst();
  const last = row?.holding_reply_at ?? null;
  if (last !== null && now.getTime() - new Date(last).getTime() < HOLDING_REPLY_EVERY_MS)
    return 'recently_sent';
  // the send path takes the connection from a Location: one this connection sends for (the reply leaves from the
  // number the patient wrote to, `connectionId` below makes sure of it)
  const loc = await tx.db
    .selectFrom('inbound.connection_location')
    .select('location_id')
    .where('connection_id', '=', a.connectionId)
    .orderBy('location_id')
    .executeTakeFirst();
  if (!loc) return 'no_location';
  const send = a.send;
  const locale = await getLocationLocale(tx.db, loc.location_id);
  const body = holdingReplyText(a.clinicPhone, locale?.settings.formatLocale);
  try {
    await a.port.recordSystemReply({
      tx,
      registry: a.registry,
      correlationId: a.correlationId,
      conversationId: a.conversationId,
      body,
      sentAt: now,
      send: async () => {
        const sent = await send.requestSend(tx, {
          category: 'reply',
          locationId: loc.location_id,
          connectionId: a.connectionId,
          senderKey: a.senderKey,
          to: a.sender,
          content: { kind: 'text', body },
          correlationId: a.correlationId,
        });
        // a refusal writes nothing (the send path checks before it writes), so the transaction stays usable
        if (!sent.ok) throw new Refused();
        return sent.attemptId;
      },
    });
  } catch (e) {
    if (e instanceof Refused) return 'refused';
    throw e;
  }
  await tx.db
    .updateTable('inbound.whatsapp_conversation')
    .set({ holding_reply_at: now })
    .where('id', '=', a.rowId)
    .execute();
  return 'sent';
}
