// M16-11b (plan 4.3): the id a platform removes repeats by. HMAC-SHA256 with the lead's random result seed as the key over
// `ad-result:v1`, the platform and the target, each part with its length in front, so two different lists of parts never give
// the same text ("ab" + "c" is not "a" + "bc"). It holds no id of ours: the same at every retry, after a restore and after a move.
// The channel is not a part: one lead's "Lead" for Meta is one event, whichever way it was sent.
import { createHmac } from 'node:crypto';
import type { AdPlatform } from './types.ts';

export const AD_RESULT_EVENT_ID_VERSION = 'ad-result:v1';
const SEED = /^[0-9a-f]{64}$/;

/** Each part as `<length in UTF-8 bytes>:<part>`, joined. */
export function lengthPrefixed(parts: readonly string[]): string {
  return parts.map((p) => `${Buffer.byteLength(p, 'utf8')}:${p}`).join('');
}

/**
 * The event id (64 hex), or null when the seed is missing or is not one (64 lower-case hex, as the database holds it): then
 * nothing is made up. The seed's bytes are the HMAC key; the platform and the target are the message.
 */
export function adResultEventId(
  seed: string | null | undefined,
  platform: AdPlatform,
  target: string,
): string | null {
  if (typeof seed !== 'string' || !SEED.test(seed)) return null;
  return createHmac('sha256', Buffer.from(seed, 'hex'))
    .update(lengthPrefixed([AD_RESULT_EVENT_ID_VERSION, platform, target]), 'utf8')
    .digest('hex');
}

/**
 * The event id of a lead, or why there is none: no seed row at all (the person was erased: `erased`), or a row with no seed (a
 * lead from before result seeds: `no_result_key`).
 */
export function eventIdOrReason(
  seedRow: { seed: string | null } | undefined,
  platform: AdPlatform,
  target: string,
): { eventId: string } | { reason: 'erased' | 'no_result_key' } {
  if (!seedRow) return { reason: 'erased' };
  const eventId = adResultEventId(seedRow.seed, platform, target);
  return eventId ? { eventId } : { reason: 'no_result_key' };
}
