// Which WhatsApp senders of an export were erased, for the restore (M12-04; PADR-029, 042). Here, because the platform reads no
// Contact. Nothing is logged: a sender is a phone number.
//
// The key comes from the tool's own settings, and every tenant's is derived from it. In a move the check rows of the source
// prove the key for the source's erasures, and those of the target for the target's; a new target has none, so there is
// nothing to prove there. Both are asked, each in its own transaction, in every batch: an erasure can happen meanwhile.
import { findContactsByPoint } from '../modules/contact/index.ts';
import { phoneOfKey } from '../platform/inbound/raw-messages.ts';
import { type ErasedSenders, RestoreRefused, type Sender, senderId } from '../platform/restore/index.ts';
import {
  erasedValuesAt,
  type FingerprintKeys,
  fingerprintKeysFit,
  providerSenderValue,
} from '../platform/retention/index.ts';

const storedValue = (s: Sender): string =>
  s.kind === 'phone' ? phoneOfKey(s.key) : providerSenderValue(s.key);

export function erasedSendersCheck(keys: FingerprintKeys | undefined): ErasedSenders {
  return {
    async erasedAt(tx, senders) {
      // with a missing or wrong key nobody could tell whose numbers these are: never guessed
      const fit = await fingerprintKeysFit(tx, keys);
      if (fit === 'missing') throw new RestoreRefused('fingerprint_key_missing');
      if (fit === 'wrong') throw new RestoreRefused('fingerprint_key_wrong');
      if (fit === 'none' || !keys) return new Map();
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
