// The words of the Ads pages Websites and URL values (M16-07). Every sentence goes through the i18n layer. The codes the
// API sends (`personal_name`, `taken`, `reserved_click_id`) are never shown on their own: each is told in plain words.
// Apart from the React files so a plain-node test can load them. A business is "business", a visitor is "visitor", a
// record is a word of the business (entityLabel), never "clinic" or "patient".
import type { ApiError } from '@/api/errors';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { isolate } from '../settings/lead-forms-meta-words';
import type { ConsentMode, NameCheck, WebsiteProblem, WebsiteState } from './rules';

export { isolate };

/** A moment in the reader's own time zone (the zone is the reader's, so it is never named). */
export const when = (iso: string | null | undefined): string =>
  iso ? formatDateTime(iso, Intl.DateTimeFormat().resolvedOptions().timeZone) : '';

/* ---- websites ---- */

export const stateName = (state: WebsiteState): string =>
  state === 'working'
    ? t('ads.websites.state.working', 'Working')
    : state === 'paused'
      ? t('ads.websites.state.paused', 'Paused')
      : t('ads.websites.state.never', 'Not seen yet');

/** What a state means and what to do about it, in a sentence the person can act on. */
export function stateSentence(state: WebsiteState, lastSeenAt: string | null): string {
  switch (state) {
    case 'working':
      return t('ads.websites.state.working.text', 'Working. Last seen {when}.', {
        when: isolate(when(lastSeenAt)),
      });
    case 'paused':
      return t('ads.websites.state.paused.text', 'Paused. New visits are not saved.');
    default:
      return t(
        'ads.websites.state.never.text',
        'Not seen yet. Put the script on your website, then open the website once.',
      );
  }
}

export const modeName = (mode: ConsentMode): string =>
  mode === 'wait'
    ? t('ads.websites.mode.wait', 'Wait for cookie consent')
    : t('ads.websites.mode.immediate', 'Start at once');

export const modeHelp = (mode: ConsentMode): string =>
  mode === 'wait'
    ? t(
        'ads.websites.mode.wait.help',
        'Nothing new is kept in the visitor’s browser until your page says the visitor agreed.',
      )
    : t(
        'ads.websites.mode.immediate.help',
        'The first page a visitor opens is saved at once, before any consent question.',
      );

export const modeNote = (): string => t('ads.websites.mode.note', 'Some countries ask for consent first.');

export function problemWords(p: WebsiteProblem): string {
  if (p.field === 'name') {
    return p.kind === 'required'
      ? t('ads.websites.field.nameRequired', 'Enter a name for this website.')
      : t('ads.websites.field.nameLong', 'Use a shorter name, up to 120 characters.');
  }
  const k = p.kind;
  if (k.kind === 'none') return t('ads.websites.field.originsNone', 'Add at least one website address.');
  if (k.kind === 'tooMany') return t('ads.websites.field.originsMany', 'Use 20 addresses or fewer.');
  if (k.kind === 'bad') {
    return k.why === 'tooLong'
      ? t('ads.websites.field.originLong', 'An address can have up to 200 characters.')
      : t(
          'ads.websites.field.originFormat',
          '{value} is not an address like https://www.example.com. Leave out any path.',
          { value: isolate(k.value) },
        );
  }
  return '';
}

/** The server's own words for a field of a website that it refused (`invalid`), placed under that field. */
export function websiteFieldWords(field: string, code: string): string | null {
  if (code !== 'invalid') return null;
  if (field === 'name') return t('ads.websites.field.nameInvalid', 'This name cannot be used. Try another.');
  if (field === 'allowed_origins')
    return t(
      'ads.websites.field.originsInvalid',
      'Use addresses like https://www.example.com, one to a line, with no repeats.',
    );
  return null;
}

/** The words of a refusal the shared ones do not cover (null: the shared words). */
export function websiteRefusal(error: ApiError): string | null {
  if (error.status === 404) {
    return t(
      'ads.websites.error.gone',
      'This website could not be found. It may have been changed. The page now shows the latest state.',
    );
  }
  if (error.status === 412) {
    return t(
      'ads.websites.error.conflict',
      'Someone changed this while you were editing. Load the newest version. What you typed stays.',
    );
  }
  return null;
}

/* ---- URL values ---- */

export const valueStateName = (state: 'kept' | 'ignored'): string =>
  state === 'kept' ? t('ads.values.state.kept', 'Saved') : t('ads.values.state.ignored', 'Ignored');

export const clickIdBadge = (): string => t('ads.values.click.badge', 'Private: never shown');
export const clickIdHelp = (): string =>
  t('ads.values.click.help', 'Used only to report results back to the ad platform.');
export const personalNameWarning = (): string =>
  t('ads.values.warning.personal', 'This name often holds personal data. You can still save it.');

export function nameWords(check: Exclude<NameCheck, 'ok'>): string {
  switch (check) {
    case 'required':
      return t('ads.values.field.nameRequired', 'Enter the name.');
    case 'reserved':
      return t(
        'ads.values.field.nameReserved',
        'This name comes from a cookie or a message, not from a web address. It cannot be saved here.',
      );
    default:
      return t(
        'ads.values.field.nameFormat',
        'Use small letters, digits and _ only, starting with a letter, up to 64 characters.',
      );
  }
}

/** The server's own words for a code on a URL value, placed under its field. */
export function valueFieldWords(field: string, code: string): string | null {
  if (field === 'name' && code === 'taken')
    return t('ads.values.field.taken', 'This name is already in your list.');
  if (field === 'name' && code === 'reserved_click_id') return nameWords('reserved');
  if (field === 'name' && code === 'limit')
    return t('ads.values.field.limit', 'You have reached the most names a business can have.');
  return null;
}

export function valueRefusal(error: ApiError): string | null {
  if (error.status === 404) {
    return t('ads.values.error.gone', 'This name could not be found. The list now shows the latest state.');
  }
  if (error.status === 412) {
    return t(
      'ads.values.error.conflict',
      'Someone changed this first. The list now shows the latest state; try again.',
    );
  }
  return null;
}

export const leadWord = (): string => lower(entityLabel('inquiry', 'one'));
