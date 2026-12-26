// The sentences of "Choose from a list" (M16-14c). Unknown codes end in a neutral sentence; nothing is a stop.
import { ApiError } from '@/api/errors';
import { t } from '@/records/t';

export const widerWords = (): string =>
  t(
    'ads.google.list.wider',
    'To read your accounts, Google asks for wider access and words it as “See, edit, create, and delete your Google Ads accounts”. We only read account names and conversion actions; Google offers no read-only choice.',
  );

export const widerPasskeyWords = (): string =>
  t(
    'ads.google.list.passkey',
    'Google may ask for a passkey for this access. Without one, or if you say no, nothing changes and you can type the numbers instead.',
  );

export const limitNearWords = (): string =>
  t(
    'ads.google.list.limitNear',
    'Google’s daily limit for lists is nearly used up. Typing the numbers still works.',
  );

export const truncatedWords = (): string =>
  t('ads.google.list.truncated', 'The list is cut short. If yours is missing, type its number instead.');

const LIST_WARNINGS: Record<string, () => string> = {
  google_lists_limit_near: limitNearWords,
  not_upload_clicks: () =>
    t(
      'ads.google.list.warn.type',
      'This kind does not take results sent from here. Use one that takes clicks.',
    ),
  short_click_window: () =>
    t('ads.google.list.warn.window', 'Its click window is under 30 days: older clicks are refused.'),
  counts_one_per_click: () =>
    t(
      'ads.google.list.warn.once',
      'It counts one per click: further results for the same click may be dropped.',
    ),
};
export const listWarningWords = (code: string): string =>
  LIST_WARNINGS[code]?.() ??
  t(
    'ads.google.list.warn.other',
    'There is a note about this that this page cannot word yet. Nothing is stopped.',
  );

/** "in 3 hours" for a wait that Google or the server named in seconds. */
const waitWords = (seconds: number): string =>
  seconds >= 3600
    ? t('ads.google.list.hours', '{count, plural, one {# hour} other {# hours}}', {
        count: Math.ceil(seconds / 3600),
      })
    : t('ads.google.list.minutes', '{count, plural, one {# minute} other {# minutes}}', {
        count: Math.max(1, Math.ceil(seconds / 60)),
      });

export type ListFailure =
  | { kind: 'needs_wider' }
  | { kind: 'second_factor' }
  | { kind: 'text'; text: string };

/** What a refused list read means for the person, in words. `needs_wider`: go back to the first step. */
export function listFailure(e: unknown): ListFailure {
  const text = (s: string): ListFailure => ({ kind: 'text', text: s });
  if (!(e instanceof ApiError))
    return text(t('ads.google.list.err.offline', 'We could not reach the server. Try again.'));
  const has = (field: string, code: string) =>
    e.fieldErrors.some((f) => f.field === field && f.code === code);
  if (e.status === 403 && e.code === 'second_factor_required') return { kind: 'second_factor' };
  if (e.status === 429)
    return text(
      e.retryAfter
        ? t(
            'ads.google.list.err.limitFor',
            'Google’s daily limit for lists is used up. Try again in about {wait}. You can still type the numbers.',
            { wait: waitWords(e.retryAfter) },
          )
        : t(
            'ads.google.list.err.limit',
            'Google’s daily limit for lists is used up. Try again later. You can still type the numbers.',
          ),
    );
  if (has('token', 'no_access') || has('token', 'wider_access_missing')) return { kind: 'needs_wider' };
  if (has('account_id', 'two_step_needed') || has('login_account_id', 'two_step_needed'))
    return text(
      t(
        'ads.google.list.err.twoStep',
        'A manager account needs 2-step verification at Google before its accounts can be listed. Turn it on there, or type the numbers.',
      ),
    );
  if (has('account_id', 'not_under_connection') || has('login_account_id', 'not_under_connection'))
    return text(
      t(
        'ads.google.list.err.notUnder',
        'This account is not under the account you are connected with. Choose from a list with the wider access, or type the numbers.',
      ),
    );
  if (e.status === 404)
    return text(
      t('ads.google.list.err.off', 'Lists are not available on this system. You can still type the numbers.'),
    );
  if (e.status === 503)
    return text(
      t(
        'ads.google.list.err.noAnswer',
        'Google did not answer. Try again, or type the numbers. Nothing was changed.',
      ),
    );
  return text(t('ads.google.list.err.other', 'The list could not be read. Try again, or type the numbers.'));
}

/** The kind of a conversion action in words; a kind this page does not know is not shown (the notes say what matters). */
export const actionTypeWords = (type: string): string | null => {
  if (type === 'UPLOAD_CLICKS') return t('ads.google.list.kind.clicks', 'Takes results sent from here');
  if (type === 'AD_CALL') return t('ads.google.list.kind.call', 'Calls from an ad');
  return null;
};
