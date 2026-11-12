// The age group of a Contact in words (M1-19). The server decides it (`is_minor`, on the Location's own calendar day
// and age of majority); this only says it. `undefined` = the API omitted it (show no line); `null` = it cannot be
// known: shown as "Not recorded" when there is no date of birth, as "Not known" when there is a date of birth but
// no Location rules, never as adult.
import { num, t } from './t';

export function ageGroupText(
  isMinor: boolean | null | undefined,
  ageOfMajority: number | undefined,
  hasDateOfBirth = false,
): string | null | undefined {
  if (isMinor === undefined) return undefined;
  // unknown with a date of birth on the record means the Location (or its rules) is missing: say it is not
  // known rather than "Not recorded", which would read as missing data next to a date that is there
  if (isMinor === null) return hasDateOfBirth ? t('contacts.age.unknown', 'Not known') : null;
  if (!isMinor) return t('contacts.age.adult', 'Adult');
  return ageOfMajority === undefined
    ? t('contacts.age.minor', 'Minor')
    : t('contacts.age.minorUnder', 'Minor (under {age})', { age: num(ageOfMajority) });
}

/** The badge beside a Contact's name (list and record header): only for a minor, never a badge for "adult". */
export function minorBadge(isMinor: boolean | null | undefined) {
  return isMinor === true
    ? { label: t('contacts.age.minor', 'Minor'), variant: 'warning' as const }
    : undefined;
}
