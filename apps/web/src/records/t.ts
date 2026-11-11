// The one translate helper for record screens: `t('contacts.list.title', 'Contacts')` or, with ICU placeholders,
// `t('records.loadedCount', '{count} loaded', { count })`. The English text is the fallback until the catalogues
// are extracted (the open UI0-09 item). It is the same idiom as components/patterns/data-table.tsx.
// Record WORDS (Contact, Lead, Deal, Activity, Company) never go through here: use entityLabel() / label() from
// nav/labels.ts so a tenant's own words reach every screen. Ids look like `<screen>.<part>.<name>`.
import { i18n } from '@lingui/core';

export const t = (id: string, message: string, values?: Record<string, unknown>): string =>
  i18n._(id, values, { message });

/** A whole number in the active language, for counts shown in messages. */
export const num = (n: number): string => new Intl.NumberFormat(i18n.locale || undefined).format(n);

/** A record word in the middle of a sentence ("No leads for this contact yet"), lower-cased for the active language. */
export const lower = (word: string): string => word.toLocaleLowerCase(i18n.locale || undefined);
