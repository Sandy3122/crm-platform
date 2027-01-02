// The words of the page "WhatsApp > Website tracking" (M15-S7-5). Every sentence goes through the i18n layer. The codes the
// API sends (`parts_not_apart`, `bad_set`) are never shown on their own: each is told in plain words. A curly bracket is never
// written inside a sentence (the message format reads it as a placeholder): examples with brackets are passed in as values.
// Apart from the React files so a plain-node test can load them. A person who owns the business is "you", a customer is
// "customer", a record is a word of the business (entityLabel), never "clinic" or "patient".
import type { ApiError } from '@/api/errors';
import { entityLabel } from '@/nav/labels';
import { lower, num, t } from '@/records/t';
import { isolate } from './lead-forms-meta-words';
import type {
  NameCheck,
  PatternProblem,
  PresetChoice,
  SiteIdSource,
  WaMode,
  WaProblem,
} from './website-tracking-rules';
import { SITE_ID_SHORT_BELOW } from './website-tracking-rules';

const leadWord = (): string => lower(entityLabel('inquiry', 'one'));

/* ---- how the website opens WhatsApp ---- */

export const modeName = (mode: WaMode): string =>
  mode === 'auto'
    ? t('whatsapp.tracking.mode.auto', 'Just add the script')
    : mode === 'site_id'
      ? t('whatsapp.tracking.mode.siteId', 'My site already adds its own visitor ID')
      : t('whatsapp.tracking.mode.marked', 'Only buttons I mark');

export const modeHelp = (mode: WaMode): string =>
  mode === 'auto'
    ? t(
        'whatsapp.tracking.mode.auto.help',
        'The script finds your WhatsApp buttons by itself and adds a short line to the message. Works for most websites.',
      )
    : mode === 'site_id'
      ? t(
          'whatsapp.tracking.mode.siteId.help',
          'Your site or its tracker already puts a visitor ID in the WhatsApp message. We read that ID and change no link and no message.',
        )
      : t(
          'whatsapp.tracking.mode.marked.help',
          'Only buttons your developer marks are tracked. This is the setting every website starts with. Your developer adds a mark to each button.',
        );

/* ---- numbers ---- */

export const numbersLabel = (): string => t('whatsapp.tracking.numbers', 'Your WhatsApp numbers');
export const numbersHelp = (): string =>
  t(
    'whatsapp.tracking.numbers.help',
    'One number to a line, with the country code, for example 15551234567. Only links to these numbers are tracked. Leave it empty to track every WhatsApp number on your website. A “share on WhatsApp” link with no number is never touched.',
  );

/* ---- where the website's own ID lives ---- */

export const sourceName = (source: SiteIdSource): string =>
  source === 'local_storage'
    ? t('whatsapp.tracking.source.local', 'Browser storage (local storage)')
    : source === 'session_storage'
      ? t('whatsapp.tracking.source.session', 'Browser storage (session storage)')
      : source === 'cookie'
        ? t('whatsapp.tracking.source.cookie', 'A cookie')
        : t('whatsapp.tracking.source.global', 'A page variable or function');

export const sourceHelp = (source: SiteIdSource): string =>
  source === 'local_storage'
    ? t('whatsapp.tracking.source.local.help', 'The tracker keeps the ID in the browser under a key name.')
    : source === 'session_storage'
      ? t('whatsapp.tracking.source.session.help', 'The same, but only until the visitor closes the tab.')
      : source === 'cookie'
        ? t('whatsapp.tracking.source.cookie.help', 'The tracker keeps the ID in a cookie with this name.')
        : t(
            'whatsapp.tracking.source.global.help',
            'The page has a variable (or a function with no input) that gives the ID, like myTracker.visitorId.',
          );

export const nameLabel = (source: SiteIdSource): string =>
  source === 'cookie'
    ? t('whatsapp.tracking.name.cookie', 'Cookie name')
    : source === 'global'
      ? t('whatsapp.tracking.name.global', 'Variable or function name')
      : t('whatsapp.tracking.name.storage', 'Storage key');

export const nameHelp = (): string =>
  t(
    'whatsapp.tracking.name.help',
    'Ask your developer or the tracker’s help page for the exact name. Capital letters count.',
  );

export const patternLabel = (): string => t('whatsapp.tracking.pattern', 'What the ID looks like');
export const patternHelp = (): string =>
  t(
    'whatsapp.tracking.pattern.help',
    'The pattern finds the ID inside the customer’s message. Pick a ready-made shape, or write your own and test it below.',
  );

export const presetName = (id: PresetChoice): string =>
  id === 'v_two_parts'
    ? t('whatsapp.tracking.preset.v', 'IDs like v_xxxx_xxxx (used by some trackers)')
    : id === 'uuid'
      ? t('whatsapp.tracking.preset.uuid', 'A long ID with dashes, like 123e4567-e89b-12d3-a456-426614174000')
      : t('whatsapp.tracking.preset.custom', 'I will write my own pattern');

/* ---- the test box ---- */

/** Why a pattern was refused, in plain words. One sentence for every code the API can answer. */
export function patternProblemWords(problem: PatternProblem): string {
  switch (problem) {
    case 'empty':
      return t('whatsapp.tracking.problem.empty', 'Write a pattern first.');
    case 'too_long':
      return t('whatsapp.tracking.problem.tooLong', 'The pattern is too long. Use 200 characters or fewer.');
    case 'not_allowed':
      return t(
        'whatsapp.tracking.problem.notAllowed',
        'The pattern uses something that is not allowed. Use plain letters, digits and signs, a set like {set} and a count like {count}. Do not use groups, bars, stars, plus signs or dots.',
        { set: '[0-9a-z]', count: /* not-a-message */ '{6,}' },
      );
    case 'bad_set':
      return t(
        'whatsapp.tracking.problem.badSet',
        'A set in square brackets is not valid. Write it like {set}, and do not start it with a ^ sign.',
        { set: '[0-9a-z_]' },
      );
    case 'bad_count':
      return t(
        'whatsapp.tracking.problem.badCount',
        'A count is not valid. Write it like {one}, {two} or {three}.',
        {
          one: /* not-a-message */ '{6}',
          two: /* not-a-message */ '{2,5}',
          three: /* not-a-message */ '{6,}',
        },
      );
    case 'too_many_parts':
      return t(
        'whatsapp.tracking.problem.manyParts',
        'The pattern has too many counted parts. Use 8 or fewer.',
      );
    case 'parts_not_apart':
      return t(
        'whatsapp.tracking.problem.partsNotApart',
        'Two counted parts sit next to each other. Put a plain sign between them that neither part can match, like the underscore in {example}.',
        { example: /* not-a-message */ 'v_[0-9a-z]{6,}_[0-9a-z]{1,9}' },
      );
    case 'too_short':
      return t(
        'whatsapp.tracking.problem.tooShort',
        'This pattern could match fewer than 6 characters. An ID needs at least 6.',
      );
    default:
      return t(
        'whatsapp.tracking.problem.tooWide',
        'This pattern could match more than 100 characters. An ID can be at most 100.',
      );
  }
}

export const testTitle = (): string => t('whatsapp.tracking.test.title', 'Test this pattern');
export const testHelp = (): string =>
  t(
    'whatsapp.tracking.test.help',
    'Paste a made-up message that has an ID in it. Do not paste a real customer’s message. Nothing you paste here is saved.',
  );
export const foundWords = (count: number): string =>
  count === 1
    ? t('whatsapp.tracking.test.found.one', 'Found 1 ID in this message:')
    : t('whatsapp.tracking.test.found', 'Found {count} IDs in this message, in the order we try them:', {
        count,
      });
export const nothingFoundWords = (): string =>
  t(
    'whatsapp.tracking.test.none',
    'The pattern is fine, but it finds no ID in this message. Check the message and the pattern.',
  );
/** review L6 (audit L1): a valid pattern that is weak; a warning, never a refusal */
export const patternWarningWords = (w: 'short_ids' | 'digits_only'): string =>
  w === 'short_ids'
    ? t(
        'whatsapp.tracking.test.warnShort',
        'This pattern accepts IDs shorter than {n} characters. Short IDs are easy to guess, so a chat could be tied to the wrong visit.',
        { n: num(SITE_ID_SHORT_BELOW) },
      )
    : t(
        'whatsapp.tracking.test.warnDigits',
        'This pattern accepts IDs made only of numbers. A phone or order number in a message could be taken for an ID.',
      );
export const validWords = (): string =>
  t('whatsapp.tracking.test.valid', 'The pattern is fine. Paste a message above to see what it finds.');

/** The test box could not ask: a refusal or a failure, not a problem with the pattern. */
export function checkFailedWords(error: unknown): string {
  const status = (error as Partial<ApiError> | null)?.status;
  if (status === 403)
    return t(
      'whatsapp.tracking.test.forbidden',
      'You do not have the right to test patterns. Ask an administrator for the right to manage tracking.',
    );
  if (status === 429)
    return t('whatsapp.tracking.test.slow', 'Too many tests in a short time. Wait a moment and try again.');
  return t(
    'whatsapp.tracking.test.failed',
    'We could not test the pattern. Check your connection and try again.',
  );
}

/* ---- the form's own checks ---- */

export function problemWords(p: WaProblem): string {
  if (p.field === 'numbers') {
    return p.kind === 'many'
      ? t('whatsapp.tracking.field.numbersMany', 'Use 10 numbers or fewer.')
      : t(
          'whatsapp.tracking.field.numbersBad',
          '“{value}” is not a number. Write the country code and the number, like 15551234567.',
          { value: isolate(p.value) },
        );
  }
  if (p.field === 'name') return nameProblemWords(p.kind);
  return p.kind === 'required'
    ? t('whatsapp.tracking.field.patternRequired', 'Write or pick a pattern.')
    : patternProblemWords('too_long');
}

export function nameProblemWords(kind: Exclude<NameCheck, 'ok'>): string {
  switch (kind) {
    case 'required':
      return t('whatsapp.tracking.field.nameRequired', 'Enter where your site keeps the ID.');
    case 'too_long':
      return t('whatsapp.tracking.field.nameLong', 'Use 100 characters or fewer.');
    default:
      return t(
        'whatsapp.tracking.field.nameFormat',
        'This name cannot be read by the script. Copy it exactly as your developer wrote it, with no spaces around it.',
      );
  }
}

/** The server's words for a field it refused (`invalid`), placed under that field. */
export function fieldWords(field: string, code: string): string | null {
  if (code !== 'invalid') return null;
  if (field.endsWith('numbers'))
    return t('whatsapp.tracking.server.numbers', 'These numbers cannot be used. Check the country codes.');
  if (field.endsWith('pattern'))
    return t('whatsapp.tracking.server.pattern', 'This pattern cannot be used. Test it in the box below.');
  if (field.endsWith('name') || field.endsWith('site_id'))
    return t(
      'whatsapp.tracking.server.name',
      'This name cannot be used. Check where your site keeps the ID.',
    );
  return null;
}

/* ---- live check ---- */

export const liveTitle = (): string => t('whatsapp.tracking.live.title', '4. Check that it works');
export const liveHelp = (): string =>
  t(
    'whatsapp.tracking.live.help',
    'These times come from your own website. Open it, click your WhatsApp button, send the message, then check again here.',
  );
export const neverSeen = (): string => t('whatsapp.tracking.live.never', 'Not seen yet');
export const scriptSeenLabel = (): string => t('whatsapp.tracking.live.script', 'Script last seen');
export const clickSeenLabel = (): string => t('whatsapp.tracking.live.click', 'Last WhatsApp click seen');
export const matchSeenLabel = (): string => t('whatsapp.tracking.live.match', 'Last chat matched');
export const scriptSeenHelp = (): string =>
  t(
    'whatsapp.tracking.live.script.help',
    'The script loaded on a page of your website. Updated once an hour.',
  );
export const clickSeenHelp = (): string =>
  t('whatsapp.tracking.live.click.help', 'A visitor clicked a WhatsApp button and the click was saved.');
export const matchSeenHelp = (): string =>
  t(
    'whatsapp.tracking.live.match.help',
    'A WhatsApp chat arrived and was tied to a click. The chat then shows where the customer came from.',
  );

export const testStepsTitle = (): string => t('whatsapp.tracking.test.steps', 'Try it yourself');
export const testSteps = (): string[] => [
  t('whatsapp.tracking.test.step1', 'Open your website with the test link below.'),
  t('whatsapp.tracking.test.step2', 'Click your WhatsApp button.'),
  t('whatsapp.tracking.test.step3', 'Send the message from WhatsApp.'),
  t('whatsapp.tracking.test.step4', 'Come back here and press “Check again”.'),
];
export const testLinkNote = (): string =>
  t(
    'whatsapp.tracking.test.link.note',
    'The chat will arrive marked “crm_test”, so you can tell it from a real customer.',
  );

/** The place of the Websites page in the menu, said once and used wherever a sentence points to it. */
export const adsWebsitesName = (): string => t('whatsapp.tracking.adsWebsites', 'Ads, then Websites');

/** review L6: clicks were refused because the ID did not match the pattern; `when` is the time of the last one */
export const refusedClickWords = (when: string): string =>
  t(
    'whatsapp.tracking.live.refused',
    'Some WhatsApp clicks were not saved (the last on {when}) because the visitor ID on your website does not match your pattern. Open your website with the test link below, copy the WhatsApp message it starts, and paste it into the pattern test.',
    { when },
  );
/** the test box: a valid pattern with warnings never gets the green "fine" */
export const weakPatternWords = (): string =>
  t('whatsapp.tracking.test.weak', 'The pattern works. Before you use it:');
/** under a saved custom pattern */
export const savedPatternWarningTitle = (): string =>
  t('whatsapp.tracking.pattern.savedWarnings', 'About your saved pattern:');
export const markedNoClickWords = (): string =>
  t(
    'whatsapp.tracking.live.markedNoClick',
    'The script is on your website, but no WhatsApp click has been saved. With “{marked}” only buttons that carry the mark are tracked. Mark your buttons as in the example above, or choose “{auto}”.',
    { marked: modeName('marked'), auto: modeName('auto') },
  );

export const recommended = (): string => t('whatsapp.tracking.recommended', 'Recommended');

/** The one line on this page that points to the switch for leads from new chats, which lives on the WhatsApp page. */
export const chatLeadsPointer = (): string =>
  t(
    'whatsapp.tracking.chatLeads.pointer',
    'Whether a new chat makes a {lead} is set for the whole business, on the WhatsApp page.',
    { lead: leadWord() },
  );
export const chatLeadsPointerLink = (): string =>
  t('whatsapp.tracking.chatLeads.pointerLink', 'Open the WhatsApp page');
