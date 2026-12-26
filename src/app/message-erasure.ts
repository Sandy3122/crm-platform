// Erasing a person also clears their raw and queued WhatsApp messages (M12-21; PADR-012, 029, 042). The composition root's
// implementation of the Contact module's `MessageErasurePort`, and the one-time run for people erased before it existed.
//
// Whose messages: the senders that were the person's ALONE. A number another active Contact also uses keeps its messages
// (they may be the other person's); a queued message that names the erased Contact is ended even on such a number. A
// sender is the person's by one of their own phone numbers, or by a WhatsApp thread linked to them (which also covers a
// sender with no phone number, and a number written in a form the locale component reads differently).
// Counts and ids only leave this file; it logs nothing.
import { type ContactCtx, findContactsByPoint, type MessageErasurePort } from '../modules/contact/index.ts';
import { conversationIdsOfContacts, threadsOfOthers } from '../modules/conversation/index.ts';
import { audit } from '../platform/audit/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import { type Database, sql, type TenantTx } from '../platform/db/index.ts';
import { ProblemError } from '../platform/http/problems.ts';
import {
  blankMessagesOfSenders,
  blankRawMessages,
  lockSendersAlone,
  phoneOfKey,
  STILL_RAW,
  tryLockSendersAlone,
} from '../platform/inbound/raw-messages.ts';
import { emptyReferralsOfThreads } from '../platform/inbound/referral-purge.ts';
import { parseGallaboxTime } from '../platform/messaging/gallabox-inbound.ts';
import { endSendsOfErased } from '../platform/messaging/send.ts';
import {
  ErasureRefusedWithoutKey,
  erasedAmong,
  erasedValueAt,
  type FingerprintKeys,
  providerSenderValue,
  recordErasedProviderSenders,
} from '../platform/retention/index.ts';
import { deleteOutboxRows, outboxAttemptsTo } from './send-ports.ts';

interface OwnSenders {
  keys: string[];
  /** those of them that are provider user ids, not phones */
  providerIds: string[];
}

async function ownSenders(tx: TenantTx, contactIds: string[], ownPhones: string[]): Promise<OwnSenders> {
  const providerIds = new Set<string>();
  const keys = new Set(ownPhones.map((p) => p.replace(/\D/g, '')));
  const threads = await conversationIdsOfContacts(tx, contactIds);
  if (threads.length > 0) {
    const linked = await tx.db
      .selectFrom('inbound.whatsapp_conversation')
      .select(['contact_wa_id', 'sender_kind'])
      .where('conversation_id', 'in', threads)
      .execute();
    for (const l of linked) {
      if (l.sender_kind === 'phone') {
        const users = await findContactsByPoint(tx, { kind: 'phone', value: phoneOfKey(l.contact_wa_id) });
        if (users.some((id) => !contactIds.includes(id))) continue; // someone else who stays uses this number
      } else providerIds.add(l.contact_wa_id);
      keys.add(l.contact_wa_id);
    }
  }
  keys.delete('');
  return { keys: [...keys], providerIds: [...providerIds] };
}

/** `keys`: absent only without a fingerprint key (development); then the erasure of a sender without a phone is refused. */
export function createMessageErasure(keys: FingerprintKeys | undefined): MessageErasurePort {
  return {
    usedByOthers: async (tx, e) => {
      const digits = e.phones.map((p) => p.replace(/\D/g, ''));
      const rows = await tx.db
        .selectFrom('inbound.whatsapp_conversation')
        .select(['contact_wa_id', 'conversation_id'])
        .where('contact_wa_id', 'in', digits)
        .where('conversation_id', 'is not', null)
        .execute();
      const others = await threadsOfOthers(
        tx,
        rows.map((r) => r.conversation_id as string),
        e.contactIds,
      );
      return new Set(
        rows
          .filter((r) => others.has(r.conversation_id as string))
          .map((r) => e.phones[digits.indexOf(r.contact_wa_id)] as string),
      );
    },
    lock: async (tx, e) => lockSendersAlone(tx, (await ownSenders(tx, e.contactIds, e.ownPhones)).keys),
    clear: async (c: ContactCtx, e) => {
      const own = await ownSenders(c.tx, e.erasedIds, e.ownPhones);
      // M12-20-F2: a sender known only by a WhatsApp user id is remembered only with the key; without it the person could
      // write again and come back unseen, so the erasure is refused (and rolled back) as one with an own number is
      if (!keys && own.providerIds.length > 0) throw new ErasureRefusedWithoutKey();
      // a number that became theirs between `lock` and the Contact's lock: never waited for here (a message being
      // processed holds its sender and may want this Contact), so the request is simply made again
      if (!(await tryLockSendersAlone(c.tx, own.keys)))
        throw new ProblemError('request_in_progress', undefined, 1);
      const attempts = await outboxAttemptsTo(c.tx, {
        contactIds: e.erasedIds,
        pointIds: e.ownPointIds,
        keys: own.keys,
      });
      // lock order: the attempts, then (in the hooks) the Bookings; the send worker makes its staff Task in that order
      const stopped = await endSendsOfErased(c.tx, c.clock, attempts);
      await deleteOutboxRows(c.tx, attempts);
      if (keys) await recordErasedProviderSenders(c, keys, e.erasedIds[0] as string, own.providerIds);
      // M16-06a: the ad data of the first message on the sender rows linked to the erased threads, a shared number's too (the
      // threads are still theirs here: the hooks detach them later in this transaction)
      const referrals = await emptyReferralsOfThreads(
        c.tx,
        await conversationIdsOfContacts(c.tx, e.erasedIds),
      );
      if (referrals === 'busy') throw new ProblemError('request_in_progress', undefined, 1);
      return {
        raw_messages: await blankMessagesOfSenders(c.tx, c.clock, own.keys),
        queued_messages: stopped,
        ad_referrals: referrals,
      };
    },
  };
}

/** When this sender was last erased (the inbox processor's check of a message handled after the erasure). */
export const senderErasedAt =
  (keys: FingerprintKeys | undefined) =>
  (tx: TenantTx, sender: { kind: 'phone' | 'provider_user'; key: string }): Promise<Date | undefined> =>
    erasedValueAt(
      tx,
      keys,
      'phone',
      sender.kind === 'phone' ? phoneOfKey(sender.key) : providerSenderValue(sender.key),
    );

// ---------------------------------------------------------------------------------------------------------
// People erased before M12-21 (operator command, tools/ops/clear-erased-messages.ts)
// ---------------------------------------------------------------------------------------------------------

const BATCH = 500;

export interface EarlierErasedResult {
  tenantId: string;
  rawMessages: number;
  queuedMessages: number;
  /** the tenant failed (an error code only); run the command again */
  error?: string;
}

type RawRow = {
  id: string;
  sender: string | null;
  sent: string | null;
  received_at: Date;
  processed: boolean;
};

/**
 * Clear what earlier erasures left behind. A person's number is known only by its fingerprint, so every raw message's
 * sender is compared with the tenant's fingerprints. Blanked: a message sent before the erasure; and one sent later that
 * is already processed, when no active Contact has the number now (the person wrote again and was erased again: before
 * M12-21 a fingerprint kept only its first date). A message of someone who came back stays. Small transactions, safe to repeat.
 */
export async function clearEarlierErased(
  db: Database,
  clock: Clock,
  o: {
    tenantIds: readonly string[];
    keys: FingerprintKeys;
    dryRun: boolean;
    operator: string;
    ticket: string;
    correlationId: string;
    batch?: number;
  },
): Promise<EarlierErasedResult[]> {
  const out: EarlierErasedResult[] = [];
  for (const tenantId of o.tenantIds) {
    const res: EarlierErasedResult = { tenantId, rawMessages: 0, queuedMessages: 0 };
    out.push(res);
    try {
      let after = '00000000-0000-0000-0000-000000000000';
      for (;;) {
        const step = await db.withTenant(tenantId, async (tx) => {
          const page = await rawPage(tx, after, o.batch ?? BATCH);
          const ids = await erasedRows(tx, o.keys, page);
          const n = o.dryRun ? ids.length : await blankRawMessages(tx, clock, ids);
          if (!o.dryRun && n > 0) await cleared(tx, o, { raw_messages: n });
          return { n, last: page.at(-1)?.id };
        });
        res.rawMessages += step.n;
        if (step.last === undefined) break;
        after = step.last;
      }
      res.queuedMessages = await db.withTenant(tenantId, async (tx) => {
        const attempts = await queuedToErased(tx, o.keys);
        if (!o.dryRun) {
          await endSendsOfErased(tx, clock, attempts);
          await deleteOutboxRows(tx, attempts);
          if (attempts.length > 0) await cleared(tx, o, { queued_messages: attempts.length });
        }
        return attempts.length;
      });
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      res.error = typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code) ? code : 'unknown';
    }
  }
  return out;
}

/** One audit row per transaction that changed something, so the record matches what was committed. Counts only. */
async function cleared(
  tx: TenantTx,
  o: { operator: string; ticket: string; correlationId: string },
  counts: Record<string, number>,
): Promise<void> {
  await audit(tx, {
    actorType: 'operator',
    actorId: null,
    action: 'retention.earlier_erasures_cleared',
    entityType: 'tenant',
    entityId: tx.tenantId,
    correlationId: o.correlationId,
    data: { ...counts, operator: o.operator, ticket: o.ticket },
  });
}

async function rawPage(tx: TenantTx, after: string, limit: number): Promise<RawRow[]> {
  const r = await sql<RawRow>`
    select id, received_at, processed,
           coalesce(payload #>> '{whatsapp,from}', payload ->> 'from', payload ->> 'recipient_id') as sender,
           coalesce(payload #>> '{whatsapp,time}', payload ->> 'timestamp') as sent
      from inbound.inbox
     where ${STILL_RAW} and id > ${after}::uuid
     order by id
     limit ${limit}`.execute(tx.db);
  return r.rows;
}

async function erasedRows(tx: TenantTx, keys: FingerprintKeys, page: RawRow[]): Promise<string[]> {
  const known = new Map<string, { erasedAt: Date | undefined; inUse: boolean }>();
  const ids: string[] = [];
  for (const row of page) {
    const digits = (row.sender ?? '').replace(/[+ ().-]/g, '');
    if (!/^[1-9]\d{6,14}$/.test(digits)) continue;
    const phone = phoneOfKey(digits);
    let k = known.get(phone);
    if (!k) {
      const erasedAt = await erasedValueAt(tx, keys, 'phone', phone);
      const inUse =
        erasedAt !== undefined && (await findContactsByPoint(tx, { kind: 'phone', value: phone })).length > 0;
      k = { erasedAt, inUse };
      known.set(phone, k);
    }
    if (!k.erasedAt) continue;
    const sent = Math.min(
      (parseGallaboxTime(row.sent) ?? row.received_at).getTime(),
      row.received_at.getTime(),
    );
    if (sent <= k.erasedAt.getTime() || (row.processed && !k.inUse)) ids.push(row.id);
  }
  return ids;
}

async function queuedToErased(tx: TenantTx, keys: FingerprintKeys): Promise<string[]> {
  const rows = await sql<{
    attempt_id: string;
    digits: string | null;
    contact_id: string | null;
    created_at: Date;
  }>`
    select o.attempt_id, o.payload #>> '{to,digits}' as digits, o.payload ->> 'contactId' as contact_id, a.created_at
      from inbound.message_outbox o
      join inbound.message_attempt a on a.id = o.attempt_id`.execute(tx.db);
  const erased = await erasedAmong(
    tx,
    rows.rows.flatMap((r) => (r.contact_id ? [r.contact_id] : [])),
  );
  const ids: string[] = [];
  for (const r of rows.rows) {
    const at = r.digits ? await erasedValueAt(tx, keys, 'phone', phoneOfKey(r.digits)) : undefined;
    if ((r.contact_id && erased.has(r.contact_id)) || (at && r.created_at <= at)) ids.push(r.attempt_id);
  }
  return ids;
}
