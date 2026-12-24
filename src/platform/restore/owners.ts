// Whose a row of the export is, beyond the ids in its own columns (M12-04; PADR-029, 042). The WhatsApp tables are keyed by
// the sender's number, which no ledger entry names, so each sender is also looked up among the erasure fingerprints, in the
// target and, for a move, in the source (each tenant has its own key).
//
// A row written AFTER the last erasure of its sender is kept, whatever it is: the live system holds it too (a STOP, or a new
// person on a number that is used again). A row from before the erasure is left out, except a "no" on a number that an
// active Contact of the target uses now. These rows are never counted as people: one fingerprint is not one person.
import type { TenantTx } from '../db/index.ts';
import type { FingerprintKeys } from '../retention/index.ts';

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

/** Given by the composition root: the platform reads no Contact and holds no fingerprint key of its own. Keys of both: `senderId`. */
export interface ErasedSenders {
  /** M12-02f: for the erasures a move copies; undefined: not configured, good only for clinics that erased nobody */
  keys: FingerprintKeys | undefined;
  /** refuses when the fingerprint key cannot recognise the people erased in this transaction's tenant */
  refuseUnfit(tx: TenantTx): Promise<void>;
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

export const erasureKeys = (): FingerprintKeys | undefined => checker().keys;

/** Asked before a load closes or writes anything; `erasedAt` asks again in every batch. */
export const refuseUnfitSenderKey = (tx: TenantTx): Promise<void> => checker().refuseUnfit(tx);

export async function sendersErasedIn(tx: TenantTx, owned: readonly RowOwners[]): Promise<Map<string, Date>> {
  const senders = sendersOf(owned);
  return senders.length === 0 ? new Map() : checker().erasedAt(tx, senders);
}

/** M12-02f: the senders of the rows a move loaded, each with when the source had erased it, as the batch saw it. */
export type LoadedSenders = Map<string, { sender: Sender; erasedAt: number | undefined }>;

export function noteLoadedSenders(
  loaded: LoadedSenders,
  owned: readonly RowOwners[],
  inSource: ReadonlyMap<string, Date>,
): void {
  for (const sender of sendersOf(owned))
    loaded.set(senderId(sender), { sender, erasedAt: inSource.get(senderId(sender))?.getTime() });
}

/** In the source, after the last batch: whether one of these senders was erased after the batch that loaded its rows. */
export async function erasedSinceLoaded(tx: TenantTx, loaded: LoadedSenders): Promise<boolean> {
  const all = [...loaded.values()];
  for (let i = 0; i < all.length; i += 5000) {
    const now = await checker().erasedAt(
      tx,
      all.slice(i, i + 5000).map((x) => x.sender),
    );
    for (const [id, at] of now) if (loaded.get(id)?.erasedAt !== at.getTime()) return true;
  }
  return false;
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
    return !later && !(o.refusal === true && inUse.has(senderId(s)));
  };
  return new Set(owned.filter((o) => o.senders.some((s) => gone(o, s))));
}
