// The words of the Contact's "sharing with ad platforms" panel (M16-11a part 2). Every string goes through t(); the record
// word ("customer", "patient", ...) is the business's own, taken from the labels (`entityLabel`), never written by hand.
// Dates come in already formatted (in the Location's zone) and are wrapped as bidi isolates by the caller.
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import type { AdSharing, Choice, Source } from './ad-sharing-rules';

const one = (): string => lower(entityLabel('contact', 'one'));

export const title = (): string => t('contacts.adSharing.title', 'Sharing with ad platforms');

export const description = (): string =>
  t(
    'contacts.adSharing.description',
    'Whether results about this {contact} may be reported back to ad platforms such as Meta and Google.',
    { contact: one() },
  );

export const question = (): string => t('contacts.adSharing.question', 'Results may go to ad platforms');

/** The one word of the answer: it sits in the badge next to its icon. */
export function stateWord(state: AdSharing['state']): string {
  switch (state) {
    case 'yes':
      return t('contacts.adSharing.state.yes', 'Yes');
    case 'no':
      return t('contacts.adSharing.state.no', 'No');
    case 'none':
      return t('contacts.adSharing.state.none', 'No choice recorded');
  }
}

/** Where a record came from, to follow "since {date}, ...". */
export function howWords(source: Source): string {
  switch (source) {
    case 'staff':
      return t('contacts.adSharing.how.staff', 'by staff');
    case 'api':
      return t('contacts.adSharing.how.api', 'through the API');
    case 'merge':
      return t('contacts.adSharing.how.merge', 'when two records were merged');
    case 'point_removed':
      return t('contacts.adSharing.how.pointRemoved', 'when a phone or e-mail with an opt-out was removed');
    case 'meta_lead_form':
      return t('contacts.adSharing.how.meta', 'in a Meta form');
    case 'website_form':
      return t('contacts.adSharing.how.website', 'in a website form');
    case 'webhook':
      return t('contacts.adSharing.how.webhook', 'by an incoming webhook');
    case 'other':
      return t('contacts.adSharing.how.other', 'by another source');
  }
}

/** The line under the badge: why the answer is what it is, with its date and source when it is the person's own. */
export function whyWords(data: AdSharing, since: { when: string; how: string } | null): string {
  if (data.state === 'none')
    return t('contacts.adSharing.why.none', 'No choice is recorded, so results may be shared.');
  if (data.reason === 'held')
    return t(
      'contacts.adSharing.why.held',
      'This record is under a hold. Nothing is shared while the hold lasts.',
    );
  if (data.reason === 'marketing_opt_out')
    return t(
      'contacts.adSharing.why.optOut',
      'This {contact} opted out of marketing messages, and that comes first.',
      { contact: one() },
    );
  if (!since)
    return data.state === 'yes'
      ? t('contacts.adSharing.why.yes', 'The {contact} said yes.', { contact: one() })
      : t('contacts.adSharing.why.no', 'The {contact} said no.', { contact: one() });
  return data.state === 'yes'
    ? t('contacts.adSharing.why.yesSince', 'Yes since {when}, {how}.', since)
    : t('contacts.adSharing.why.noSince', 'No since {when}, {how}.', since);
}

/** A "yes" is on record but an opt-out from messages (or a hold) comes first. */
export const keptYesWords = (when: string, how: string): string =>
  t(
    'contacts.adSharing.keptYes',
    'A yes from {when}, {how}, is on record. It does not count while the answer above stands.',
    { when, how },
  );

/** A form's "yes" that waits because an earlier "no" stands. */
export const waitingYesWords = (when: string, how: string): string =>
  t(
    'contacts.adSharing.waiting',
    'A yes sent {how} on {when} is waiting. It does not count while the answer is no; staff confirm it by recording a yes.',
    { when, how },
  );

export const recordNo = (): string => t('contacts.adSharing.record.no', 'Record a no');
export const recordYes = (): string => t('contacts.adSharing.record.yes', 'Record a yes');

/** The one sentence under each button: what pressing it does. */
export const noSentence = (): string =>
  t(
    'contacts.adSharing.record.no.help',
    'No result about this {contact} goes to ad platforms any more, also none that is still waiting. It stays until staff record a yes.',
    { contact: one() },
  );

export const yesSentence = (confirming: boolean): string =>
  confirming
    ? t(
        'contacts.adSharing.record.yes.confirm',
        'Confirms the yes that is waiting. Results about this {contact} may go to ad platforms. It does not undo an opt-out from marketing messages.',
        { contact: one() },
      )
    : t(
        'contacts.adSharing.record.yes.help',
        'Results about this {contact} may go to ad platforms. It does not undo an opt-out from marketing messages.',
        { contact: one() },
      );

export const savedToast = (choice: Choice): string =>
  choice === 'yes'
    ? t('contacts.adSharing.saved.yes', 'Yes recorded')
    : t('contacts.adSharing.saved.no', 'No recorded');

export const readOnly = (): string =>
  t(
    'contacts.adSharing.readOnly',
    'You can see this, but only staff who may change {contacts} can record a choice.',
    { contacts: lower(entityLabel('contact', 'many')) },
  );

/** Another person changed the answer while this one was open: the panel already shows the latest. */
export const changedWords = (): string =>
  t(
    'contacts.adSharing.changed',
    'Someone changed this first. The answer above is the latest. Check it, then record your choice again if you still want to.',
  );

export const loading = (): string => t('states.loading', 'Loading');
export const retry = (): string => t('states.error.retry', 'Try again');

export const loadFailed = (): string =>
  t('contacts.adSharing.failed', 'The sharing choice could not be loaded.');

export const historySummary = (n: number): string =>
  t('contacts.adSharing.history', '{n, plural, one {Earlier record (#)} other {Earlier records (#)}}', { n });

export const historyChoice = (choice: Choice): string =>
  choice === 'yes' ? t('contacts.adSharing.history.yes', 'Yes') : t('contacts.adSharing.history.no', 'No');

export const notCounted = (): string => t('contacts.adSharing.history.notCounted', 'Waiting, not counted');
