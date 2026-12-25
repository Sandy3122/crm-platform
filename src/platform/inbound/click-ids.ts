// The names of click ids (M16-02, M16-03a; moved here in M16-04 so the platform's form intake reads the same list). THE one
// list: the inquiry module re-exports it (src/modules/inquiry/visit.ts), and the checks on inquiry.touch_click_id and
// inquiry.touch_value hold the same names (a test compares them). A click id is never a URL value and never a form answer:
// it is deleted 90 days after the click, which no other store does.

/** The click ids a visit can carry, besides the WhatsApp click id that comes with the Lead's identifiers. */
export const VISIT_CLICK_IDS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp'] as const;
export type VisitClickId = (typeof VISIT_CLICK_IDS)[number];

/**
 * M16-03a: the click ids of other platforms a business may keep. Such a value is never a URL value: it has a table of its
 * own, which reports and answers never read, and is deleted 90 days after the click.
 */
export const OTHER_CLICK_IDS = [
  'msclkid',
  'ttclid',
  'twclid',
  'li_fat_id',
  'dclid',
  'yclid',
  'srsltid',
  'epik',
  'sccid',
  'irclickid',
  'rdt_cid',
] as const;
export type OtherClickId = (typeof OTHER_CLICK_IDS)[number];

/** The WhatsApp click id: stored with the Lead's identifiers (M16-06), never as a URL value or a form answer. */
export const WHATSAPP_CLICK_ID = 'ctwa_clid';

/** Every name that holds a click id: ours, the WhatsApp one and the other platforms'. */
export const CLICK_ID_NAMES: ReadonlySet<string> = new Set<string>([
  ...VISIT_CLICK_IDS,
  WHATSAPP_CLICK_ID,
  ...OTHER_CLICK_IDS,
]);
