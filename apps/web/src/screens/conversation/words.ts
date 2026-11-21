// The words of the shared inbox that are not layout (M4-09): refusals of the send path and of the other writes in plain
// language, the delivery state, the 24-hour window. A raw error code is never shown. Pure but for the message helper.
import { i18n } from '@lingui/core';
import { ApiError, problemMessage } from '@/api/errors';
import { label } from '@/nav/labels';
import { num, t } from '@/records/t';

// The person who writes to the clinic. A tenant can rename it through the words seam (nav/labels.ts), so no sentence
// below writes it by hand: it comes in as a placeholder (records/words.test.ts keeps it so).
export const patientWord = (): string => label({ id: 'inbox.word.patient', message: 'patient' });
export const patientsWord = (): string => label({ id: 'inbox.word.patients', message: 'patients' });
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

/** A refusal in words. Unknown codes fall back to the generic wording of the API client, never to the code. */
export function refusalWords(error: unknown): string {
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
    case 'template_not_sendable':
      return t(
        'inbox.refusal.template_not_sendable',
        'This template cannot be sent right now. Pick another.',
      );
    case 'no_connection':
      return t('inbox.refusal.no_connection', 'WhatsApp is not connected for this conversation.');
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
      return t('inbox.refusal.conversation_closed', 'This conversation is resolved. Reopen it first.');
    default:
      return problemMessage(error);
  }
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
  const total = Math.max(0, Math.floor(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0
    ? t('inbox.window.left.hm', '{hours} h {minutes} min left', { hours: num(h), minutes: num(m) })
    : t('inbox.window.left.m', '{minutes} min left', { minutes: num(m) });
}
