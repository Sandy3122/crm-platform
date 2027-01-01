// A business's own AI key (PADR-110 point 1). The key is stored through the one secret store (src/platform/secrets); the
// database keeps only the opaque reference and the last 4 characters. THIS file is the only place of the gateway that reads
// a key's value (test/secrets-boundary.test.ts lists it): every store implementation (in memory now, the database one with
// the migration) calls `revealAiKey`, and only the gateway calls the store.
import { SecretError, type SecretRef, type SecretStore } from '../secrets/index.ts';
import { AiGatewayError } from './types.ts';

/** The secret store's purpose code for a business's AI key. */
export const AI_KEY_PURPOSE = 'ai_provider_key';

/**
 * The shortest key taken: every provider's keys are far longer, and the last 4 characters shown again must stay a small part
 * of the key (a short key would be half shown).
 */
export const AI_KEY_MIN_LENGTH = 20;

/** A key as typed: 20 to 512 characters, no spaces or control characters. Checked before anything is stored. */
export function checkAiKeyValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= AI_KEY_MIN_LENGTH &&
    value.length <= 512 &&
    /^[\x21-\x7e]+$/.test(value)
  );
}

/** The last 4 characters, the only part of a key ever shown again. */
export function keyLast4(value: string): string {
  if (value.length < AI_KEY_MIN_LENGTH) throw new Error('ai key: too short to show any part of it');
  return value.slice(-4);
}

/**
 * The key behind a reference, for the gateway only. `null` when the store has no value there (a removed key: "no key").
 * Any other failure of the store is `config_unavailable`: "I could not look" is never "there is no key", and never a call.
 */
export async function revealAiKey(
  secrets: SecretStore,
  ref: SecretRef,
  tenantId: string,
): Promise<string | null> {
  try {
    return await secrets.reveal(ref, tenantId);
  } catch (e) {
    if (e instanceof SecretError && e.code === 'not_found') return null;
    throw new AiGatewayError('config_unavailable');
  }
}
