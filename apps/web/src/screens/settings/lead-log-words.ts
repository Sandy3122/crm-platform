// The words of the Lead log (M15-L5). Every sentence goes through the i18n layer. A code the API sends (`bad_signature`,
// `lead_not_identified`) is never shown on its own: each is told in plain words, and a code this file does not know gets
// one general line. A record is a word of the business (entityLabel), never "clinic" or "patient". Apart from the React
// files so a plain-node test can load them.
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { isolate } from './lead-forms-meta-words';
import type { DismissResult, LogResult, LogStep, SendAgainResult, SourceKind } from './lead-log-rules';

export { isolate };

/** A moment in the reader's own time zone (the zone is the reader's, so it is never named). */
export const when = (iso: string | null | undefined): string =>
  iso ? formatDateTime(iso, Intl.DateTimeFormat().resolvedOptions().timeZone) : '';

const leadWord = (): string => lower(entityLabel('inquiry', 'one'));
const contactWord = (): string => lower(entityLabel('contact', 'one'));

export function sourceKindName(kind: string): string {
  switch (kind as SourceKind) {
    case 'website_form':
      return t('leadLog.source.website', 'Website form');
    case 'server_form':
      return t('leadLog.source.server', 'Server-side form');
    case 'incoming_webhook':
      return t('leadLog.source.webhook', 'Incoming webhook');
    case 'meta_lead_ad':
      return t('leadLog.source.meta', 'Meta ad form');
    case 'whatsapp':
      return t('leadLog.source.whatsapp', 'WhatsApp');
    default:
      return t('leadLog.source.other', 'Other');
  }
}

export function resultName(result: LogResult): string {
  switch (result) {
    case 'lead_made':
      return t('leadLog.result.made', '{lead} made', { lead: entityLabel('inquiry', 'one') });
    case 'lead_linked':
      return t('leadLog.result.linked', 'Linked to an open {lead}', { lead: leadWord() });
    case 'processing':
      return t('leadLog.result.processing', 'Processing');
    case 'waiting':
      return t('leadLog.result.waiting', 'Waiting');
    case 'failed':
      return t('leadLog.result.failed', 'Failed');
    case 'refused':
      return t('leadLog.result.refused', 'Refused');
    case 'spam':
      return t('leadLog.result.spam', 'Spam dropped');
    case 'erased':
      return t('leadLog.result.erased', 'Erased');
    case 'dismissed':
      return t('leadLog.result.dismissed', 'Dismissed');
  }
}

export function customerWords(isNew: boolean | null): string | null {
  if (isNew === null) return null;
  return isNew ? t('leadLog.customer.new', 'New customer') : t('leadLog.customer.returning', 'Returning');
}

/** Spam and refusals are counted by the hour: "12 dropped". Other rows are one entry each. */
export function countWords(result: LogResult, count: number): string {
  if (result === 'spam') {
    return t(
      'leadLog.count.spam',
      '{count, plural, one {# spam entry dropped} other {# spam entries dropped}} this hour',
      { count },
    );
  }
  return t(
    'leadLog.count.refused',
    '{count, plural, one {# entry refused} other {# entries refused}} this hour',
    { count },
  );
}

export function reasonWords(reason: string | null, result?: LogResult): string {
  switch (reason) {
    case null:
      return '';
    case 'lead_not_identified':
    case 'not_identified':
      return t(
        'leadLog.reason.notIdentified',
        'It had no phone number or e-mail the CRM could find. Match the field that holds one, then send it again.',
      );
    case 'payload_unreadable':
      return t('leadLog.reason.unreadable', 'What arrived could not be read.');
    case 'bad_form_entry':
      return t('leadLog.reason.badForm', 'The form entry was not in the shape the CRM expects.');
    case 'sender_unreadable':
      return t('leadLog.reason.sender', 'The sender’s details could not be read.');
    case 'repeat_with_other_content':
      return t(
        'leadLog.reason.repeat',
        'The same id came again with other content. It is kept for you to decide: send it again to use it, or dismiss it.',
      );
    case 'route_disconnected':
      return t('leadLog.reason.disconnected', 'Where it was going was disconnected before it was read.');
    case 'connection_missing':
      return t('leadLog.reason.connection', 'The connection it came through is gone.');
    case 'no_location':
      return t('leadLog.reason.noLocation', 'No Location could be chosen for it.');
    case 'no_lead_wiring':
    case 'unknown_system':
      return t('leadLog.reason.ours', 'This is a problem on our side. We have been told.');
    case 'timeout':
      return t('leadLog.reason.timeout', 'It took too long to process.');
    case 'bad_signature':
      return t('leadLog.reason.signature', 'The signature did not match, so it was not accepted.');
    case 'paused':
      return t('leadLog.reason.paused', 'The source was paused when it arrived.');
    case 'too_large':
      return t('leadLog.reason.large', 'It was larger than the size we accept.');
    case 'rate_limited':
      return t('leadLog.reason.rate', 'Too many arrived at once.');
    case 'honeypot':
      return t('leadLog.reason.honeypot', 'A hidden field that people leave empty was filled in.');
    case 'too_fast':
      return t('leadLog.reason.fast', 'It was sent faster than a person fills in a form.');
    case 'duplicate':
      return t('leadLog.reason.duplicate', 'The same entry had already arrived.');
    default:
      return result === 'failed' || result === 'waiting'
        ? t('leadLog.reason.other', 'It could not become a {lead} yet.', { lead: leadWord() })
        : t('leadLog.reason.otherPlain', 'See the details for what happened.');
  }
}

export function stepName(step: string | null): string {
  switch (step as LogStep | null) {
    case 'received':
      return t('leadLog.step.received', 'Received');
    case 'matching':
      return t('leadLog.step.matching', 'Matching the person');
    case 'creating':
      return t('leadLog.step.creating', 'Making the {lead}', { lead: leadWord() });
    case 'mapping':
      return t('leadLog.step.mapping', 'Placing the answers');
    case 'provider':
      return t('leadLog.step.provider', 'Reading it from the platform');
    default:
      return t('leadLog.step.other', 'Processing');
  }
}

/** How a field of what arrived was placed: `contact.phone`, `inquiry_field:<key>`, `ignored`, `not_placed:<reason>`. */
export function placedWords(placed: string | null): string {
  if (placed === null || placed.startsWith('not_placed')) {
    return t('leadLog.placed.none', 'Kept but not placed');
  }
  if (placed === 'ignored') return t('leadLog.placed.ignored', 'Left out on purpose');
  if (placed.startsWith('contact.')) {
    return t('leadLog.placed.contact', 'Placed on the {contact}', { contact: contactWord() });
  }
  if (placed.startsWith('inquiry')) {
    return t('leadLog.placed.lead', 'Placed on the {lead}', { lead: leadWord() });
  }
  return t('leadLog.placed.other', 'Placed');
}

export function hiddenFieldsWords(count: number): string {
  return t(
    'leadLog.hidden',
    '{count, plural, one {# field name is} other {# field names are}} not shown because it looks like a phone number or an e-mail address.',
    { count },
  );
}

export const valuesHidden = (): string =>
  t('leadLog.values.hidden', 'Values are shown only to people who may see every {contact}.', {
    contact: contactWord(),
  });

export const valuesMadeLead = (): string =>
  t('leadLog.values.lead', 'The values of a {lead} that was made are on the {lead} itself.', {
    lead: leadWord(),
  });

export function keptUntilWords(iso: string | null): string {
  return iso
    ? t('leadLog.kept.until', 'Values kept until {date}', { date: isolate(when(iso)) })
    : t('leadLog.kept.gone', 'The values are no longer kept.');
}

export const nextTryWords = (iso: string): string =>
  t('leadLog.nextTry', 'Next try {when}', { when: isolate(when(iso)) });

export const openLeadWords = (): string => t('leadLog.openLead', 'Open {lead}', { lead: leadWord() });

export function sendAgainWords(result: SendAgainResult): string {
  switch (result) {
    case 'queued':
      return t('leadLog.again.queued', 'It will be tried again in a moment.');
    case 'already_live':
      return t('leadLog.again.live', 'It is already waiting to be tried again.');
    case 'already_made':
      return t('leadLog.again.made', 'It already became a {lead}.', { lead: leadWord() });
    case 'body_gone':
      return t(
        'leadLog.again.gone',
        'What arrived is no longer kept, so it cannot be tried again. You can dismiss it.',
      );
    case 'not_allowed':
      return t('leadLog.again.notAllowed', 'It cannot be tried again.');
  }
}

export function dismissWords(result: DismissResult): string {
  return result === 'dismissed'
    ? t('leadLog.dismiss.done', 'Entry dismissed')
    : t('leadLog.dismiss.notAllowed', 'It cannot be dismissed.');
}

/** A refusal of an action, in words: 403 and 404 are told, the rest uses the shared words (null). */
export function refusalWords(status: number): string | null {
  if (status === 403) {
    return t(
      'leadLog.error.forbidden',
      'You can see this log but not change it. Ask someone who manages integrations.',
    );
  }
  if (status === 404) {
    return t('leadLog.error.gone', 'This entry is gone. The list now shows the latest.');
  }
  return null;
}
