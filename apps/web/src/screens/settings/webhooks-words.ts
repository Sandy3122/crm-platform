// The words of the Webhooks and API usage screens (M12-15). Every sentence goes through the i18n layer; the codes the API
// sends are never shown on their own, except an error code in the usage table, where the code is the thing a developer
// looks for (it sits next to a plain-words line).
import type { ApiError } from '@/api/errors';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { num, t } from '@/records/t';
import { type Shown, splitDuration } from './webhooks-rules';

/** A moment in the reader's own time zone (the zone name is added only when it is not theirs, which here it always is). */
export const when = (iso: string | null | undefined): string =>
  iso ? formatDateTime(iso, Intl.DateTimeFormat().resolvedOptions().timeZone) : '';

/** A code this screen has no words for, as a short phrase: `sync_attention_item` reads "Sync attention item". */
export const plainCode = (code: string): string => {
  const words = code.replaceAll('_', ' ').trim();
  return words ? words.charAt(0).toLocaleUpperCase() + words.slice(1) : code;
};

/* ---- record types and changes ---- */

const RESOURCE: Record<string, () => string> = {
  contact: () => entityLabel('contact'),
  company: () => entityLabel('company'),
  inquiry: () => entityLabel('inquiry'),
  deal: () => entityLabel('deal'),
  task: () => entityLabel('task'),
  booking: () => entityLabel('booking'),
  consent: () => t('settings.webhooks.resource.consent', 'Consents'),
  relationship: () => t('settings.webhooks.resource.relationship', 'Relationships'),
  contact_merge: () =>
    t('settings.webhooks.resource.contactMerge', '{contact} merges', {
      contact: entityLabel('contact', 'one'),
    }),
  referrer: () => t('settings.webhooks.resource.referrer', 'Referrers'),
  conversation: () => t('settings.webhooks.resource.conversation', 'Conversations'),
  booking_service: () =>
    t('settings.webhooks.resource.bookingService', '{booking} services', {
      booking: entityLabel('booking', 'one'),
    }),
  bookable_resource: () => t('settings.webhooks.resource.bookableResource', 'Bookable resources'),
  resource_type: () => t('settings.webhooks.resource.resourceType', 'Resource types'),
  location_schedule: () => t('settings.webhooks.resource.locationSchedule', 'Location schedules'),
  unite_connection: () => t('settings.webhooks.resource.uniteConnection', 'Unite connections'),
  sync_attention_item: () => t('settings.webhooks.resource.syncAttention', 'Items needing attention'),
};

export const resourceWord = (type: string): string => RESOURCE[type]?.() ?? plainCode(type);

const CHANGE: Record<string, () => string> = {
  created: () => t('settings.webhooks.change.created', 'Created'),
  updated: () => t('settings.webhooks.change.updated', 'Changed'),
  merged: () => t('settings.webhooks.change.merged', 'Merged'),
  erased: () => t('settings.webhooks.change.erased', 'Erased'),
  removed_from_scope: () => t('settings.webhooks.change.removed', 'No longer visible'),
};

export const changeWord = (change: string): string => CHANGE[change]?.() ?? plainCode(change);

/** "Contacts: Created, Changed" for one subscription, in a line. */
export const subscriptionLine = (resource: string, changes: readonly string[]): string =>
  t('settings.webhooks.subscription.line', '{record}: {changes}', {
    record: resourceWord(resource),
    changes: changes.map(changeWord).join(', '),
  });

/* ---- states ---- */

export const stateWord = (s: Shown): string => {
  switch (s) {
    case 'healthy':
      return t('settings.webhooks.state.healthy', 'Healthy');
    case 'failing':
      return t('settings.webhooks.state.failing', 'Failing');
    case 'paused':
      return t('settings.webhooks.state.paused', 'Paused');
    case 'disabled':
      return t('settings.webhooks.state.disabled', 'Turned off');
    case 'client_disabled':
      return t('settings.webhooks.state.clientDisabled', 'Client disabled');
  }
};

export const deliveryStateWord = (state: string): string => {
  switch (state) {
    case 'waiting':
      return t('settings.webhooks.delivery.waiting', 'Waiting');
    case 'sending':
      return t('settings.webhooks.delivery.sending', 'Sending');
    case 'delivered':
      return t('settings.webhooks.delivery.delivered', 'Delivered');
    case 'dead':
      return t('settings.webhooks.delivery.dead', 'Not delivered');
    case 'dropped':
      return t('settings.webhooks.delivery.dropped', 'Dropped');
    default:
      return plainCode(state);
  }
};

/** Why the last attempt failed, or why nothing is sent any more (the contract's codes; a new code reads as a phrase). */
export function deliveryErrorWord(code: string | null): string | null {
  switch (code) {
    case null:
      return null;
    case 'http_error':
      return t('settings.webhooks.error.http', 'The receiver answered with an error.');
    case 'redirect_refused':
      return t('settings.webhooks.error.redirect', 'The receiver redirected us. We do not follow redirects.');
    case 'gone':
      return t('settings.webhooks.error.gone', 'The receiver said the address is gone (410).');
    case 'timeout':
      return t('settings.webhooks.error.timeout', 'The receiver did not answer within 15 seconds.');
    case 'interrupted':
      return t('settings.webhooks.error.interrupted', 'Our server stopped while sending. It tries again.');
    case 'endpoint_paused':
      return t('settings.webhooks.error.paused', 'The webhook was paused or turned off.');
    case 'not_visible':
      return t('settings.webhooks.error.notVisible', 'The service client may not see this change.');
    case 'entry_gone':
      return t(
        'settings.webhooks.error.entryGone',
        'The change is older than 30 days and is gone from the feed.',
      );
    default:
      return plainCode(code);
  }
}

/** A duration with its unit, in the active language: "850 ms", "1.2 s". */
export function durationWord(ms: number): string {
  const d = splitDuration(ms);
  return d.unit === 'ms'
    ? t('settings.webhooks.duration.ms', '{value} ms', { value: num(d.value) })
    : t('settings.webhooks.duration.s', '{value} s', { value: num(d.value) });
}

/* ---- refusals ---- */

/** The screen's own words for a field code the add, change, replay and ping routes send. */
export function fieldWords(_field: string, code: string): string | null {
  switch (code) {
    case 'address_invalid':
      return t(
        'settings.webhooks.field.addressInvalid',
        'Use an address that starts with https:// and has a host name. No user name, no password and no port other than 443.',
      );
    case 'address_unusable':
      return t(
        'settings.webhooks.field.addressUnusable',
        'This name does not point to a public address, or it is not in the name service yet. Use a public host name that works.',
      );
    case 'client_disabled':
      return t(
        'settings.webhooks.field.clientDisabled',
        'This service client is disabled. A disabled client cannot come back, so use another one.',
      );
    case 'unknown_resource_type':
    case 'unknown_change_type':
      return t(
        'settings.webhooks.field.unknownType',
        'One of the chosen records or changes is not available. Choose again.',
      );
    case 'delivery_too_old':
      return t(
        'settings.webhooks.field.tooOld',
        'This change is older than 30 days and has left the change feed, so it cannot be sent again.',
      );
    case 'not_replayable':
      return t(
        'settings.webhooks.field.notReplayable',
        'Only a change that was not delivered can be sent again.',
      );
    case 'endpoint_paused':
      return t('settings.webhooks.field.paused', 'This webhook is paused. Enable it first.');
    case 'endpoint_disabled':
      return t('settings.webhooks.field.disabled', 'This webhook is turned off. Enable it first.');
    default:
      return null;
  }
}

/** A refusal that is about the whole request. Null for the default words (api/errors.ts). */
export function refusalWords(error: ApiError): string | null {
  if (error.status === 403 && error.code === 'plan_limit_reached') {
    return t(
      'settings.webhooks.refusal.planLimit',
      'Your plan’s number of webhooks is used up. Delete one you no longer use, or ask your platform operator for a higher limit.',
    );
  }
  if (error.status === 403 && error.code === 'second_factor_required') {
    return t(
      'settings.webhooks.refusal.secondFactor',
      'This needs a second factor verified in the last 10 minutes. Verify it, then press the button again. What you typed is kept.',
    );
  }
  if (error.status === 409 && error.code === 'key_overlap_active') {
    return t(
      'settings.webhooks.refusal.overlap',
      'The old key still works for now. Stop it, or wait until it ends, then make a new key.',
    );
  }
  return null;
}

/** Whether a refusal is the ten-minute second-factor step-up, so the screen offers the way to verify. */
export const isStepUp = (error: ApiError): boolean =>
  error.status === 403 && error.code === 'second_factor_required';

/* ---- usage ---- */

/** A line for the error codes a developer meets most; any other code shows alone. */
export function errorCodeWord(code: string): string | null {
  switch (code) {
    case 'rate_limited':
      return t('settings.apiUsage.code.rateLimited', 'Too many requests in a short time');
    case 'forbidden':
      return t('settings.apiUsage.code.forbidden', 'The client may not do this');
    case 'not_found':
      return t('settings.apiUsage.code.notFound', 'The record does not exist or is not visible');
    case 'precondition_failed':
      return t('settings.apiUsage.code.preconditionFailed', 'Someone changed the record first (If-Match)');
    case 'precondition_required':
      return t('settings.apiUsage.code.preconditionRequired', 'A change was sent without If-Match');
    case 'idempotency_key_reused':
      return t('settings.apiUsage.code.keyReused', 'The same Idempotency-Key with a different request');
    case 'request_in_progress':
      return t('settings.apiUsage.code.inProgress', 'The same request was still running');
    case 'plan_limit_reached':
      return t('settings.apiUsage.code.planLimit', 'A plan limit was reached');
    default:
      return null;
  }
}
