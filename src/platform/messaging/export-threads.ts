// Whose a thread of an export is (M12-04): read from the export's own rows, for the messages (the conversation module) and for
// the send attempts (this one).
import type { LoadCtx } from '../restore/core.ts';
import type { Sender } from '../restore/owners.ts';

export const senderOfRow = (w: Record<string, unknown>): Sender => ({
  kind: w.sender_kind === 'phone' ? 'phone' : 'provider_user',
  key: String(w.contact_wa_id),
});

/**
 * Whose a thread is, by its id: the Contact on it, or, while nobody is on it, the WhatsApp senders linked to it. An erased
 * person's thread (`detached`) belongs to nobody any more: the erasure left nothing personal on it.
 */
export function threadOwners(
  exportRows: LoadCtx['exportRows'],
): (threadId: unknown) => { people: string[]; senders: Sender[]; createdAt: unknown } {
  const linked = new Map<unknown, Sender[]>();
  for (const w of exportRows.get('whatsapp_conversations') ?? [])
    if (w.conversation_id !== null)
      linked.set(w.conversation_id, [...(linked.get(w.conversation_id) ?? []), senderOfRow(w)]);
  const threads = new Map((exportRows.get('conversations') ?? []).map((c) => [c.id as unknown, c]));
  return (id) => {
    const t = threads.get(id);
    const person = typeof t?.contact_id === 'string' ? t.contact_id : undefined;
    return {
      people: person ? [person] : [],
      senders: person || t?.identity_state === 'detached' ? [] : (linked.get(id) ?? []),
      createdAt: t?.created_at,
    };
  };
}
