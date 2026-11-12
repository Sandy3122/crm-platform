// Plain data (no components) so rules and unit tests can use it.
/** The source categories the list API's `source_category` filter accepts, in the order a person scans them. */
export const SOURCE_CATEGORIES = [
  'meta_ads',
  'whatsapp_ad',
  'google_ads',
  'website',
  'referral',
  'walk_in',
  'phone',
  'organic_social',
  'other',
  'unknown',
] as const;
export type SourceCategory = (typeof SOURCE_CATEGORIES)[number];
