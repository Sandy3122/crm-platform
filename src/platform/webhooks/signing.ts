// The signatures of one attempt (M12-13; PADR-043, PADR-041). The only file of the webhooks that reads a secret back
// (test/secrets-boundary.test.ts). Every key is read and used by itself, so one that is missing or damaged does not stop the
// others. When none works the answer says so, and the caller sends nothing: a request never goes out unsigned.
import type { Clock } from '../clock/index.ts';
import { signWebhook, type WebhookHeaders, WebhookSigningError } from '../egress/index.ts';
import { SecretError, type SecretRef, type SecretStore } from '../secrets/index.ts';

/** How long the secret store may take for all keys of one attempt. */
const KEYS_TIMEOUT_MS = 5_000;

export interface Signed {
  /** null: no key worked */
  headers: WebhookHeaders | null;
  /** the keys that did not work; `lost`: the secret is gone or damaged, waiting will not bring it back */
  unusable: { keyId: string; code: string; lost: boolean }[];
}

function why(e: unknown): { code: string; lost: boolean } {
  if (e instanceof SecretError)
    return { code: e.code.startsWith('secret_') ? e.code : `secret_${e.code}`, lost: e.code === 'not_found' };
  if (e instanceof WebhookSigningError) return { code: e.code, lost: e.code === 'signing_key_invalid' };
  return { code: e instanceof KeysTimeout ? 'secret_store_timeout' : 'secret_store_failed', lost: false };
}
class KeysTimeout extends Error {}

export async function signDelivery(
  deps: { clock: Clock; secrets: SecretStore },
  message: { id: string; endpointId: string; body: Uint8Array; tenantId?: string },
  keys: readonly { id: string; ref: string; retireAt: Date | null }[],
): Promise<Signed> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new KeysTimeout()), KEYS_TIMEOUT_MS);
  });
  late.catch(() => undefined);
  try {
    const read = await Promise.allSettled(
      keys.map((k) => Promise.race([deps.secrets.reveal(k.ref as SecretRef, message.tenantId), late])),
    );
    // after the store answered: the time in the signature is the time of sending, and a key that ended meanwhile is left out
    const timestamp = deps.clock.now();
    const good: WebhookHeaders[] = [];
    const unusable: Signed['unusable'] = [];
    for (const [i, key] of keys.entries()) {
      if (key.retireAt !== null && key.retireAt <= timestamp) continue;
      try {
        const r = read[i] as PromiseSettledResult<string>;
        if (r.status === 'rejected') throw r.reason;
        good.push(signWebhook({ ...message, timestamp }, [r.value]));
      } catch (e) {
        unusable.push({ keyId: key.id, ...why(e) });
      }
    }
    const first = good[0];
    if (!first) return { headers: null, unusable };
    return {
      headers: { ...first, 'webhook-signature': good.map((h) => h['webhook-signature']).join(' ') },
      unusable,
    };
  } finally {
    clearTimeout(timer);
  }
}
