// The accessible name of a link that opens a Lead, a Deal or another record from a table or a related list
// (WCAG 2.4.4 link purpose, 2.5.3 label in name). The visible text is short (a stage, a date, an amount), and
// several rows can show the same words, so the name adds what tells the rows apart: "Lead, New, created Mar 1,
// 2030, Test Location Marina". Each shape is its own message so a translation can order the parts as its language
// does. A part that is missing (no amount for a caller who may not read revenue, a Location the caller cannot
// list) is left out, never written as a blank. Where the data holds nothing more, rows can still share a name:
// nothing is invented to tell them apart.
import { t } from './t';

export function recordLinkName(parts: {
  /** the record word, from entityLabel() */
  record: string;
  /** the stage or the amount, when the row has one */
  label?: string | undefined;
  /** the created date, already formatted in the Location's zone */
  date: string;
  location?: string | undefined;
}): string {
  const { record, label, date, location } = parts;
  if (label && location) {
    return t('records.linkName.full', '{record}, {label}, created {date}, {location}', {
      record,
      label,
      date,
      location,
    });
  }
  if (label) {
    return t('records.linkName.noLocation', '{record}, {label}, created {date}', { record, label, date });
  }
  if (location) {
    return t('records.linkName.noLabel', '{record}, created {date}, {location}', { record, date, location });
  }
  return t('records.linkName.dateOnly', '{record}, created {date}', { record, date });
}
