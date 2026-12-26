// The words of the Contact's "sharing with ad platforms" panel (M16-11a part 2). Every string goes through t(); the record
// word ("customer", "patient", ...) is the business's own, taken from the labels (`entityLabel`), never written by hand.
// Dates come in already formatted (in the Location's zone) and are wrapped as bidi isolates by the caller.
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { type AdSharing, type Choice, type Source, type YesKind, yesKind } from './ad-sharing-rules';

const one = (): string => lower(entityLabel('contact', 'one'));

export const title = (): string => t('contacts.adSharing.title', 'Sharing with ad platforms');

export const description = (): string =>
  t(
    'contacts.adSharing.description',
    'Whether ad platforms such as Meta and Google may be told what came of this {contact}’s {lead}, for example that they booked. No messages or notes are sent.',
    { contact: one(), lead: lower(entityLabel('inquiry', 'one')) },
  );

export const question = (): string => t('contacts.adSharing.question', 'May ad platforms be told?');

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
    return t('contacts.adSharing.why.none', 'No choice is recorded, so ad platforms may be told.');
  if (data.reason === 'held')
    return t(
      'contacts.adSharing.why.held',
      'This record is under a hold. Nothing is shared while the hold lasts.',
    );
  // the phone or e-mail of the opt-out is not the person's any more, the "no" it left behind still counts
  if (yesKind(data, false) === 'removed_point')
    return t(
      'contacts.adSharing.why.removedPoint',
      'A phone or e-mail with an opt-out was removed from this {contact}. The opt-out still counts, so nothing is shared.',
      { contact: one() },
    );
  if (data.reason === 'marketing_opt_out')
    return t(
      'contacts.adSharing.why.optOut',
      'A phone or e-mail of this {contact} is opted out of marketing messages, so nothing is shared.',
      { contact: one() },
    );
  if (!since)
    return data.state === 'yes'
      ? t('contacts.adSharing.why.yes', 'Yes, recorded earlier.')
      : t('contacts.adSharing.why.no', 'No, recorded earlier.');
  return data.state === 'yes'
    ? t('contacts.adSharing.why.yesSince', 'Yes, recorded {how} on {when}.', since)
    : t('contacts.adSharing.why.noSince', 'No, recorded {how} on {when}.', since);
}

/** A "yes" is on record but does not count while an opt-out or a hold comes first. */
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
    'Nothing more about this {contact} goes to ad platforms, including anything still waiting to go.',
    { contact: one() },
  );

/** What pressing "Record a yes" does, by the situation (`yesKind` in the rules). */
export const yesSentence = (kind: YesKind): string => {
  switch (kind) {
    case 'held':
      return t(
        'contacts.adSharing.record.yes.held',
        'Records the {contact}’s yes. It counts once the hold ends.',
        { contact: one() },
      );
    case 'opt_out':
      return t(
        'contacts.adSharing.record.yes.optOut',
        'Records the {contact}’s yes. It counts once the opt-out from marketing messages ends.',
        { contact: one() },
      );
    case 'removed_point':
      return t(
        'contacts.adSharing.record.yes.removedPoint',
        'Records the {contact}’s yes. It lifts the opt-out kept from a phone or e-mail that was removed, unless another opt-out stands.',
        { contact: one() },
      );
    case 'confirming':
      return t(
        'contacts.adSharing.record.yes.confirm',
        'Confirms the yes that is waiting. Ad platforms may then be told what came of this {contact}, unless a phone or e-mail of theirs is opted out of marketing messages.',
        { contact: one() },
      );
    case 'plain':
      return t(
        'contacts.adSharing.record.yes.help',
        'Ad platforms may be told what came of this {contact}. It does not undo an opt-out from marketing messages.',
        { contact: one() },
      );
  }
};

export const savedToast = (choice: Choice): string =>
  choice === 'yes'
    ? t('contacts.adSharing.saved.yes', 'Recorded: yes')
    : t('contacts.adSharing.saved.no', 'Recorded: no');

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
  t('contacts.adSharing.history', 'All records ({n})', { n });

export const historyChoice = (choice: Choice): string =>
  choice === 'yes' ? t('contacts.adSharing.history.yes', 'Yes') : t('contacts.adSharing.history.no', 'No');

export const notCounted = (): string => t('contacts.adSharing.history.notCounted', 'Waiting, not counted');
