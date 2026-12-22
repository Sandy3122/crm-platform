// The address of a webhook endpoint when it is saved (M12-12b). The rules and the DNS check are the egress helper's
// (PADR-050); the same check runs again at every delivery. Never inside a database transaction: DNS can take 15 seconds.
import { EgressError, type WebhookEgress } from '../egress/index.ts';

export type AddressRefusal =
  /** not https on port 443 with a host name, or it carries user info or a fragment */
  | 'address_invalid'
  /**
   * The name has no public address: unknown, no answer, or it leads to a private one. One code for all of them, so that
   * nobody can use this answer to find out which names exist inside our network.
   */
  | 'address_unusable';

export type CheckedAddress = { ok: true; url: string } | { ok: false; code: AddressRefusal };

/** `url` in the answer is the normal form: this is what is stored and sent to. */
export async function checkWebhookAddress(egress: WebhookEgress, raw: string): Promise<CheckedAddress> {
  const url = URL.parse(raw)?.href;
  if (url === undefined) return { ok: false, code: 'address_invalid' };
  try {
    await egress.check(url);
    return { ok: true, url };
  } catch (e) {
    if (!(e instanceof EgressError)) throw e;
    return { ok: false, code: e.code === 'address_invalid' ? 'address_invalid' : 'address_unusable' };
  }
}

/**
 * The only part of an address that may be in an audit entry: the host name. The path and the query can hold a token. Null
 * when it is longer than the 64 characters the audit log takes.
 */
export function auditedHost(url: string): string | null {
  const host = URL.parse(url)?.hostname ?? '';
  return /^[a-z0-9_.-]{1,64}$/.test(host) ? host : null;
}
