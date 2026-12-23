// The mobile of a Unite appointment as an erasure would have fingerprinted it (PADR-042): the number the way
// `addContactPoint` keeps it. One function for the sync applier and the restore's read of a moved clinic (M12-02b).
import { normalizePhone } from '../locale/index.ts';

/** The E.164 number, or undefined when there is none to compare. `country`: the Location's phone country. */
export function comparableMobile(raw: string, country: string | null | undefined): string | undefined {
  const mobile = raw.trim();
  if (mobile.length === 0) return undefined;
  return normalizePhone(mobile, country ?? (mobile.startsWith('+') ? 'AE' : ''))?.e164;
}
