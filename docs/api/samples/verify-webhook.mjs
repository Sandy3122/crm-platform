// Checks that a webhook really comes from the CRM, is meant for your endpoint and is not an old copy. Node.js 22, no packages.
import { createHash, createHmac, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

const TOLERANCE_SECONDS = 5 * 60;
/** what stands before the 32 bytes of an Ed25519 public key in the DER format that Node.js reads */
const ED25519_DER_START = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * headers: the request headers with lower-case names. rawBody: the bytes as they arrived, before any JSON parsing.
 * endpointId: the `id` of your webhook endpoint. keys: every key you trust now, `whpk_...` (v2a) or `whsec_...` (v1);
 * two of them while a key is being changed. Returns true or false.
 */
export function verifyWebhook({ headers, rawBody, endpointId, keys, now = Date.now() }) {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (!id || !signatures || !/^\d+$/.test(timestamp ?? '')) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;

  const body = Buffer.from(rawBody);
  // the header can hold several signatures, separated by spaces: one good one is enough
  return signatures.split(' ').some((entry) => {
    const comma = entry.indexOf(',');
    const scheme = entry.slice(0, comma);
    const signature = Buffer.from(entry.slice(comma + 1), 'base64');
    return keys.some((key) => {
      if (scheme === 'v2a' && key.startsWith('whpk_')) {
        const signed = Buffer.concat([Buffer.from(`${endpointId}.${id}.${timestamp}.`), body]);
        return verify(null, createHash('sha256').update(signed).digest(), publicKey(key), signature);
      }
      if (scheme === 'v1' && key.startsWith('whsec_')) {
        const secret = Buffer.from(key.slice('whsec_'.length), 'base64');
        const expected = createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(body).digest();
        return expected.length === signature.length && timingSafeEqual(expected, signature);
      }
      return false; // a scheme this program does not know
    });
  });
}

function publicKey(key) {
  const raw = Buffer.from(key.slice('whpk_'.length), 'base64');
  return createPublicKey({ key: Buffer.concat([ED25519_DER_START, raw]), format: 'der', type: 'spki' });
}
