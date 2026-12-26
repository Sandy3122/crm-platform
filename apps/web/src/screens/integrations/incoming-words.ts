// The words of the Incoming webhooks page (M16-07, A4). Every sentence goes through the i18n layer. A code the API sends
// (`wrong_secret`, `lead_not_identified`, `no_contact_field`) is never shown on its own: each is told in plain words with
// what to do about it, and a code this file does not know gets one general line. A record is a word of the business
// (entityLabel), never "clinic" or "patient". Apart from the React files so a plain-node test can load them.
import type { ApiError } from '@/api/errors';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { changedFirstWords } from '@/records/conflict-words';
import { lower, t } from '@/records/t';
import { isolate } from '../settings/lead-forms-meta-words';
import {
  type BodyState,
  type EntryStatus,
  type KnownWarning,
  type Refusal,
  type SourceState,
  warningKind,
} from './incoming-rules';

export { isolate };

/** A moment in the reader's own time zone (the zone is the reader's, so it is never named). */
export const when = (iso: string | null | undefined): string =>
  iso ? formatDateTime(iso, Intl.DateTimeFormat().resolvedOptions().timeZone) : '';

export const leadWord = (): string => lower(entityLabel('inquiry', 'one'));
export const leadsWord = (): string => lower(entityLabel('inquiry', 'many'));
/** The same word at the start of a sentence or a tab name. */
export const leadsTitle = (): string => {
  const w = entityLabel('inquiry', 'many');
  return w.charAt(0).toLocaleUpperCase() + w.slice(1);
};

/* ---- the state of a source ---- */

export function stateName(state: SourceState): string {
  switch (state) {
    case 'waiting_for_test':
      return t('incoming.state.waiting', 'Waiting for a test');
    case 'needs_mapping':
      return t('incoming.state.mapping', 'Needs matching');
    case 'ready':
      return t('incoming.state.ready', 'Ready to switch on');
    case 'active':
      return t('incoming.state.active', 'Active');
    case 'paused':
    case 'paused_no_secret':
      return t('incoming.state.paused', 'Paused');
  }
}

/** What a state means and what to do next, in one sentence. */
export function stateSentence(state: SourceState, lastReceivedAt: string | null): string {
  switch (state) {
    case 'waiting_for_test':
      return t(
        'incoming.state.waiting.text',
        'Send a test from your tool. This page shows it when it arrives.',
      );
    case 'needs_mapping':
      return t('incoming.state.mapping.text', 'We received a test. Now match its fields.');
    case 'ready':
      return t('incoming.state.ready.text', 'The test looks complete. Switch this on to receive {leads}.', {
        leads: leadsWord(),
      });
    case 'active':
      return lastReceivedAt
        ? t('incoming.state.active.text', 'Active. Last {lead} {when}.', {
            lead: leadWord(),
            when: isolate(when(lastReceivedAt)),
          })
        : t('incoming.state.active.none', 'Active. No {lead} has arrived yet.', { lead: leadWord() });
    case 'paused':
      return t('incoming.state.paused.text', 'Paused. New {leads} are refused.', { leads: leadsWord() });
    case 'paused_no_secret':
      return t('incoming.state.noSecret.text', 'Make a new secret before you switch this on.');
  }
}

/** The warning that a delivery was refused, told for what it is. `wrong_secret` can be caused by anyone who knows the address. */
export function refusalWords(code: Refusal, at: string): { title: string; body: string } {
  switch (code) {
    case 'wrong_secret':
      return {
        title: t('incoming.refused.wrong.title', 'A delivery with a wrong secret came'),
        body: t(
          'incoming.refused.wrong.body',
          'It came {when} and was refused. Anyone who knows the address can cause this, so it may not be a fault of your tool. If your tool should be sending {leads}, check that it uses the current secret.',
          { when: isolate(when(at)), leads: leadsWord() },
        ),
      };
    case 'paused':
      return {
        title: t('incoming.refused.paused.title', 'A delivery came while this was paused'),
        body: t(
          'incoming.refused.paused.body',
          'It came {when} and was refused. Switch this on to take {leads} again.',
          { when: isolate(when(at)), leads: leadsWord() },
        ),
      };
    case 'too_large':
      return {
        title: t('incoming.refused.large.title', 'A delivery was too large'),
        body: t(
          'incoming.refused.large.body',
          'It came {when} and was refused. A delivery can hold up to 64 KiB. Ask your tool to send less.',
          { when: isolate(when(at)) },
        ),
      };
    default:
      return {
        title: t('incoming.refused.other.title', 'A delivery was refused'),
        body: t('incoming.refused.other.body', 'It came {when} and was refused.', {
          when: isolate(when(at)),
        }),
      };
  }
}

export function warningWords(code: string): string {
  switch (warningKind(code)) {
    case 'no_contact_field':
      return t(
        'incoming.warning.noContact',
        'No field is matched to a phone number or an e-mail, and the last test had none the CRM knows by name. A {lead} without one cannot be linked to a person.',
        { lead: leadWord() },
      );
    case 'id_field_is_contact':
      return t(
        'incoming.warning.idContact',
        'The id field is a phone number or an e-mail. Two {leads} of one person then count as one.',
        { leads: leadsWord() },
      );
    case 'id_field_not_in_test':
      return t('incoming.warning.idNotInTest', 'The last test had no field with the id path you chose.');
    case 'no_test_received':
      return t('incoming.warning.noTest', 'This was switched on without a test, so no field was checked.');
    default:
      return t(
        'incoming.warning.other',
        'The CRM has a note about this setup that this page cannot word yet.',
      );
  }
}

export const warningTitle = (): string => t('incoming.warning.title', 'Worth checking');
export type { KnownWarning };

/* ---- fields ---- */

export function typeWords(type: string | null): string {
  switch (type) {
    case 'text':
      return t('incoming.type.text', 'Text');
    case 'number':
      return t('incoming.type.number', 'Number');
    case 'boolean':
      return t('incoming.type.boolean', 'Yes or no');
    case 'null':
      return t('incoming.type.null', 'Empty');
    case 'list':
      return t('incoming.type.list', 'List');
    default:
      return t('incoming.type.unknown', 'Typed by hand');
  }
}

/** What the CRM does by itself with a field nobody matched. */
export function automaticWords(automatic: string): string {
  return automatic === 'visit'
    ? t('incoming.automatic.visit', 'The CRM saves it with the ad and website details by itself.')
    : t('incoming.automatic.contact', 'The CRM places it on the {contact} by itself.', {
        contact: lower(entityLabel('contact', 'one')),
      });
}

/** How many names are hidden, and why, and what to do about it. */
export function hiddenFieldsWords(count: number): string {
  return t(
    'incoming.hidden',
    '{count, plural, one {# field name is} other {# field names are}} not shown because it looks like a phone number or an e-mail address. To match one, type its name.',
    { count },
  );
}

export const valuesHidden = (): string =>
  t('incoming.values.hidden', 'Values are shown only to people who may see every {contact}.', {
    contact: lower(entityLabel('contact', 'one')),
  });

export const valuesEnded = (): string =>
  t('incoming.values.ended', 'Saving the matching hides the test values. The field names stay.');

/* ---- stuck leads ---- */

export function entryStatusWords(status: EntryStatus): string {
  switch (status) {
    case 'needs_action':
      return t('incoming.entry.status.needs', 'Needs you');
    case 'waiting':
      return t('incoming.entry.status.waiting', 'Waiting');
    case 'in_progress':
      return t('incoming.entry.status.progress', 'Being processed');
    default:
      return t('incoming.entry.status.unknown', 'Not known');
  }
}

/** Why a delivery is here, in plain words, with what to do. A code this version does not know gets one general line. */
export function entryReasonWords(reason: string | null, system?: string): string {
  switch (reason) {
    case 'lead_not_identified':
      return t(
        'incoming.reason.notIdentified',
        'It has no phone number or e-mail the CRM could find. Match the field that holds one, then try again.',
      );
    case 'payload_unreadable':
      return t(
        'incoming.reason.unreadable',
        'The delivery could not be read. Check what your tool sends. If it cannot be repaired, dismiss it.',
      );
    case 'repeat_with_other_content':
      return t(
        'incoming.reason.repeat',
        'The same id came again, with other content or more than 24 hours later. It is kept for you to decide: try again to use it, or dismiss it.',
      );
    case 'route_disconnected':
      return system === 'meta_leadgen'
        ? t(
            'incoming.reason.disconnected',
            'The Facebook Page was disconnected before this was read. Reconnect it to receive new ones.',
          )
        : system === 'hosted_form'
          ? t(
              'incoming.reason.formDisconnected',
              'The form was disconnected from where its {leads} go before this was read. Connect it again in the form settings.',
              { leads: leadsWord() },
            )
          : t('incoming.reason.routeGone', 'Where this was going was disconnected before it was read.');
    case 'connection_missing':
      return t('incoming.reason.connection', 'The connection it came through is gone.');
    case null:
      return t('incoming.reason.none', 'It has not become a {lead} yet.', { lead: leadWord() });
    default:
      return t('incoming.reason.other', 'It could not become a {lead}. Try again, or dismiss it.', {
        lead: leadWord(),
      });
  }
}

/** The plain words for `kept_until`: until when the delivery is kept, and what that means for trying again. */
export function keptWords(keptUntil: string | null, daysLeft: number | null): string {
  if (keptUntil === null || daysLeft === null) {
    return t('incoming.kept.gone', 'The delivery is deleted. It cannot be tried again. You can dismiss it.');
  }
  return daysLeft === 0
    ? t(
        'incoming.kept.today',
        'The delivery is kept until today, {date}. After that it is deleted and cannot be tried again.',
        { date: isolate(when(keptUntil)) },
      )
    : t(
        'incoming.kept.until',
        'The delivery is kept until {date}, {days, plural, one {# day} other {# days}} from now. After that it is deleted and cannot be tried again.',
        { date: isolate(when(keptUntil)), days: daysLeft },
      );
}

export function bodyWords(body: BodyState): string {
  switch (body) {
    case 'kept':
      return '';
    case 'unreadable':
      return t(
        'incoming.body.unreadable',
        'The delivery is kept but cannot be read, so there are no fields to show. Dismiss it if it cannot be repaired.',
      );
    case 'deleted':
      return t(
        'incoming.body.deleted',
        'The delivery was deleted after 30 days, so nothing is left to try again. Dismiss it to clear it from the list.',
      );
  }
}

export function systemWords(system: string): string {
  return system === 'meta_leadgen'
    ? t('incoming.system.meta', 'Facebook Page')
    : t('incoming.system.hosted', 'Website form');
}

/* ---- refusals of a write, in the screen's words ---- */

export function sourceFieldWords(field: string, code: string): string | null {
  if (field === 'name' && code === 'required') return t('incoming.field.name', 'Enter a name.');
  if (field === 'location_id' && code === 'unknown_location')
    return t('incoming.field.location', 'Choose one of your Locations.');
  if (field === 'request' && code === 'limit_reached')
    return t('incoming.limit', 'You have 100 incoming webhooks. Remove one to add another.');
  if (field === 'id' && code === 'body_deleted')
    return t(
      'incoming.retry.deleted',
      'The delivery is deleted, so it cannot be tried again. Dismiss it instead.',
    );
  return null;
}

/** A webhook that somebody else removed while a sheet or a dialog was open. */
export const removedWords = (): string =>
  t('incoming.error.removed', 'Someone removed this incoming webhook. Close this to go back to the list.');

export function sourceRefusal(error: ApiError): string | null {
  if (error.status === 404) {
    return t('incoming.error.gone', 'This could not be found. The page now shows the latest state.');
  }
  if (error.status === 409 && error.code === 'key_overlap_active') {
    return t('incoming.error.overlap', 'A replaced secret still works. Stop it first, then make a new one.');
  }
  if (error.status === 412) return changedFirstWords();
  return null;
}

export function categoryWords(category: string): string {
  switch (category) {
    case 'website':
      return t('incoming.category.website', 'Website');
    case 'meta_ads':
      return t('incoming.category.meta', 'Meta ads');
    case 'google_ads':
      return t('incoming.category.google', 'Google ads');
    case 'whatsapp_ad':
      return t('incoming.category.whatsapp', 'WhatsApp ad');
    case 'referral':
      return t('incoming.category.referral', 'Referral');
    case 'walk_in':
      return t('incoming.category.walkIn', 'Walk-in');
    case 'phone':
      return t('incoming.category.phone', 'Phone');
    case 'organic_social':
      return t('incoming.category.social', 'Social media');
    default:
      return t('incoming.category.other', 'Other');
  }
}

/** A refused whole-map save, told for the mapping it is about (named by its path from the list that was sent). */
export function mapRefusalWords(path: string, code: string): string {
  return code === 'not_writable' || code === 'unknown'
    ? t(
        'incoming.map.refused.target',
        'The matching of {path} was not saved: where it goes is no longer available (a Location that was removed, for example). Change it, or remove it.',
        { path: isolate(path) },
      )
    : t('incoming.map.refused', 'The matching of {path} was not saved. Check where it goes and try again.', {
        path: isolate(path),
      });
}

/** What Dismiss takes away, said before it is done; when the content is already deleted, only that it leaves the list. */
export const dismissWords = (contentGone: boolean): string =>
  contentGone
    ? t('incoming.dismiss.gone', 'It leaves this list. What it held was already deleted.')
    : t(
        'incoming.dismiss.description',
        'The {lead} in this delivery is not added, and what it holds is deleted now. This cannot be undone. To keep it, match the missing field and press Try again instead.',
        { lead: leadWord() },
      );

/** The answer of Retry or Dismiss, in words; `already_done` is never worded as if this press did it. */
export function actionResultWords(result: string): string {
  switch (result) {
    case 'queued':
      return t('incoming.retry.queued', 'It will be tried again in a moment.');
    case 'already_queued':
      return t('incoming.retry.already', 'It is already waiting to be tried again.');
    case 'dismissed':
      return t('incoming.dismiss.done', 'Delivery dismissed');
    default:
      return t('incoming.retry.done', 'It is already done: it became a {lead} or was dismissed.', {
        lead: leadWord(),
      });
  }
}
