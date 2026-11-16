// How a row of the Contact search is worded (POST /v1/search, M3-01 and M8-10): shared by the Add person dialog of the
// Calendar and the search box in the top bar, so a person is told apart the same way in both. Only what the API sent is
// written: a null is not shown. Never the whole phone number, never an address.
import { i18n } from '@lingui/core';
import type { components } from '@/api/schema.gen';
import { formatDateOnly, type Place } from '@/lib/format';
import { num, t } from './t';

export type Found = components['schemas']['SearchResult'];

/** The name shown for a row the caller may not read (the API sent no name). */
export const someone = () => t('calendar.attendee.hidden', "Person you can't see");

/**
 * The second line of a row, so two people with one name can be told apart: the last four digits of the primary phone
 * (never the whole number) and the date of birth in the Location's format. Only what the API sent: a null is not shown,
 * and nothing is written when neither came.
 */
export function detailOf(r: Found, place?: Place | null): string {
  const last4 = r.phone_last4
    ? t('calendar.add.phoneEnds', 'ending {digits}', { digits: r.phone_last4 })
    : '';
  const born = r.date_of_birth ? formatDateOnly(r.date_of_birth, place) : '';
  return [last4, born].filter(Boolean).join(' · ');
}

/** What a row is called: the name, else its second line; null when the API sent neither (the row is then not selectable). */
export const titleOf = (r: Found, place?: Place | null): string | null =>
  r.name || detailOf(r, place) || null;

/** "{n} found so far, more to show", in the plural form the language needs (a catalogue may give each form). */
export function foundMore(n: number): string {
  const form = new Intl.PluralRules(i18n.locale || undefined).select(n);
  const count = num(n);
  return form === 'one'
    ? t('calendar.add.foundMore.one', '{count} person found so far, more to show', { count })
    : t(`calendar.add.foundMore.${form}`, '{count} people found so far, more to show', { count });
}
