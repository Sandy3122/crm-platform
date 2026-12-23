// What the old clinic of a move still holds that must reach the new one before a reminder may go out (M12-02c): messages nobody
// processed, the notice that a message to a patient failed (M12-02d), and a STOP that came after the export. Read in
// the old clinic's own transaction; nothing here is logged or printed but ids.
import { sql, type TenantTx } from '../db/index.ts';
import { parseGallaboxInbound } from '../messaging/gallabox-inbound.ts';
import { MESSAGE_STATUSES, type MessageStatus, mergeStatus } from '../messaging/types.ts';
import { type DeliveryNotice, readDeliveryNotice } from './delivery-notice.ts';
import { DELIVERY_NOTICE } from './event-types.ts';
import { phoneOfKey, STILL_RAW, senderOf } from './raw-messages.ts';

export interface WaitingMessage {
  /** the inbox id */
  id: string;
  /** the sender's number (E.164); null when it cannot be tied to a number */
  phone: string | null;
  /** set: no message of a patient but the notice that OUR message failed, and the visit it was about */
  failed?: { bookingId: string | null };
}

/**
 * WhatsApp messages the transaction's tenant received and never processed. A delivery notice is none, except the one that a promised
 * message (not marketing) failed: in a clinic at work it makes a Task.
 */
export async function waitingMessages(tx: TenantTx): Promise<WaitingMessage[]> {
  const r = await sql<{ id: string; event_type: string; payload: unknown }>`
    select id, event_type, payload from inbound.inbox
     where not processed and event_type <> 'history' and ${STILL_RAW}
     order by received_at, id`.execute(tx.db);
  const attempts = await attemptsOf(
    tx,
    r.rows.flatMap((x) => (x.event_type === DELIVERY_NOTICE ? [readDeliveryNotice(x.payload)] : [])),
  );
  return r.rows.flatMap(({ id, event_type, payload }) => {
    if (event_type === DELIVERY_NOTICE) {
      const n = readDeliveryNotice(payload);
      if (!n) return [{ id, phone: null }]; // it cannot be read: a person looks at it
      const a = n.status === 'failed' ? attempts.get(n.attemptId) : undefined;
      return a?.untold ? [{ id, phone: null, failed: { bookingId: a.bookingId } }] : [];
    }
    const event = parseGallaboxInbound(payload);
    if (event.kind === 'message_status' || event.kind === 'template_status') return [];
    const sender = event.kind === 'message_received' ? senderOf(event) : undefined;
    return [{ id, phone: sender?.ref.kind === 'phone' ? phoneOfKey(sender.key) : null }];
  });
}

/** The attempts these notices name; `untold`: applied, the notice would mark it failed and make the Task. */
async function attemptsOf(
  tx: TenantTx,
  notices: readonly (DeliveryNotice | undefined)[],
): Promise<Map<string, { bookingId: string | null; untold: boolean }>> {
  const ids = [...new Set(notices.flatMap((n) => (n ? [n.attemptId] : [])))];
  if (ids.length === 0) return new Map();
  const rows = await tx.db
    .selectFrom('inbound.message_attempt')
    .select(['id', 'status', 'category', 'booking_id'])
    .where('id', 'in', ids)
    .execute();
  return new Map(
    rows.map((a) => {
      const now: MessageStatus = (MESSAGE_STATUSES as readonly string[]).includes(a.status)
        ? (a.status as MessageStatus)
        : 'accepted';
      const untold =
        a.category === 'transactional' && now !== 'failed' && mergeStatus(now, 'failed') === 'failed';
      return [a.id, { bookingId: a.booking_id, untold }];
    }),
  );
}

export interface StoppedThread {
  id: string;
  at: Date;
}

/** The WhatsApp threads whose sender said STOP. */
export async function stoppedThreads(tx: TenantTx): Promise<StoppedThread[]> {
  const r = await sql<{ id: string; at: Date | null }>`
    select id, coalesce(opted_out_at, updated_at) as at from inbound.whatsapp_conversation
     where opted_out order by id`.execute(tx.db);
  return r.rows.map((x) => ({ id: x.id, at: new Date(x.at ?? 0) }));
}

/** The same STOP on the same threads here (a move keeps their ids). Returns how many were new, and the threads that are not here. */
export async function takeOverStops(
  tx: TenantTx,
  now: Date,
  threads: readonly StoppedThread[],
): Promise<{ copied: number; unmatched: string[] }> {
  if (threads.length === 0) return { copied: 0, unmatched: [] };
  const rows = JSON.stringify(threads.map((t) => ({ id: t.id, opted_out_at: t.at })));
  const set = await sql`
    update inbound.whatsapp_conversation w
       set opted_out = true, opted_out_at = o.opted_out_at, updated_at = ${now}
      from jsonb_to_recordset(${rows}::jsonb) as o(id uuid, opted_out_at timestamptz)
     where w.id = o.id and not w.opted_out`.execute(tx.db);
  const gone = await sql<{ id: string }>`
    select o.id from jsonb_to_recordset(${rows}::jsonb) as o(id uuid)
     where not exists (select 1 from inbound.whatsapp_conversation w where w.id = o.id)
     order by o.id`.execute(tx.db);
  return { copied: Number(set.numAffectedRows ?? 0n), unmatched: gone.rows.map((x) => x.id) };
}
