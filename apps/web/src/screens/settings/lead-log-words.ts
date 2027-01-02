// The words of the Lead log (M15-L5). Every sentence goes through the i18n layer. A code the API sends (`bad_signature`,
// `lead_not_identified`) is never shown on its own: each is told in plain words, and a code this file does not know gets
// one general line. A record is a word of the business (entityLabel), never "clinic" or "patient". Apart from the React
// files so a plain-node test can load them.
import { formatDateTime } from '@/lib/format';
import { i18n } from '@/lib/i18n';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { isolate } from './lead-forms-meta-words';
import type {
  DismissResult,
  LeadLogDetail,
  LeadLogRow,
  LogResult,
  LogStep,
  SendAgainResult,
  SourceKind,
} from './lead-log-rules';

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
    case 'website_tracking':
      return t('leadLog.source.tracking', 'Website tracking');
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
    case 'no_lead':
      return t('leadLog.result.noLead', 'Received, no {lead} needed', { lead: leadWord() });
  }
}

/** The short word of the status pill (the filter and the details use resultName). */
export function resultShort(result: LogResult): string {
  switch (result) {
    case 'lead_linked':
      return t('leadLog.short.linked', 'Linked');
    case 'no_lead':
      return t('leadLog.short.received', 'Received');
    case 'spam':
      return t('leadLog.short.spam', 'Spam');
    default:
      return resultName(result);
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
    case 'no_mapping':
      return t('leadLog.reason.noMapping', 'No field of the map takes it.');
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
  if (placed === 'visit') return t('leadLog.placed.visit', 'Kept as where it came from');
  if (placed === 'contact') {
    return t('leadLog.placed.contact', 'Placed on the {contact}', { contact: contactWord() });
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

// ---- M15-L6: the list and the log details --------------------------------------------------------------------------

/** "5 minutes ago", in the reader's language. */
export function agoWords(iso: string, now: number = Date.now()): string {
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const abs = Math.abs(seconds);
  const rtf = new Intl.RelativeTimeFormat(i18n.locale || 'en', { numeric: 'auto' });
  if (abs < 45) return rtf.format(0, 'second');
  if (abs < 3600) return rtf.format(Math.round(seconds / 60), 'minute');
  if (abs < 86_400) return rtf.format(Math.round(seconds / 3600), 'hour');
  return rtf.format(Math.round(seconds / 86_400), 'day');
}

/** Past this the server stops counting (it answers the cap plus one). */
export const TOTAL_CAP = 10_000;

export const totalWords = (count: number): string =>
  count > TOTAL_CAP
    ? t('leadLog.totalMany', 'All logs ({count, number}+)', { count: TOTAL_CAP })
    : t('leadLog.total', 'All logs ({count, number})', { count });

/** The real keeping times (PADR-106 and the WhatsApp clearing): the list 90 days, what arrived less. */
export const keptWords = (): string =>
  t(
    'leadLog.kept',
    'The list is kept for 90 days. What arrived is kept for up to 30 days (a website tracking visit for 7 days), or until it becomes a {lead}. After that only this summary stays.',
    { lead: leadWord() },
  );

export const showingWords = (first: number, last: number, total: number | null): string =>
  total !== null && total > TOTAL_CAP
    ? t('leadLog.showingOfMany', 'Showing {first, number} to {last, number} of more than {total, number}', {
        first,
        last,
        total: TOTAL_CAP,
      })
    : total === null
      ? t('leadLog.showing', 'Showing {first, number} to {last, number}', { first, last })
      : t('leadLog.showingOf', 'Showing {first, number} to {last, number} of {total, number}', {
          first,
          last,
          total,
        });

export const pageWords = (page: number): string => t('leadLog.page', 'Page {page, number}', { page });

/** "202": what we answered the sender. */
export const httpWords = (status: number): string =>
  t('leadLog.http', 'HTTP {status}', { status: String(status) });

const deliveryWord = (status: string | null): string => {
  switch (status) {
    case 'sent':
      return t('leadLog.delivery.sent', 'sent');
    case 'delivered':
      return t('leadLog.delivery.delivered', 'delivered');
    case 'read':
      return t('leadLog.delivery.read', 'read');
    case 'failed':
      return t('leadLog.delivery.failed', 'failed');
    default:
      return t('leadLog.delivery.other', 'updated');
  }
};

/** The plain first part of the response message of a row. */
export function summaryWords(r: LeadLogRow): string {
  if (r.kind === 'count') return countWords(r.result, r.count);
  const s = r.summary;
  if (r.source.kind === 'website_tracking') {
    return t('leadLog.summary.tracking', 'A visit is waiting for its WhatsApp chat');
  }
  if (r.source.kind === 'whatsapp' && s?.event === 'status') {
    return t('leadLog.summary.status', 'Message {status}', { status: deliveryWord(s.notice_status) });
  }
  if (r.source.kind === 'whatsapp' && r.result === 'no_lead') {
    return s?.event === 'message'
      ? t('leadLog.summary.message', 'Message received')
      : t('leadLog.summary.event', 'Update received');
  }
  if (r.reason && (r.result === 'failed' || r.result === 'waiting' || r.result === 'refused')) {
    return reasonWords(r.reason, r.result);
  }
  return resultName(r.result);
}

/** The start of what arrived, without a value: the field names, a Meta form and lead id, the landing page. */
export function payloadStart(r: LeadLogRow): string | null {
  const s = r.summary;
  if (!s) return null;
  const parts: string[] = [];
  if (s.landing_page) parts.push(s.landing_page);
  if (s.page_name) parts.push(t('leadLog.start.page', 'Page {name}', { name: s.page_name }));
  if (s.form_id) parts.push(t('leadLog.start.form', 'form {id}', { id: s.form_id }));
  if (s.lead_ref) parts.push(t('leadLog.start.ref', 'Meta id {id}', { id: s.lead_ref }));
  if (s.field_names && s.field_names.length > 0) parts.push(listWords(s.field_names));
  return parts.length > 0 ? parts.reduce((a, b) => partsWords(a, b)) : null;
}

/** Names as a list in the reader's language ("a, b and c"). */
export const listWords = (names: readonly string[]): string =>
  new Intl.ListFormat(i18n.locale || undefined, { style: 'short', type: 'unit' }).format(names);

/** Two parts of one line, with the separator the message gives. */
export const partsWords = (a: string, b: string): string => t('leadLog.parts', '{a} · {b}', { a, b });

/** A status and the HTTP code we answered ("Failed · 202"). */
export const withHttpWords = (http: number): string =>
  t('leadLog.withHttp', '· {http}', { http: String(http) });

/** Where a field went and why ("Kept but not placed · No field of the map takes it"). */
export const placedReasonWords = (placed: string, reason: string): string =>
  t('leadLog.placedReason', '{placed} · {reason}', { placed, reason });

export const searchShortWords = (): string => t('leadLog.search.short', 'Type at least 2 characters.');

export function timelineStepName(step: string): string {
  switch (step) {
    case 'received':
      return t('leadLog.tl.received', 'Received');
    case 'queued':
      return t('leadLog.tl.queued', 'Queued for processing');
    case 'running':
      return t('leadLog.tl.running', 'Being processed');
    case 'tried':
      return t('leadLog.tl.tried', 'Tried, will try again');
    case 'processed':
      return t('leadLog.tl.processed', 'Processed');
    case 'failed':
      return t('leadLog.tl.failed', 'Stopped trying');
    case 'dropped':
      return t('leadLog.tl.dropped', 'Dropped');
    case 'done':
      return t('leadLog.tl.done', 'Finished');
    default:
      return t('leadLog.tl.other', 'Update');
  }
}

export type StepTone = 'good' | 'bad' | 'retry' | 'neutral';

/** How a step went (the pill of a step card): a try that will be repeated is not a failure yet. */
export const stepTone = (step: string): StepTone =>
  step === 'failed' || step === 'dropped'
    ? 'bad'
    : step === 'tried'
      ? 'retry'
      : step === 'processed' || step === 'done' || step === 'received'
        ? 'good'
        : 'neutral';

export const stepToneWords = (tone: StepTone): string =>
  tone === 'good'
    ? t('leadLog.tone.good', 'Success')
    : tone === 'bad'
      ? t('leadLog.tone.bad', 'Failed')
      : tone === 'retry'
        ? t('leadLog.tone.retry', 'Will retry')
        : t('leadLog.tone.neutral', 'In progress');

export const updatesWords = (count: number): string =>
  t('leadLog.updates', '{count, plural, one {# update} other {# updates}}', { count });

export const stepOfWords = (n: number, of: number): string =>
  t('leadLog.stepOf', 'Step {n, number} of {of, number}', { n, of });

export const jobWords = (id: string, tries: number | null): string =>
  tries === null
    ? t('leadLog.job', 'Job {id}', { id })
    : t('leadLog.jobTries', 'Job {id} · {tries, plural, one {# try} other {# tries}}', { id, tries });

/** What the "Message" card says when it cannot show what arrived. */
export function payloadStateWords(d: LeadLogDetail): string | null {
  switch (d.payload?.state) {
    case 'hidden':
      return t(
        'leadLog.payload.hidden',
        'A WhatsApp message is shown only to people who may read message text. It is kept, but not shown to you.',
      );
    case 'gone':
      return d.row.lead_id
        ? t(
            'leadLog.payload.moved',
            'It moved onto the {lead} when the {lead} was made, and this copy was deleted.',
            { lead: leadWord() },
          )
        : t('leadLog.payload.gone', 'It is no longer kept: what arrived is deleted after 30 days.');
    case 'erased':
      return t(
        'leadLog.payload.erased',
        'It was removed: the person asked to be erased, or a WhatsApp message passed its 30 days.',
      );
    case 'none':
    case undefined:
      return t('leadLog.payload.none', 'Nothing of what arrived is kept for this kind of entry.');
    default:
      return null;
  }
}

export const maskedWords = (count: number): string =>
  t(
    'leadLog.payload.masked',
    '{count, plural, one {# value is} other {# values are}} shown as [hidden]: a sensitive field, a click id, a visitor id, a secret or a link.',
    { count },
  );

export const searchHelpWords = (): string =>
  t('leadLog.search.help', 'Search by phone number, name, campaign, source, form id or Meta id.');
