// Inbound limits and the parking rule for provider webhooks (PADR-081 item 5; M4-01 step 4).
import { createHmac } from 'node:crypto';

/** Largest webhook body read, in bytes. A larger body is refused before it is parsed (default from the M4 plan). */
export const WEBHOOK_BODY_CAP_BYTES = 256 * 1024;

/**
 * Parked notifications hold identifiers only. A message id or a phone number is personal data and can encode one, so
 * it is never stored as it came: it is replaced by a keyed hash (HMAC-SHA256, first 32 hex characters). A plain hash
 * would be reversible for phone numbers (too few possible values); the key is the platform's, passed in by the caller.
 * The same input and key give the same value, so a parked event can still be matched to a later one.
 */
export function parkedIdentifier(value: string, key: string): string {
  if (key.length < 16) throw new Error('parked identifier key is too short');
  // A phone number is the same number with or without a plus sign or spaces (Gallabox sends digits and echoes +digits)
  const canonical = /^\+?[0-9 ]+$/.test(value) ? value.replace(/[+ ]/g, '') : value;
  return createHmac('sha256', key).update(canonical, 'utf8').digest('hex').slice(0, 32);
}
