// The one place a message descriptor becomes text on screen. Screens never hard-code a record word: they call
// `label(ENTITY_DEFAULTS.inquiry.many)` or `entityLabel('inquiry')`, so a tenant override (label-overrides.ts)
// reaches every screen at once. Everything goes through i18n; the English default is the fallback message.
import { registerClearable } from '@/api/clear';
import { i18n } from '@/lib/i18n';
import { ENTITY_DEFAULTS, type EntityKey, type Msg } from './entities';
import { overrideFor, resetLabelOverrides } from './label-overrides';

registerClearable(resetLabelOverrides); // logout, tenant switch and an ended session all clear the tenant's words

/** A fixed message in the active language; `values` fill ICU placeholders. No override applies. */
export function msg(m: Msg, values?: Record<string, unknown>): string {
  return i18n._(m.id, values, { message: m.message });
}

/** A navigation or record label: the tenant's own word when one is set, else the translated default. */
export function label(m: Msg): string {
  return overrideFor(m) ?? msg(m);
}

/** The word for a core record: `many` for lists and navigation, `one` for a single record. */
export function entityLabel(key: EntityKey, form: 'one' | 'many' = 'many'): string {
  return label(ENTITY_DEFAULTS[key][form]);
}
