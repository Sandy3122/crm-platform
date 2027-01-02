// The words of the shared inbox that are not layout (M4-09): refusals of the send path and of the other writes in plain
// language, the delivery state, the 24-hour window. A raw error code is never shown. Pure but for the message helper.
import { i18n } from '@lingui/core';
import { ApiError, problemMessage } from '@/api/errors';
import { entityLabel, label } from '@/nav/labels';
import { lower, num, t } from '@/records/t';

// The person who writes to the business. A tenant can rename it through the words seam (nav/labels.ts), so no sentence
// below writes it by hand: it comes in as a placeholder (records/words.test.ts keeps it so). The default is "customer"
// (owner, 2027-01-01: one CRM for every business); the ids stay, so a tenant's own word keeps working.
export const patientWord = (): string => label({ id: 'inbox.word.patient', message: 'customer' });
export const patientsWord = (): string => label({ id: 'inbox.word.patients', message: 'customers' });
/** The same word at the start of a sentence or a title. */
export const upperFirst = (word: string): string =>
  word.charAt(0).toLocaleUpperCase(i18n.locale || undefined) + word.slice(1);
export const Patient = (): string => upperFirst(patientWord());
export const Patients = (): string => upperFirst(patientsWord());

/** The code of the first field error of a refusal (`bad_request` with `errors[0].code`), else the problem's own code. */
export function refusalCode(error: unknown): string {
  if (!(error instanceof ApiError)) return '';
  return error.fieldErrors[0]?.code ?? error.code;
}

export const outsideWindowWord = (): string =>
  t('inbox.refusal.outside_window', 'The 24-hour window has closed, so only a template can be sent.');

/** A thread with no person behind it any more (erased or detached): nothing can be sent on it. */
export const detachedWords = (): string =>
  t('inbox.detached', 'This conversation is no longer linked to a {patient}, so nothing can be sent on it.', {
    patient: patientWord(),
  });

/** What to do after a message did not reach the person. */
export const failedNextWords = (): string => t('inbox.delivery.failed.next', 'Try again or send a template.');

/**
 * M15-TPL-SEND: why WhatsApp failed a send, in plain words, from its error code (Meta's Cloud API error codes, which
 * Gallabox passes on in its failed-status event). An unknown code is shown as its number, so staff can still look it up.
 */
const WA_FAILURES: Record<number, [string, string]> = {
  131047: [
    'inbox.failure.131047',
    'WhatsApp refused: more than 24 hours since their last message. Send a template.',
  ],
  470: [
    'inbox.failure.131047',
    'WhatsApp refused: more than 24 hours since their last message. Send a template.',
  ],
  132000: ['inbox.failure.132000', 'WhatsApp refused: the template variables do not match.'],
  132012: ['inbox.failure.132000', 'WhatsApp refused: the template variables do not match.'],
  131008: ['inbox.failure.131008', 'WhatsApp refused: a value the template needs is missing.'],
  131009: ['inbox.failure.131009', 'WhatsApp refused: a value in the message is not valid.'],
  132001: ['inbox.failure.132001', 'WhatsApp refused: this template does not exist in this language.'],
  132015: ['inbox.failure.132015', 'WhatsApp refused: this template is paused.'],
  132016: ['inbox.failure.132016', 'WhatsApp refused: this template is disabled.'],
  131026: [
    'inbox.failure.131026',
    'WhatsApp could not deliver it to this number (no WhatsApp, or an old app).',
  ],
  131049: [
    'inbox.failure.131049',
    'WhatsApp held back this marketing message to protect the number. Try later.',
  ],
  131050: ['inbox.failure.131050', 'WhatsApp refused: they stopped marketing messages from this business.'],
  131056: [
    'inbox.failure.131056',
    'WhatsApp refused: too many messages to this number in a short time. Try later.',
  ],
  131042: ['inbox.failure.131042', 'WhatsApp refused: a payment problem on the WhatsApp Business account.'],
};

export function failureWords(errorCode: string | undefined, waCode: number | undefined): string {
  const known = waCode !== undefined ? WA_FAILURES[waCode] : undefined;
  if (known) return t(known[0], known[1]);
  if (waCode !== undefined)
    return t('inbox.failure.code', 'WhatsApp refused it (error {code}).', { code: String(waCode) });
  if (errorCode === 'expired')
    return t('inbox.failure.expired', 'It waited too long to be sent and was dropped.');
  if (errorCode === 'delivery_failed') return t('inbox.failure.delivery', 'WhatsApp did not deliver it.');
  return '';
}

/** "{count} new message(s)" for the polite announcement of messages that arrived while the thread was open. */
export const newMessagesWords = (count: number): string =>
  count === 1
    ? t('inbox.newMessages.one', '1 new message')
    : t('inbox.newMessages.many', '{count} new messages', { count: num(count) });

/** A template's name as a title: the machine name "visit_reminder" reads "Visit reminder". */
export function templateTitle(name: string): string {
  const spaced = name.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return upperFirst(spaced || name);
}

/** A language code ("en", "en_US") as the language's name in the active language; the code itself when it is unknown. */
export function languageName(code: string): string {
  try {
    const name = new Intl.DisplayNames([i18n.locale || 'en'], { type: 'language', fallback: 'none' }).of(
      code.replace(/_/g, '-'),
    );
    return name || code;
  } catch {
    return code;
  }
}

/** A refusal in words. Unknown codes fall back to the generic wording of the API client, never to the code. */
export function refusalWords(error: unknown, opts: { detached?: boolean } = {}): string {
  if (!(error instanceof ApiError))
    return t(
      'form.offline',
      'We could not reach the server. Check your connection and press the button again.',
    );
  switch (refusalCode(error)) {
    case 'outside_window':
      return outsideWindowWord();
    case 'consent_missing':
      return t(
        'inbox.refusal.consent_missing',
        'This {patient} has not agreed to marketing messages, so this template cannot be sent. Pick another.',
        { patient: patientWord() },
      );
    case 'opted_out':
      return t(
        'inbox.refusal.opted_out',
        'This {patient} opted out of marketing messages, so this template cannot be sent. Pick another.',
        { patient: patientWord() },
      );
    case 'template_not_supported':
      return t(
        'inbox.refusal.template_not_supported',
        'This template needs values this screen cannot fill yet. Pick another.',
      );
    case 'header_type':
      return t(
        'inbox.refusal.header_type',
        "This file does not fit the template's header. Choose a photo, a video or a PDF, as the template asks.",
      );
    case 'template_not_sendable':
      return t(
        'inbox.refusal.template_not_sendable',
        'This template cannot be sent right now. Pick another.',
      );
    case 'no_connection':
      // M15-IB: the usual cause is a Location with no number chosen under Integrations > WhatsApp; a thread moved to a
      // Location that sends from another number than the one the person wrote to is refused the same way
      return t(
        'inbox.refusal.no_connection',
        'This Location has no WhatsApp number chosen for sending, or it sends from another number than the one this {patient} wrote to. Ask an admin to choose the number in Integrations > WhatsApp, under "Which number each Location sends from".',
        { patient: patientWord() },
      );
    case 'recipient_mismatch':
      return t(
        'inbox.refusal.recipient_mismatch',
        'The number on this conversation does not match the {patient}. Pick the {patient} again.',
        { patient: patientWord() },
      );
    case 'assignee_cannot_view':
      return t(
        'inbox.refusal.assignee_cannot_view',
        'That person cannot see conversations at this location, so it cannot be assigned to them.',
      );
    // M15-IX: teams, chat tags and sharing
    case 'not_a_team_member':
      return t(
        'inbox.refusal.not_a_team_member',
        'That person is not in this team. Add them to the team first.',
      );
    case 'already_used':
      return t('inbox.refusal.already_used', 'That name is already used. Pick another.');
    case 'in_use':
      return t(
        'inbox.refusal.team_in_use',
        'Automatic sharing at a Location uses this team. Choose another team there first.',
      );
    case 'retired':
      return t('inbox.refusal.retired', 'That tag is retired and cannot be added any more.');
    case 'contact_does_not_use_number':
      return t(
        'inbox.refusal.contact_does_not_use_number',
        'This {patient} does not use this phone number.',
        {
          patient: patientWord(),
        },
      );
    case 'conversation_already_linked':
      return t(
        'inbox.refusal.conversation_already_linked',
        'This conversation already has a {patient}. The latest version is shown.',
        { patient: patientWord() },
      );
    case 'conversation_closed':
      // a thread whose person was erased or detached cannot be reopened: it has words of its own
      if (opts.detached) return detachedWords();
      return t('inbox.refusal.conversation_closed', 'This conversation is resolved. Reopen it first.');
    // M15-IX group B: notes, mentions and files
    case 'mention_cannot_view':
      return t(
        'inbox.refusal.mention_cannot_view',
        'Someone you mentioned cannot see conversations at this location. Remove that mention and try again.',
      );
    case 'type_not_allowed':
      return fileWords('type_not_allowed');
    case 'type_mismatch':
      return t(
        'inbox.refusal.type_mismatch',
        'This file is not what its type says. Check the file and try again.',
      );
    case 'too_big':
      return fileWords('too_big');
    case 'caption_not_allowed':
      return t(
        'inbox.refusal.caption_not_allowed',
        'An audio file cannot have a caption. Clear the text and send again.',
      );
    case 'empty':
      return fileWords('empty');
    default:
      // 413 is a file past the largest size the server reads
      if (error.status === 413) return fileWords('too_big');
      if (error.status === 503 && error.code === 'schema_out_of_range') return notYetWords();
      return problemMessage(error);
  }
}

/** Why a file cannot be sent, in words (the quick check before an upload and the server's own refusal say the same). */
export function fileWords(code: 'type_not_allowed' | 'too_big' | 'empty'): string {
  if (code === 'too_big')
    return t(
      'inbox.refusal.too_big',
      'This file is too big. Photos can be up to 5 MB, other files up to 16 MB.',
    );
  if (code === 'empty') return t('inbox.refusal.empty_file', 'This file is empty.');
  return t(
    'inbox.refusal.type_not_allowed',
    'This type of file cannot be sent. Photos (JPEG, PNG), video, audio, PDF and Office documents can.',
  );
}

/** The feature's data is not set up yet on this server (a rolling update): calm words, not an error. */
export const notYetWords = (): string =>
  t('inbox.notYet', 'This is not available yet. It will be after the next update.');

/** A refusal of "Link to a lead" in words: the lead is the customer's own, open, and the caller may see it. */
export function linkRefusalWords(error: unknown): string {
  if (error instanceof ApiError && refusalCode(error) === 'conversation_subject_mismatch')
    return t(
      'inbox.link.mismatch',
      'That {lead} belongs to another {person}, so it cannot be linked to this conversation.',
      { lead: lower(entityLabel('inquiry', 'one')), person: patientWord() },
    );
  return refusalWords(error);
}

/** 412 and 428: the version the page holds is not the server's. */
export const isStale = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 412 || error.status === 428);

export const staleWords = (): string =>
  t('inbox.conflict', 'Someone else changed this conversation. The latest version is shown. Try again.');

const DELIVERY: Record<string, [string, string]> = {
  queued: ['inbox.delivery.queued', 'Queued'],
  accepted: ['inbox.delivery.accepted', 'Accepted'],
  sent: ['inbox.delivery.sent', 'Sent'],
  delivered: ['inbox.delivery.delivered', 'Delivered'],
  read: ['inbox.delivery.read', 'Read'],
  failed: ['inbox.delivery.failed', 'Failed'],
};

/** "Delivery: Delivered"; an unknown state added later is left out rather than shown as a code. */
export function deliveryWords(status: string | undefined): string | null {
  const known = status ? DELIVERY[status] : undefined;
  if (!known) return null;
  return t('inbox.delivery', 'Delivery: {state}', { state: t(known[0], known[1]) });
}

/** "5 h 20 min left", whole hours then minutes (minutes only under an hour). `minutes` is floored and never negative. */
export function timeLeftWords(minutes: number): string {
  // never "0 min left" while time remains: the last minute reads as less than a minute
  if (minutes > 0 && minutes < 1) return t('inbox.window.left.lt1', 'less than a minute left');
  const total = Math.max(0, Math.floor(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0
    ? t('inbox.window.left.hm', '{hours} h {minutes} min left', { hours: num(h), minutes: num(m) })
    : t('inbox.window.left.m', '{minutes} min left', { minutes: num(m) });
}
