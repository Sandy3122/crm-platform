// What the page "Website tracking" writes besides the website itself (M15-S7-5). The websites and their WhatsApp settings come
// from the Ads data (`../ads/data.ts`, one record, one version). Here: the test box (POST /v1/tracking/websites/pattern-check).
// The test box keeps its answer in the component that asked: a sample message is never put in a query or mutation cache.
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';

type S = components['schemas'];
export type PatternChecked = S['TrackingPatternChecked'];

/**
 * POST /v1/tracking/websites/pattern-check (`tracking.manage`). Writes nothing and stores nothing, so no Idempotency-Key. The
 * sample is sent once and kept nowhere by the server; here it is not kept either.
 */
export async function checkPattern(pattern: string, sample: string): Promise<PatternChecked> {
  return unwrap(
    await api().POST('/v1/tracking/websites/pattern-check', {
      body: { pattern, ...(sample.trim() !== '' ? { sample } : {}) },
    }),
  );
}
