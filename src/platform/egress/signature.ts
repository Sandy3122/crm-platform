// Webhook signatures by the Standard Webhooks specification 1.0.0 (PADR-043; M12-12a), read on 2026-12-22 at
// github.com/standard-webhooks/standard-webhooks, spec/standard-webhooks.md (last changed 2026-11-18):
//   v2a: ed25519 over the 32 raw bytes of SHA-256("endpoint_id.msg_id.timestamp.payload"); key `whsk_` + base64 (seed)
//   v1:  HMAC-SHA256 over "msg_id.timestamp.payload"; key `whsec_` + base64, 24 to 64 bytes
// The older `v1a` is deprecated by the specification and is not built. A key never appears in an error.
import { createHash, createHmac, createPrivateKey, sign } from 'node:crypto';

/** `whsk_...` signs v2a, `whsec_...` signs v1: the prefix names the scheme, as in the specification. */
export type WebhookSigningKey = string;

export interface WebhookMessage {
  /** the same for every attempt of one delivery */
  id: string;
  /** the time of this attempt, from the platform clock */
  timestamp: Date;
  /** the endpoint's own fixed id; part of what v2a signs, so a message for one endpoint is not valid at another */
  endpointId: string;
  /** the exact bytes that are sent */
  body: Uint8Array;
}

export interface WebhookHeaders {
  'webhook-id': string;
  'webhook-timestamp': string;
  'webhook-signature': string;
}

/** The signing input or a key is not usable. The message never holds a value. */
export class WebhookSigningError extends Error {
  readonly code: 'signing_key_invalid' | 'signing_input_invalid';
  constructor(code: WebhookSigningError['code']) {
    super(code);
    this.name = 'WebhookSigningError';
    this.code = code;
  }
}

// a `.` would let one part run into the next one (the specification warns about it)
const ID = /^[A-Za-z0-9_-]{1,200}$/;
// RFC 8410: the fixed start of a PKCS #8 ed25519 private key; the 32-byte seed follows
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

function keyBytes(key: string, prefix: string): Buffer {
  const text = key.slice(prefix.length);
  const bytes = Buffer.from(text, 'base64');
  // strict base64: Node skips what it does not know, which would silently change the key
  if (bytes.toString('base64') !== text) throw new WebhookSigningError('signing_key_invalid');
  return bytes;
}

function signature(key: WebhookSigningKey, m: WebhookMessage, seconds: number): string {
  const signed = `${m.id}.${seconds}.`;
  if (key.startsWith('whsk_')) {
    const seed = keyBytes(key, 'whsk_');
    if (seed.length !== 32) throw new WebhookSigningError('signing_key_invalid');
    const privateKey = createPrivateKey({
      key: Buffer.concat([PKCS8_ED25519, seed]),
      format: 'der',
      type: 'pkcs8',
    });
    const digest = createHash('sha256').update(`${m.endpointId}.${signed}`).update(m.body).digest();
    return `v2a,${sign(null, digest, privateKey).toString('base64')}`;
  }
  if (key.startsWith('whsec_')) {
    const secret = keyBytes(key, 'whsec_');
    if (secret.length < 24 || secret.length > 64) throw new WebhookSigningError('signing_key_invalid');
    return `v1,${createHmac('sha256', secret).update(signed).update(m.body).digest('base64')}`;
  }
  throw new WebhookSigningError('signing_key_invalid');
}

/** The three headers of one attempt. More than one key during a rotation: every signature is sent (PADR-043). */
export function signWebhook(message: WebhookMessage, keys: readonly WebhookSigningKey[]): WebhookHeaders {
  const seconds = Math.floor(message.timestamp.getTime() / 1000);
  if (!ID.test(message.id) || !ID.test(message.endpointId) || !Number.isSafeInteger(seconds))
    throw new WebhookSigningError('signing_input_invalid');
  if (keys.length === 0) throw new WebhookSigningError('signing_key_invalid');
  return {
    'webhook-id': message.id,
    'webhook-timestamp': String(seconds),
    'webhook-signature': keys.map((k) => signature(k, message, seconds)).join(' '),
  };
}
