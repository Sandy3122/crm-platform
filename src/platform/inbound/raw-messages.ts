// Raw incoming WhatsApp messages (M12-21; PADR-012, 029, 042). The webhook stores the whole body (number, name, text) in
// `inbound.inbox`; this file is the one place that blanks it. Two callers: the erasure of a person (at once, for the
// senders that were theirs alone) and the 30-day clearing (raw-purge.ts).
//
// Blanking puts the fixed value `{"erased": true}` in the payload and marks the entry processed. A database trigger
// refuses any other new value. The row stays, so a repeated webhook is still recognised by its message id.
//
// The sender lock (transaction-scoped, per tenant and sender) keeps an erasure and a message of the same sender apart:
// storing a message, processing it and requesting a send take it SHARED; the erasure takes it alone, before it locks the
// Contact. So a message is either there when the erasure looks (and is blanked) or handled after it has committed.
// A caller of the send path may already hold a Contact or other rows (a workflow step, several steps in one transaction).
// It must never WAIT for a sender while it holds them, so `requestSend` only tries the lock (`tryLockSender`) and its
// caller retries; a path that locks the Contact itself takes `lockSender` first (the staff reply does).
// Latent: the direct Meta WhatsApp route (routes/webhooks.ts, system `whatsapp`) is connected only in tests, and its
// entries are not processed. It must take the sender lock before it stores a message BEFORE it is ever enabled.
// Nothing here logs; a sender key is a phone number.
import { createHash } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { normalizePhone } from '../locale/index.ts';
import { type GallaboxMediaRef, gallaboxMediaOf } from '../messaging/gallabox-inbound.ts';
import type { InboundEvent } from '../messaging/inbound.ts';
import type { ContactRef } from '../messaging/types.ts';

/** The only value a stored message can be replaced by (the trigger of the M12-21 migration holds the same text). */
export const ERASED_PAYLOAD = '{"erased": true}';
/** The condition of the partial index `inbox_raw_message`, word for word, so the index serves it. */
export const STILL_RAW = sql<boolean>`system in ('gallabox', 'whatsapp') and payload <> '{"erased": true}'::jsonb`;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const isErasedPayload = (payload: unknown): boolean => isObj(payload) && payload.erased === true;

/** The key of a sender: the digits of a phone (no "+"), or the provider's user id exactly. */
export function senderOf(
  event: Extract<InboundEvent, { kind: 'message_received' }>,
): { ref: ContactRef; key: string } | undefined {
  if (event.from?.kind === 'phone') return { ref: event.from, key: event.from.digits };
  if (event.providerUserId !== undefined)
    return { ref: { kind: 'provider_user', id: event.providerUserId }, key: event.providerUserId };
  return undefined;
}

/** A sender's digits as a contact point stores them (E.164). */
export const phoneOfKey = (digits: string): string => normalizePhone(`+${digits}`, '')?.e164 ?? `+${digits}`;

/** A 64-bit number made here, so the phone itself is not sent to the database for the lock. */
const lockKey = (tx: TenantTx, key: string): string =>
  createHash('sha256')
    .update(`wa-sender:${tx.tenantId}:${key.replace(/^\+/, '')}`)
    .digest()
    .readBigInt64BE(0)
    .toString();

/** Shared: messages of one sender never wait for each other, only for an erasure of that sender. */
export async function lockSender(tx: TenantTx, key: string): Promise<void> {
  await sql`select pg_advisory_xact_lock_shared(${lockKey(tx, key)}::bigint)`.execute(tx.db);
}

/** `lockSender` without waiting: false while an erasure of this sender runs. Always true when this transaction has it. */
export async function tryLockSender(tx: TenantTx, key: string): Promise<boolean> {
  const r = await sql<{ ok: boolean }>`
    select pg_try_advisory_xact_lock_shared(${lockKey(tx, key)}::bigint) as ok`.execute(tx.db);
  return r.rows[0]?.ok === true;
}

/** The erasure's lock on each sender, in one fixed order. Taken BEFORE the Contact is locked (processing locks after). */
export async function lockSendersAlone(tx: TenantTx, keys: readonly string[]): Promise<void> {
  for (const k of [...new Set(keys)].sort())
    await sql`select pg_advisory_xact_lock(${lockKey(tx, k)}::bigint)`.execute(tx.db);
}

/** The same without waiting: false when a message of one of them is being handled right now. */
export async function tryLockSendersAlone(tx: TenantTx, keys: readonly string[]): Promise<boolean> {
  for (const k of [...new Set(keys)].sort()) {
    const r = await sql<{ ok: boolean }>`
      select pg_try_advisory_xact_lock(${lockKey(tx, k)}::bigint) as ok`.execute(tx.db);
    if (!r.rows[0]?.ok) return false;
  }
  return true;
}

/** Blank these entries (WhatsApp ones only, those already blank are left alone). Returns how many. */
export async function blankRawMessages(tx: TenantTx, clock: Clock, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const r = await sql`
    update inbound.inbox
       set payload = ${ERASED_PAYLOAD}::jsonb, processed = true,
           processed_at = coalesce(processed_at, ${clock.now()})
     where id = any(${[...ids]}::uuid[]) and ${STILL_RAW}`.execute(tx.db);
  return Number(r.numAffectedRows ?? 0n);
}

/**
 * Blank every raw message these senders wrote (and delivery notices addressed to them), processed or not. Only the
 * fields that name the sender are compared: a number somebody else mentions in their own text is not this person's
 * message (the 30-day clearing removes it).
 */
export async function blankMessagesOfSenders(
  tx: TenantTx,
  clock: Clock,
  keys: readonly string[],
): Promise<number> {
  const k = [...new Set(keys)];
  if (k.length === 0) return 0;
  const rows = await sql<{ id: string }>`
    select id from inbound.inbox
     where ${STILL_RAW}
       and exists (
         select 1
           from unnest(array[payload #>> '{whatsapp,from}', payload ->> 'from', payload ->> 'recipient_id']) as s(v)
          where s.v = any(${k}::text[]) or regexp_replace(s.v, '[+ ().-]', '', 'g') = any(${k}::text[]))
     order by id
       for update`.execute(tx.db);
  return blankRawMessages(
    tx,
    clock,
    rows.rows.map((r) => r.id),
  );
}

/**
 * M15-S111: the media link of a stored Gallabox message, found by the provider's message id (the entry's vendor event id), read
 * at the moment the media work fetches it (the link stays in the raw entry and is never copied). Undefined for an unknown id,
 * a blanked entry (erasure, 30-day clearing) or a message without media.
 */
export async function rawMediaOf(
  tx: TenantTx,
  providerMessageId: string,
): Promise<GallaboxMediaRef | undefined> {
  const r = await tx.db
    .selectFrom('inbound.inbox')
    .select(['payload'])
    .where('system', '=', 'gallabox')
    .where('vendor_event_id', '=', providerMessageId)
    .executeTakeFirst();
  if (!r || isErasedPayload(r.payload)) return undefined;
  return gallaboxMediaOf(r.payload);
}
