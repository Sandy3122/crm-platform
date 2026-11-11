// The accessible name of a link that opens a Lead, a Deal, an Activity or another record from a table or a related
// list (WCAG 2.4.4 link purpose, 2.5.3 label in name). The visible text is short (a stage, a date, an amount) and
// several rows can show the same words, so the name starts with exactly what is visible and then adds what tells
// the rows apart: "Test stage 1, lead, created Mar 1, 2030, Test Location Marina". The parts are joined by the
// language's own list rule (Intl.ListFormat, type "unit"), and a part that is missing (no amount for a caller who may
// not read revenue, a Location the caller cannot list) is left out, never written as a blank. Where the data holds
// nothing more, rows can still share a name: nothing is invented to tell them apart.
import { i18n } from '@lingui/core';
import { t } from './t';

/** `visible` first, then the details that are present, joined the way the active language joins a list. */
export function linkName(
  visible: readonly (string | undefined)[],
  details: readonly (string | undefined)[],
): string {
  const parts = [...visible, ...details].filter((p): p is string => Boolean(p));
  return new Intl.ListFormat(i18n.locale || 'en', { type: 'unit', style: 'long' }).format(parts);
}

/** "created Mar 1, 2030": the date as a detail of a name whose visible text is something else. */
export const createdDetail = (date: string): string =>
  t('records.linkName.created', 'created {date}', { date });
