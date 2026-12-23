// The signing key of a webhook endpoint (PADR-043, PADR-041; M12-12b), in the formats of the Standard Webhooks
// specification: `whsk_` + base64 of the ed25519 seed and `whpk_` + base64 of the public key for v2a; `whsec_` + base64 of a
// random secret for v1. Where each part may go:
//   v2a: the private key goes to the secret store and nowhere else; the public key may be shown at any time.
//   v1:  the secret goes to the secret store and, once, into the answer that made it.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { WebhookSigningKey } from '../egress/index.ts';

export const WEBHOOK_SCHEMES = ['v2a', 'v1'] as const;
export type WebhookScheme = (typeof WEBHOOK_SCHEMES)[number];

/** The purpose code in the secret store's references. */
export const WEBHOOK_KEY_PURPOSE = 'webhook_key';
/** PADR-043: how long the replaced key keeps signing beside the new one. */
export const WEBHOOK_KEY_OVERLAP_MS = 24 * 3_600_000;
const HMAC_BYTES = 32; // the specification allows 24 to 64

export interface NewWebhookKey {
  /** for the secret store only; `signWebhook` takes it as it is */
  signingKey: WebhookSigningKey;
  /** v2a: what the receiver verifies with. v1 has none. */
  publicKey: string | null;
  /** v1: the same value as `signingKey`, to show once. Null for v2a: its private key is never shown. */
  showOnce: string | null;
}

export function newWebhookKey(scheme: WebhookScheme): NewWebhookKey {
  if (scheme === 'v1') {
    const secret = `whsec_${randomBytes(HMAC_BYTES).toString('base64')}`;
    return { signingKey: secret, publicKey: null, showOnce: secret };
  }
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const base64 = (part: string | undefined) => Buffer.from(part ?? '', 'base64url').toString('base64');
  return { signingKey: `whsk_${base64(jwk.d)}`, publicKey: `whpk_${base64(jwk.x)}`, showOnce: null };
}
