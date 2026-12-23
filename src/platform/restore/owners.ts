// Whose a row of the export is, beyond the ids in its own columns (M12-04; PADR-029, 042). The WhatsApp tables are keyed by
// the sender's number, which no ledger entry names, so each sender is also looked up among the erasure fingerprints, in the
// target and, for a move, in the source (each tenant has its own key).
//
// A row of a sender that was erased is left out, except:
//  - a "no" said after the last erasure: always kept, whoever uses the number now (somebody said it, nobody may forget it);
//  - a number an active Contact of the target uses now: kept when written after the last erasure, or when it is a "no".
// A sender without a phone has no Contact point, so only the date decides. These rows are never counted as people: one
// fingerprint is not one person.
import type { TenantTx } from '../db/index.ts';

export interface Sender {
  kind: 'phone' | 'provider_user';
  /** the digits of the phone, or the provider's id of the user: personal data, never reported or logged */
  key: string;
}

export interface RowOwners {
  /** Contacts: the row is left out when one of them is in the erasure ledger */
  people: readonly string[];
  senders: readonly Sender[];
  /** when the row was written (a "no": when it was said), as exported */
  at: unknown;
  /** the row says "no" (an opt-out, a consent refused) */
  refusal?: boolean;
}

export type OwnersOf = (row: Record<string, unknown>) => RowOwners;

/** Given by the composition root: the platform reads no Contact and holds no fingerprint key here. Keys of both: `senderId`. */
export interface ErasedSenders {
  /** when each sender was last erased in this transaction's tenant; never erased: absent */
  erasedAt(tx: TenantTx, senders: readonly Sender[]): Promise<Map<string, Date>>;
  /** the phones an active Contact of this tenant uses now */
  inUse(tx: TenantTx, senders: readonly Sender[]): Promise<Set<string>>;
}

export const senderId = (s: Sender): string => `${s.kind}:${s.key}`;

let registered: ErasedSenders | undefined;
export function useErasedSenders(check: ErasedSenders): void {
  registered = check;
}

function checker(): ErasedSenders {
  if (!registered) throw new Error('no erased-sender check: the composition root calls useErasedSenders');
  return registered;
}

const sendersOf = (owned: readonly RowOwners[]): Sender[] => [
  ...new Map(owned.flatMap((o) => o.senders).map((s) => [senderId(s), s])).values(),
];

export async function sendersErasedIn(tx: TenantTx, owned: readonly RowOwners[]): Promise<Map<string, Date>> {
  const senders = sendersOf(owned);
  return senders.length === 0 ? new Map() : checker().erasedAt(tx, senders);
}

/** The rows to leave out because of their sender. `inSource`: what `sendersErasedIn` said in the source of a move. */
export async function rowsOfErasedSenders(
  tx: TenantTx,
  owned: readonly RowOwners[],
  inSource: ReadonlyMap<string, Date>,
): Promise<Set<RowOwners>> {
  const erased = new Map(inSource);
  for (const [id, at] of await sendersErasedIn(tx, owned)) {
    const so = erased.get(id);
    if (so === undefined || at > so) erased.set(id, at);
  }
  if (erased.size === 0) return new Set();
  const inUse = await checker().inUse(
    tx,
    sendersOf(owned).filter((s) => s.kind === 'phone' && erased.has(senderId(s))),
  );
  const gone = (o: RowOwners, s: Sender): boolean => {
    const at = erased.get(senderId(s));
    if (at === undefined) return false;
    // an unreadable date is not "after"
    const later = new Date(String(o.at)).getTime() > at.getTime();
    if (later && (o.refusal === true || s.kind !== 'phone')) return false;
    return !inUse.has(senderId(s)) || !(later || o.refusal === true);
  };
  return new Set(owned.filter((o) => o.senders.some((s) => gone(o, s))));
}
