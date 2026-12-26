// The words of "fill older leads" and "values waiting for a meaning" (M16-07, A3b). Every sentence goes through the i18n
// layer. Apart from the React files so a plain-node test can load them (fill-words.test.ts). A record is a word of the
// business (entityLabel), never "patient"; a business is "business".
import type { ApiError } from '@/api/errors';
import { entityLabel } from '@/nav/labels';
import { num, t } from '@/records/t';
import { leadsTitle, leadsWord } from './meaning-words';
import { isolate, when } from './words';

/* ---- the button and the dialog ---- */

export const fillButton = (running: boolean): string =>
  running
    ? t('ads.fill.button.running', 'Filling older {leads}…', { leads: leadsWord() })
    : t('ads.fill.button', 'Fill older {leads}', { leads: leadsWord() });

export const fillTitle = (afterSave: boolean): string =>
  afterSave
    ? t('ads.fill.title.after', 'Also fill older {leads}?', { leads: leadsWord() })
    : t('ads.fill.title', 'Fill older {leads}', { leads: leadsWord() });

export const fillIntro = (afterSave: boolean): string =>
  afterSave
    ? t(
        'ads.fill.intro.after',
        'Your meaning works for new {leads} from now on. You can also give it to the {leads} you already have. This uses all your meanings, not only this one.',
        { leads: leadsWord() },
      )
    : t(
        'ads.fill.intro',
        'Give your meanings to the {leads} you already have. This uses all your meanings.',
        { leads: leadsWord() },
      );

export const checkingWords = (): string => t('ads.fill.checking', 'Counting what would change…');

/** Why it is not offered: the right is on every location, and the server says no to anyone who has it for some only. */
export const notOfferedWords = (): string =>
  t(
    'ads.fill.refused',
    'You cannot fill older {leads}. This changes {leads} at every location, so only people who can see {leads} at every location may do it. Ask someone who can.',
    { leads: leadsWord() },
  );

export const errorTitle = (): string =>
  t('ads.fill.error.title', 'We could not count the older {leads}', { leads: leadsWord() });
export const errorHelp = (): string =>
  t('ads.fill.error.help', 'Nothing was changed. Try again in a moment.');

/* ---- the count ---- */

export const countHeadline = (n: number, complete: boolean): string =>
  complete
    ? t(
        'ads.fill.count',
        '{count, plural, one {# {lead} would get a value.} other {# {leads} would get values.}}',
        { count: n, lead: lower1(), leads: leadsWord() },
      )
    : t(
        'ads.fill.count.partial',
        'At least {count, plural, one {# {lead} would get a value.} other {# {leads} would get values.}}',
        { count: n, lead: lower1(), leads: leadsWord() },
      );

const lower1 = (): string => entityLabel('inquiry', 'one').toLocaleLowerCase();

export const scannedLine = (n: number): string =>
  t('ads.fill.scanned', '{count, plural, one {# {lead} was checked.} other {# {leads} were checked.}}', {
    count: n,
    lead: lower1(),
    leads: leadsWord(),
  });

export const partialNote = (): string =>
  t(
    'ads.fill.partial',
    'The check stopped early to stay fast, so the real number may be higher. Filling still goes through all {leads}.',
    { leads: leadsWord() },
  );

export const fieldLine = (label: string | null, count: number): string =>
  label
    ? t('ads.fill.field', '{field}: {count}', { field: isolate(label), count: num(count) })
    : t('ads.fill.field.gone', 'A field that is no longer available: {count}', { count: num(count) });

export const fieldsHeading = (): string => t('ads.fill.fields', 'By field');

export const nothingTitle = (): string => t('ads.fill.nothing.title', 'Nothing to fill');
export const nothingWords = (checked: number): string =>
  t('ads.fill.nothing', 'No older {lead} has an empty field that a meaning can fill. {checked}', {
    lead: lower1(),
    checked: scannedLine(checked),
  });

/** What will change and what will not: said every time, before the button. */
export const willChange = (): string[] => [
  t('ads.fill.will.empty', 'Only empty fields are filled.'),
  t('ads.fill.will.again', 'A field that someone emptied by hand is filled again.'),
];
export const willNot = (): string[] => [
  t('ads.fill.not.typed', 'A field that already has a value is never changed.'),
  t('ads.fill.not.source', 'The source of a {lead} is not changed. Source rules work for new {leads} only.', {
    lead: lower1(),
    leads: leadsWord(),
  }),
  t('ads.fill.not.skipped', '{Leads} under a retention hold, erased or merged are left alone.', {
    Leads: leadsTitle(),
  }),
  t(
    'ads.fill.not.quiet',
    'No message is sent and no automation starts. The time a {lead} was last worked on stays as it was.',
    {
      lead: lower1(),
    },
  ),
];
export const willChangeHeading = (): string => t('ads.fill.will', 'What will change');
export const willNotHeading = (): string => t('ads.fill.willnot', 'What will not change');

/* ---- the actions ---- */

export const startLabel = (): string => t('ads.fill.start', 'Fill older {leads}', { leads: leadsWord() });
export const startPending = (): string => t('ads.fill.starting', 'Starting…');
export const notNow = (): string => t('ads.fill.notNow', 'Not now');
export const closeLabel = (): string => t('ads.fill.close', 'Close');
export const countAgain = (): string => t('ads.fill.again', 'Count again');
export const retryLabel = (): string => t('ads.fill.retry', 'Try again');

/* ---- running, done, stopped ---- */

export const runningTitle = (): string =>
  t('ads.fill.running', 'Filling older {leads}…', { leads: leadsWord() });
export const runningWords = (startedAt: string | null): string =>
  startedAt
    ? t(
        'ads.fill.running.since',
        'Started {when}. It goes on in the background, so you can close this window and keep working. A large business can take a few minutes.',
        { when: isolate(when(startedAt)) },
      )
    : t(
        'ads.fill.running.help',
        'It goes on in the background, so you can close this window and keep working. A large business can take a few minutes.',
      );

export const doneTitle = (): string => t('ads.fill.done', 'Done');
export const doneWords = (finishedAt: string | null): string =>
  finishedAt
    ? t('ads.fill.done.at', 'Finished {when}. The empty fields were filled from your meanings.', {
        when: isolate(when(finishedAt)),
      })
    : t('ads.fill.done.help', 'The empty fields were filled from your meanings.');

export const changedTitle = (): string => t('ads.fill.changed.title', 'A meaning changed, so it stopped');
export const changedWords = (): string =>
  t(
    'ads.fill.changed',
    'Someone changed a meaning while this ran. What was already filled stays. Count again to fill the rest with the new meanings.',
  );
export const failedTitle = (): string => t('ads.fill.failed.title', 'It stopped');
export const failedWords = (): string =>
  t(
    'ads.fill.failed',
    'Something went wrong on our side. What was already filled stays. Starting again is safe: only empty fields change.',
  );

/** The words of a refusal of the start the shared ones do not cover (null: the shared words). */
export function startRefusal(error: ApiError): string | null {
  if (error.code === 'preview_stale')
    return t(
      'ads.fill.stale',
      'A meaning changed after the count, so nothing was filled. Count again to see the new numbers.',
    );
  return null;
}

/* ---- values waiting for a meaning ---- */

export const waitingTab = (): string => t('ads.waiting.tab', 'Waiting for a meaning');
export const waitingTitle = (): string => t('ads.waiting.title', 'Values waiting for a meaning');
export const waitingDescription = (): string =>
  t(
    'ads.waiting.description',
    'Values that came in with a web address and have no meaning yet. Choose a URL value to see them, most {leads} first.',
    { leads: leadsWord() },
  );
export const waitingName = (): string => t('ads.waiting.name', 'URL value');
export const waitingCount = (n: number): string =>
  t('ads.waiting.leads', '{count, plural, one {# {lead}} other {# {leads}}}', {
    count: n,
    lead: lower1(),
    leads: leadsWord(),
  });
export const waitingGive = (): string => t('ads.waiting.give', 'Give a meaning');
export const waitingGiveNamed = (value: string): string =>
  t('ads.waiting.give.named', 'Give a meaning to {value}', { value: isolate(value) });
export const waitingMore = (): string =>
  t(
    'ads.waiting.more',
    'There are more values than shown. Give meanings to these first; the next ones then appear.',
  );
export const waitingPersonal = (n: number): string =>
  t(
    'ads.waiting.personal',
    '{count, plural, one {# value looks like an e-mail address or a phone number and is not shown.} other {# values look like an e-mail address or a phone number and are not shown.}} You can still type a meaning for them.',
    { count: n },
  );
export const waitingEmptyTitle = (): string => t('ads.waiting.empty.title', 'Every value has a meaning');
export const waitingEmpty = (): string =>
  t(
    'ads.waiting.empty',
    'No value of this URL value is waiting. New ones appear here when {leads} bring them.',
    {
      leads: leadsWord(),
    },
  );
export const waitingOmittedTitle = (): string => t('ads.waiting.omitted.title', 'No values to show you');
export const waitingOmitted = (): string =>
  t(
    'ads.waiting.omitted',
    'You see only values from {leads} you may see, and not values that set a field you may not see. None are left for you.',
    { leads: leadsWord() },
  );
export const waitingNoNamesTitle = (): string => t('ads.waiting.noNames.title', 'No URL values yet');
export const waitingNoNames = (): string =>
  t('ads.waiting.noNames', 'Save a URL value first. Then its values show here until they have a meaning.');
export const waitingErrorTitle = (): string => t('ads.waiting.error.title', 'We could not load these values');
export const waitingSearch = (): string => t('ads.waiting.search', 'Search the values');
export const waitingValueHead = (): string => t('ads.waiting.col.value', 'Value');
export const waitingLeadsHead = (): string => t('ads.waiting.col.leads', 'Count');
export const waitingActionsHead = (): string => t('ads.waiting.col.actions', 'Action');

/** The last run stopped while the window was closed: said above the new count. */
export const earlierStopWords = (reason: 'changed' | 'failed'): string =>
  reason === 'changed'
    ? t(
        'ads.fill.earlier.changed',
        'The last fill stopped because someone changed a meaning. What it filled stays. Check the new count, then start again.',
      )
    : t(
        'ads.fill.earlier.failed',
        'The last fill stopped because of a problem on our side. What it filled stays. Check the new count, then start again.',
      );

/** One line by the page button while the last fill is stopped. */
export const stoppedLine = (): string =>
  t('ads.fill.stoppedLine', 'The last fill stopped. Open "Fill older {leads}" to count again.', {
    leads: leadsWord(),
  });
