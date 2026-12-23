// Which WhatsApp senders of an export were erased, for the restore (M12-04; PADR-029, 042). Here, because the platform reads no
// Contact. The key comes from the tool's own settings; every tenant's is derived from it, so the source of a move is asked
// with the source's key. Nothing is logged: a sender is a phone number.
import { findContactsByPoint } from '../modules/contact/index.ts';
import { phoneOfKey } from '../platform/inbound/raw-messages.ts';
import { type ErasedSenders, RestoreRefused, type Sender, senderId } from '../platform/restore/index.ts';
import {
  erasedValuesAt,
  type FingerprintKeys,
  hasErasedValues,
  providerSenderValue,
} from '../platform/retention/index.ts';

const storedValue = (s: Sender): string =>
  s.kind === 'phone' ? phoneOfKey(s.key) : providerSenderValue(s.key);

export function erasedSendersCheck(keys: FingerprintKeys | undefined): ErasedSenders {
  return {
    async erasedAt(tx, senders) {
      if (!keys) {
        // nobody could tell whose numbers these are: never guessed
        if (await hasErasedValues(tx)) throw new RestoreRefused('fingerprint_key_missing');
        return new Map();
      }
      const found = await erasedValuesAt(tx, keys, 'phone', senders.map(storedValue));
      return new Map(
        senders.flatMap((s) => {
          const at = found.get(storedValue(s));
          return at ? [[senderId(s), at] as const] : [];
        }),
      );
    },
    async inUse(tx, senders) {
      const out = new Set<string>();
      for (const s of senders)
        if ((await findContactsByPoint(tx, { kind: 'phone', value: storedValue(s) })).length > 0)
          out.add(senderId(s));
      return out;
    },
  };
}
