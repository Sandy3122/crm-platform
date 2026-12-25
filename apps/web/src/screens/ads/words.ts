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

/**
 * What a state means and what to do about it. The state itself ("Working", "Paused") is the badge beside it, so the
 * sentence does not repeat the word.
 */
export function stateSentence(state: WebsiteState, lastSeenAt: string | null): string {
  switch (state) {
    case 'working':
      return t('ads.websites.state.working.sentence', 'Last seen {when}.', {
        when: isolate(when(lastSeenAt)),
      });
    case 'paused':
      return t('ads.websites.state.paused.sentence', 'New visits are not saved.');
    default:
      return t(
        'ads.websites.state.never.sentence',
        'Put the code line on your website, then open the website once.',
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

/* ---- the code line ---- */

export const codeLineTitle = (): string => t('ads.websites.script.title', 'The code line');
export const codeLineHelp = (): string =>
  t(
    'ads.websites.script.where',
    'Put this one line in the head part of every page of your website, or in the “header code” setting of your website builder. A page without it never sees the values in the web address. If somebody else built your website, send them this line.',
  );
export const codeLineTrouble = (): string =>
  t(
    'ads.websites.script.trouble',
    'The key in the line is not a password. If the line does not work, send this page to your web developer.',
  );
/**
 * What a cookie banner runs when the visitor agrees: the same two lines as the runbook (docs/runbooks/website-tracking.md,
 * section 3; words.test.ts keeps them equal). Safe on a page where the script is blocked or missing.
 */
export const CONSENT_LINE = `window.crmTrackingConsent = true;
if (window.crmTracking) window.crmTracking.consent(true);`;
export const consentTitle = (): string => t('ads.websites.consent.title', 'When the visitor agrees');
export const consentHelp = (): string =>
  t(
    'ads.websites.consent.help',
    'Your cookie banner must run this when the visitor agrees, and again on every page once they have agreed. Until then nothing is kept in the browser.',
  );
export const originsHelp = (): string =>
  t(
    'ads.websites.field.origins.help',
    'One to a line, like https://www.example.com. Visits from any other address are not saved. If your website opens both with and without www, add both.',
  );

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

/** Said in the row of a name that is no longer saved: what stops and what stays. */
export const ignoredNote = (): string =>
  t(
    'ads.values.ignored.note',
    'New visits no longer keep this value. Values already saved with a {lead} stay.',
    { lead: leadWord() },
  );
/** A click id that is not saved cannot be reported back: a warning, never a stop. */
export const clickIdIgnoredWarning = (): string =>
  t('ads.values.ignored.clickId', 'Without it, results cannot be reported back to the ad platform.');
export const stoppedToast = (name: string, clickId: boolean): string =>
  clickId
    ? t('ads.values.stopped.clickId', '{name} is no longer saved. {warning}', {
        name: isolate(name),
        warning: clickIdIgnoredWarning(),
      })
    : t('ads.values.stopped', '{name} is no longer saved.', { name: isolate(name) });
export const startedToast = (name: string): string =>
  t('ads.values.started', '{name} will be saved from now on.', { name: isolate(name) });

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

/** The form's page is not among the website's addresses: a warning, never a stop. */
export const formNotOnWebsite = (): string =>
  t(
    'leadForms.embed.website.mismatch',
    'This form’s page is not among this website’s addresses, so its ad may not be saved. Add the address under Ads, Websites.',
  );
