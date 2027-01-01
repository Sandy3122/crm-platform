// The words of the WhatsApp settings that need no record word (M4-10), kept apart from the React files so a plain-node
// test can load them. Every refusal code the server can give is told in plain words, and none of them blames a cause
// the client cannot know.
import { i18n } from '@lingui/core';
import { t } from '../../records/t';
import type {
  BlockedReason,
  CategoryWhy,
  ErrorCode,
  Preference,
  RequestKind,
  WindowName,
} from './whatsapp-rules';

/** Text in the middle of a sentence that must keep its own direction (a number, a date, a count) in a right-to-left page. */
export const isolate = (text: string): string => `\u2068${text}\u2069`;
/** A phone number inside a sentence or a title: always left to right. */
export const ltr = (text: string): string => `\u2066${text}\u2069`;

/** Minutes after midnight as a time of day in the active language, 24-hour like every other time on these pages. */
export function minuteLabel(minutes: number): string {
  return new Intl.DateTimeFormat(i18n.locale || undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
  }).format(new Date(minutes * 60_000));
}

export function errorCodeWords(code: ErrorCode | null, kind: RequestKind = 'connect'): string {
  switch (code) {
    case 'keys_refused':
      return kind === 'connect'
        ? t(
            'whatsapp.error.keysRefusedConnect',
            'Gallabox says the API key or the API secret is not valid. Copy both again from Gallabox and try again.',
          )
        : t(
            'whatsapp.error.keysRefusedLater',
            'Gallabox refused the keys saved for this number. Register the webhook again, or connect the number again with new keys.',
          );
    case 'channel_unavailable':
      return t(
        'whatsapp.error.channelUnavailable',
        'This channel is not available. It may not exist in this account or may already be linked to another system.',
      );
    case 'provider_failed':
      return kind === 'connect'
        ? t(
            'whatsapp.error.providerFailedConnect',
            'Gallabox could not be reached, or it did not finish the connection. Nothing was saved. Try again in a few minutes.',
          )
        : t(
            'whatsapp.error.providerFailed',
            'Gallabox did not answer properly. Nothing was changed. Try again in a few minutes.',
          );
    case 'invalid_input':
      return t(
        'whatsapp.error.invalidInput',
        'Some of the details were not accepted. Check them and try again.',
      );
    case 'not_found':
      return kind === 'connect'
        ? t(
            'whatsapp.error.connectNotFound',
            'The number could not be connected. Check the account ID and the channel ID in Gallabox, and that you can still manage integrations, then try again.',
          )
        : t('whatsapp.error.notFound', 'This connection could not be found. It may have been removed.');
    case null:
      return t('whatsapp.error.unknown', 'The request failed. Try again.');
  }
}

export function pendingWords(kind: RequestKind): string {
  switch (kind) {
    case 'connect':
      return t('whatsapp.pending.connect', 'Connecting…');
    case 'pause':
      return t('whatsapp.pending.pause', 'Pausing…');
    case 'resume':
      return t('whatsapp.pending.resume', 'Resuming…');
    case 'rotate':
      return t('whatsapp.pending.rotate', 'Registering the webhook again…');
    case 'remove':
      return t('whatsapp.pending.remove', 'Removing…');
  }
}

export function doneWords(kind: RequestKind): string {
  switch (kind) {
    case 'connect':
      return t('whatsapp.done.connect', 'Number connected');
    case 'pause':
      return t('whatsapp.done.pause', 'Connection paused');
    case 'resume':
      return t('whatsapp.done.resume', 'Connection resumed');
    case 'rotate':
      return t('whatsapp.done.rotate', 'Webhook registered again');
    case 'remove':
      return t('whatsapp.done.remove', 'Connection removed');
  }
}

export function failedWords(kind: RequestKind): string {
  switch (kind) {
    case 'connect':
      return t('whatsapp.failed.connect', 'The number could not be connected');
    case 'pause':
      return t('whatsapp.failed.pause', 'The connection could not be paused');
    case 'resume':
      return t('whatsapp.failed.resume', 'The connection could not be resumed');
    case 'rotate':
      return t('whatsapp.failed.rotate', 'The webhook could not be registered again');
    case 'remove':
      return t('whatsapp.failed.remove', 'The connection could not be removed');
  }
}

export function blockedWords(reason: BlockedReason | null): string | null {
  switch (reason) {
    case null:
      return null;
    case 'awaiting_platform_category':
      return t(
        'whatsapp.blocked.awaitingSync',
        'Its category is taken from WhatsApp at the next check. You can set it yourself now if you prefer.',
      );
    case 'not_approved':
      return t(
        'whatsapp.blocked.notApproved',
        'WhatsApp has not approved this template, so it cannot be sent.',
      );
    case 'recategorized_to_marketing':
      return t(
        'whatsapp.blocked.recategorized',
        'WhatsApp moved this template to Marketing, so it is held back from people who have not agreed to marketing messages.',
      );
  }
}

export function whyWords(why: CategoryWhy): string {
  switch (why) {
    case 'waiting':
      return t('whatsapp.why.waitingSync', 'Taken from WhatsApp at the next check');
    case 'platform_set':
      return t('whatsapp.why.platformSet', 'Set in the CRM');
    case 'follows_provider':
      return t('whatsapp.why.followsProvider', 'Same as WhatsApp’s category');
    case 'recategorized':
      return t('whatsapp.why.recategorized', 'WhatsApp’s category replaced yours');
  }
}

export const categoryWord = (c: 'transactional' | 'marketing'): string =>
  c === 'marketing'
    ? t('whatsapp.category.marketing', 'Marketing')
    : t('whatsapp.category.transactional', 'Transactional');

export function templateStatusWord(s: 'APPROVED' | 'PAUSED' | 'DISABLED' | 'REJECTED' | 'PENDING'): string {
  switch (s) {
    case 'APPROVED':
      return t('whatsapp.templateStatus.approved', 'Approved');
    case 'PAUSED':
      return t('whatsapp.templateStatus.paused', 'Paused');
    case 'DISABLED':
      return t('whatsapp.templateStatus.disabled', 'Disabled');
    case 'REJECTED':
      return t('whatsapp.templateStatus.rejected', 'Rejected');
    case 'PENDING':
      return t('whatsapp.templateStatus.pending', 'In review');
  }
}

export function preferenceWord(p: Preference): string {
  switch (p) {
    case 'any':
      return t('whatsapp.pref.any', 'Any time');
    case 'morning':
      return t('whatsapp.pref.morning', 'Morning');
    case 'afternoon':
      return t('whatsapp.pref.afternoon', 'Afternoon');
    case 'evening':
      return t('whatsapp.pref.evening', 'Evening');
  }
}

export const windowWord = (w: WindowName): string => preferenceWord(w);

export function checklistWords(item: string): string {
  switch (item) {
    case 'bots':
      return t('whatsapp.check.bots', 'Chatbots are turned off');
    case 'auto_reply':
      return t('whatsapp.check.autoReply', 'Automatic replies are turned off');
    case 'welcome_message':
      return t('whatsapp.check.welcome', 'The welcome message is turned off');
    case 'away_message':
      return t('whatsapp.check.away', 'The away message is turned off');
    case 'working_hours':
      return t('whatsapp.check.hours', 'Working-hours replies are turned off');
    case 're_engagement':
      return t('whatsapp.check.reEngagement', 'Re-engagement messages are turned off');
    case 'assignment_rules':
      return t('whatsapp.check.assignment', 'Assignment rules are turned off');
    case 'agent_inbox':
      return t('whatsapp.check.agentInbox', 'Gallabox’s own agent inbox is not used');
    case 'opt_in_out_update':
      return t('whatsapp.check.optUpdate', 'Opt-in and opt-out status updates are turned off');
    case 'opt_in_out_reply':
      return t('whatsapp.check.optReply', 'Opt-in and opt-out reply messages are turned off');
    default:
      return t('whatsapp.check.other', 'Another Gallabox setting is turned off');
  }
}

/** M15-S8: which Gallabox servers an account is on. */
export type Region = 'default' | 'ae';

export function regionWords(region: Region | undefined): string {
  return region === 'ae'
    ? t('whatsapp.region.ae', 'UAE (United Arab Emirates)')
    : t('whatsapp.region.default', 'Standard');
}

export const regionLabel = (): string => t('whatsapp.region.label', 'Gallabox region');

export const regionHint = (): string =>
  t('whatsapp.region.help', 'Choose UAE only if Gallabox told you your account is on its UAE servers.');
