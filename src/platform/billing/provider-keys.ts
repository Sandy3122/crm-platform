// The payment providers' keys (PADR-097 amendment 1 point 3, M17-12): entered by an owner in the panel, stored in the secret
// store under the platform owner (PLATFORM_SECRET_OWNER), never shown again, never logged, never in the database (the
// settings row keeps only the two references) and never in the activity log. This file is the ONLY billing file that reveals
// a secret (test/secrets-boundary.test.ts). Test and live keys are told apart by their prefix, which must match the mode.
import type { Clock } from '../clock/index.ts';
import type { Database } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import {
  isStored,
  newSecretRef,
  PLATFORM_SECRET_OWNER,
  type SecretRef,
  type SecretStore,
} from '../secrets/index.ts';
import type { PaymentProviderName } from './provider-http.ts';
import type { RazorpayKeys } from './razorpay.ts';
import type { StripeKeys } from './stripe.ts';

export type ProviderMode = 'test' | 'live';
export type ProviderApiKeys = RazorpayKeys | StripeKeys;

export type ProviderKeysRefusal = 'bad_keys' | 'mode_mismatch' | 'keys_missing' | 'test_keys_in_production';
export class ProviderKeysRefused extends Error {
  readonly code: ProviderKeysRefusal;
  constructor(code: ProviderKeysRefusal) {
    super(`payment provider keys refused: ${code}`);
    this.name = 'ProviderKeysRefused';
    this.code = code;
  }
}

const REF = /^sec_payment_[a-z_.]{1,40}_[0-9a-f]{32}$/;
const NO_SPACE = /^\S{8,256}$/;

/** Checks the keys' form and that the test or live prefix matches the mode; returns the value stored. */
function apiKeyValue(provider: PaymentProviderName, mode: ProviderMode, keys: unknown): string {
  const k = (keys ?? {}) as Record<string, unknown>;
  if (provider === 'razorpay') {
    const m = typeof k.keyId === 'string' ? /^rzp_(test|live)_[A-Za-z0-9]{3,40}$/.exec(k.keyId) : null;
    if (!m || typeof k.keySecret !== 'string' || !NO_SPACE.test(k.keySecret))
      throw new ProviderKeysRefused('bad_keys');
    if (m[1] !== mode) throw new ProviderKeysRefused('mode_mismatch');
    return JSON.stringify({ keyId: k.keyId, keySecret: k.keySecret });
  }
  const m =
    typeof k.secretKey === 'string' ? /^(?:sk|rk)_(test|live)_[A-Za-z0-9]{3,250}$/.exec(k.secretKey) : null;
  if (!m) throw new ProviderKeysRefused('bad_keys');
  if (m[1] !== mode) throw new ProviderKeysRefused('mode_mismatch');
  return JSON.stringify({ secretKey: k.secretKey });
}

/**
 * Stores (or replaces) a provider's API keys and callback secret. The references are committed to the settings row first,
 * then the values stored behind them (a crash leaves a reference without a value, which reads as "keys missing", never a
 * secret no row names). A provider that was on stays on with the new keys; a new provider row starts OFF.
 */
export async function storeProviderKeys(
  db: Database,
  secrets: SecretStore,
  clock: Clock,
  input: {
    provider: PaymentProviderName;
    mode: ProviderMode;
    apiKeys: ProviderApiKeys;
    hookSecret: string;
    operatorId?: string | null | undefined;
    /** the deployment's `config.production`: test-mode keys are refused there (they never take real money) */
    production?: boolean | undefined;
  },
): Promise<void> {
  const { provider, mode } = input;
  if (input.production && mode !== 'live') throw new ProviderKeysRefused('test_keys_in_production');
  const changedBy = input.operatorId && isUuid(input.operatorId) ? input.operatorId : null;
  const apiValue = apiKeyValue(provider, mode, input.apiKeys);
  if (typeof input.hookSecret !== 'string' || !NO_SPACE.test(input.hookSecret))
    throw new ProviderKeysRefused('bad_keys');
  if (provider === 'stripe' && !input.hookSecret.startsWith('whsec_'))
    throw new ProviderKeysRefused('bad_keys');
  const now = clock.now();
  const row = await db.withPlatform(async (tx) => {
    const old = await tx.db
      .selectFrom('platform.payment_provider_setting')
      .select(['api_key_ref', 'hook_key_ref'])
      .where('provider', '=', provider)
      .forUpdate()
      .executeTakeFirst();
    const api = old?.api_key_ref ?? newSecretRef(`payment_${provider}_api`);
    const hook = old?.hook_key_ref ?? newSecretRef(`payment_${provider}_hook`);
    await tx.db
      .insertInto('platform.payment_provider_setting')
      .values({
        provider,
        mode,
        api_key_ref: api,
        hook_key_ref: hook,
        changed_at: now,
        changed_by: changedBy,
      })
      .onConflict((oc) =>
        oc.column('provider').doUpdateSet({
          mode,
          api_key_ref: api,
          hook_key_ref: hook,
          changed_at: now,
          changed_by: changedBy,
        }),
      )
      .execute();
    return { api: api as SecretRef, hook: hook as SecretRef };
  });
  await putOrRotate(secrets, row.api, apiValue);
  await putOrRotate(secrets, row.hook, input.hookSecret);
  hookCache.delete(provider);
}

async function putOrRotate(secrets: SecretStore, ref: SecretRef, value: string): Promise<void> {
  if (await isStored(secrets, ref, PLATFORM_SECRET_OWNER))
    await secrets.rotate(ref, value, PLATFORM_SECRET_OWNER);
  else await secrets.putAt(PLATFORM_SECRET_OWNER, ref, value);
}

async function refsOf(
  db: Database,
  provider: PaymentProviderName,
): Promise<{ api: SecretRef | null; hook: SecretRef | null }> {
  const row = await db.withPlatform((tx) =>
    tx.db
      .selectFrom('platform.payment_provider_setting')
      .select(['api_key_ref', 'hook_key_ref'])
      .where('provider', '=', provider)
      .executeTakeFirst(),
  );
  const ok = (r: string | null | undefined): SecretRef | null => (r && REF.test(r) ? (r as SecretRef) : null);
  return { api: ok(row?.api_key_ref), hook: ok(row?.hook_key_ref) };
}

/** Whether both keys of a provider are really in the store (the value stays in there). */
export async function providerKeysStored(
  db: Database,
  secrets: SecretStore,
  provider: PaymentProviderName,
): Promise<boolean> {
  const { api, hook } = await refsOf(db, provider);
  if (!api || !hook) return false;
  return (
    (await isStored(secrets, api, PLATFORM_SECRET_OWNER)) &&
    (await isStored(secrets, hook, PLATFORM_SECRET_OWNER))
  );
}

/** The API keys, for the adapter's call only (resolved per call, never held). */
export async function providerApiKeys(
  db: Database,
  secrets: SecretStore,
  provider: 'razorpay',
): Promise<RazorpayKeys>;
export async function providerApiKeys(
  db: Database,
  secrets: SecretStore,
  provider: 'stripe',
): Promise<StripeKeys>;
export async function providerApiKeys(
  db: Database,
  secrets: SecretStore,
  provider: PaymentProviderName,
): Promise<ProviderApiKeys> {
  const { api } = await refsOf(db, provider);
  if (!api) throw new ProviderKeysRefused('keys_missing');
  return JSON.parse(await secrets.reveal(api, PLATFORM_SECRET_OWNER)) as ProviderApiKeys;
}

/** The callback secret, kept in memory for a minute so a burst of callbacks does not read the store each time. */
// The callback secret is cached for a minute. The process that stores new keys forgets its copy at once; another process
// (the public API, when the ops address runs apart) uses the old secret for at most this long, so the provider's first
// callbacks signed with a new secret may be refused (401) for up to a minute and are sent again by the provider.
const HOOK_CACHE_MS = 60_000;
const hookCache = new Map<PaymentProviderName, { value: string | null; until: number }>();

/** The callback signing secret, or null when none is stored (every callback is then refused). */
export async function providerHookSecret(
  db: Database,
  secrets: SecretStore,
  provider: PaymentProviderName,
  clock: Clock,
): Promise<string | null> {
  const nowMs = clock.now().getTime();
  const hit = hookCache.get(provider);
  if (hit && hit.until > nowMs) return hit.value;
  const { hook } = await refsOf(db, provider);
  let value: string | null = null;
  if (hook) {
    try {
      value = await secrets.reveal(hook, PLATFORM_SECRET_OWNER);
    } catch (e) {
      // "not there" is no secret; anything else (the store did not answer) is thrown and the provider retries
      if ((e as { code?: unknown }).code !== 'not_found') throw e;
    }
  }
  hookCache.set(provider, { value, until: nowMs + HOOK_CACHE_MS });
  return value;
}

/** Tests and a key change: forget the cached callback secrets. */
export function forgetProviderHookSecrets(): void {
  hookCache.clear();
}
