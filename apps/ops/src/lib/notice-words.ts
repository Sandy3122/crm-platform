// The words of the notices screen (M17-22), from codes (the server sends codes only). Plain sentence case; "business" and
// "customer", never one industry's words.

import { OpsError } from '@ops/api/client';
import type { Notice, NoticeState } from '@ops/api/notices';
import { countryName, planWord } from '@ops/lib/business-words';
import { i18n } from '@ops/lib/i18n';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';

export function noticeStateWord(state: NoticeState): string {
  switch (state) {
    case 'scheduled':
      return t('ops.notices.state.scheduled', 'Scheduled');
    case 'live':
      return t('ops.notices.state.live', 'Showing');
    case 'ended':
      return t('ops.notices.state.ended', 'Ended');
  }
}

export const noticeStateTone = (state: NoticeState): 'success' | 'secondary' | 'outline' =>
  state === 'live' ? 'success' : state === 'scheduled' ? 'secondary' : 'outline';

/** Who a notice is for, in words: plan and country names, or how many businesses were chosen. */
export function audienceWords(
  n: Pick<Notice, 'audience' | 'planCodes' | 'countryCodes' | 'businessIds'>,
): string {
  switch (n.audience) {
    case 'all':
      return t('ops.notices.audience.allShort', 'Every business');
    case 'plan':
      return n.planCodes.map(planWord).join(', ');
    case 'country':
      return n.countryCodes.map(countryName).join(', ');
    case 'businesses':
      return t(
        'ops.notices.audience.chosenCount',
        '{count, plural, one {# chosen business} other {# chosen businesses}}',
        {
          count: n.businessIds.length,
        },
      );
  }
}

/** Reason codes offered on the notice form (the server takes any lower-case code). Nothing is chosen in advance. */
export function noticeReasons(): { code: string; label: string }[] {
  return [
    { code: 'planned_work', label: t('ops.reason.plannedWork', 'Planned work') },
    { code: 'incident', label: t('ops.reason.incident', 'Something is not working') },
    { code: 'new_feature', label: t('ops.reason.newFeature', 'A new feature') },
    { code: 'policy_change', label: t('ops.reason.policyChange', 'A change to our terms or prices') },
    { code: 'correction', label: t('ops.reason.correction', 'Correcting an earlier entry') },
  ];
}

/** A field's error words from its code. */
export function noticeFieldWord(field: string, code: string): string {
  if (code === 'required') {
    if (field === 'planCodes') return t('ops.notices.field.planRequired', 'Choose at least one plan.');
    if (field === 'countryCodes')
      return t('ops.notices.field.countryRequired', 'Choose at least one country.');
    if (field === 'businessIds') return t('ops.notices.field.businessRequired', 'Add at least one business.');
    if (field === 'audience') return t('ops.notices.field.audienceRequired', 'Choose who sees the notice.');
    return t('ops.field.required', 'Fill this in.');
  }
  switch (code) {
    case 'html_not_allowed':
      return t('ops.notices.field.html', 'Plain text only. Remove the tags in angle brackets.');
    case 'control_characters':
      return field === 'title'
        ? t('ops.notices.field.titleOneLine', 'Keep the title on one line.')
        : t('ops.notices.field.control', 'Remove the hidden characters (tabs or similar).');
    case 'too_long':
      return field === 'title'
        ? t('ops.notices.field.titleLong', 'Keep the title to 120 characters.')
        : t('ops.notices.field.textLong', 'Keep the text to 2,000 characters.');
    case 'before_start':
      return t('ops.notices.field.beforeStart', 'The end must be after the start.');
    case 'in_past':
      return t('ops.notices.field.inPast', 'The end has already passed. Pick a later time.');
    case 'format':
      return t('ops.notices.field.dateTime', 'Enter a date and a time.');
    case 'unknown':
      return t('ops.notices.field.unknown', 'One of these no longer exists. Check the list.');
    case 'too_many':
      return t('ops.notices.field.tooMany', 'Too many in one notice. Split it into two.');
    default:
      return t('ops.field.invalid', 'Check this value.');
  }
}

/** The words for a refused or failed notice action. */
export function noticeProblemWords(e: unknown): string {
  if (e instanceof OpsError && e.code === 'conflict' && e.errors[0]?.code === 'notice_ended')
    return t('ops.notices.problem.ended', 'This notice has already ended. It can no longer be changed.');
  if (e instanceof OpsError && e.code === 'not_found')
    return t('ops.notices.problem.notFound', 'This notice no longer exists. Reload the list.');
  return problemWords(e);
}

/** A moment in the operator's own zone without the zone's name (the table says the zone once, in its column heading). */
export const noticeTimeWord = (iso: string): string =>
  new Intl.DateTimeFormat(i18n.locale || 'en', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso));
