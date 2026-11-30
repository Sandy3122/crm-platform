// The words of the Reports screen. Ids look like `reports.<part>.<name>`; the English text is the fallback until the
// catalogues are extracted (records/t.ts). Source names are the Leads screen's own (`leads.source.*`).
import { i18n } from '@lingui/core';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { sourceLabel } from '../lead/shared';
import { monthParts, type RangeProblem } from './range';
import type { Step } from './rows';

/** "Leads, bookings and attendance by Location and month" with the tenant's own record words. */
export const funnelCaption = (): string =>
  t('reports.funnel.caption', '{leads}, {bookings} and attendance by Location and month', {
    leads: entityLabel('inquiry', 'many'),
    bookings: lower(entityLabel('booking', 'many')),
  });

export const reportsIntro = (): string =>
  t('reports.description', '{leads}, {bookings} and attendance by Location and month.', {
    leads: entityLabel('inquiry', 'many'),
    bookings: lower(entityLabel('booking', 'many')),
  });

export const stepWord = (step: Step): string => {
  switch (step) {
    case 'enquiries':
      // the tenant's own word for the record (a Lead by default), never a word written here
      return entityLabel('inquiry', 'many');
    case 'booked':
      return t('reports.step.booked', 'Booked');
    case 'attended':
      return t('reports.step.attended', 'Attended');
  }
};

/** "Mar 2030" for a first-of-month date, in the active language. A value that is not a month reads as empty. */
export function monthLabel(period: string): string {
  const parts = monthParts(period);
  if (!parts) return '';
  return new Intl.DateTimeFormat(i18n.locale || 'en', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(parts.year, parts.month - 1, 1)));
}

/** A Location the lookup cannot name (not listed to this person, or gone). Never its id. */
export const unknownLocation = (): string => t('reports.location.unknown', 'Location not listed');

/** The first-touch source in words; no source at all is "Source not known". */
export const sourceWord = (source: string | null): string =>
  source === null ? t('reports.source.none', 'Source not known') : sourceLabel(source);

export const maturityWord = (months: number): string =>
  t('reports.maturity', '{months, plural, =0 {Created this month} one {# month old} other {# months old}}', {
    months,
  });

export function rangeProblemWord(problem: RangeProblem): string {
  switch (problem) {
    case 'order':
      return t('reports.range.order', 'The first month cannot be after the last month.');
    case 'too_long':
      return t('reports.range.tooLong', 'Choose at most 36 months.');
    case 'invalid':
      return t('reports.range.invalid', 'Choose a month for both fields.');
  }
}
