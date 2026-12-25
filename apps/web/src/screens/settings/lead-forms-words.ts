// The words of the Lead forms settings that need no record word (M5-09), apart from the React files so a plain-node test
// can load them. A reason code is never shown as a code: each is told in plain words with what to do about it.
import { i18n } from '@lingui/core';
import { entityLabel } from '../../nav/labels';
import { lower, t } from '../../records/t';
import { isolate } from './lead-forms-meta-words';
import type {
  Channel,
  ContactField,
  PickKind,
  Reason,
  SharingChoice,
  Touch,
  VisitPart,
} from './lead-forms-rules';

// the one definition is in lead-forms-meta-words.ts (it loads in plain node; this file cannot)
export { isolate };

export function reasonWords(reason: Reason): { title: string; help: string } {
  switch (reason) {
    case 'no_mapping':
      return {
        title: t('leadForms.reason.noMapping.title', 'Not mapped yet'),
        help: t(
          'leadForms.reason.noMapping.help',
          'The form sends this question, but nothing says where its answer goes. Map it to a field, or choose to ignore it.',
        ),
      };
    case 'unknown_option':
      return {
        title: t('leadForms.reason.unknownOption.title', 'Answer not matched to a choice'),
        help: t(
          'leadForms.reason.unknownOption.help',
          'People gave an answer that no choice of the field is matched to. Add the answer to the field’s choices in the mapping.',
        ),
      };
    case 'unknown_location':
      return {
        title: t('leadForms.reason.unknownLocation.title', 'Answer not matched to a Location'),
        help: t(
          'leadForms.reason.unknownLocation.help',
          'People named a clinic that is not matched to a Location. Add the answer to the Location mapping.',
        ),
      };
    case 'extra_value':
      return {
        title: t('leadForms.reason.extraValue.title', 'More answers than the field takes'),
        help: t(
          'leadForms.reason.extraValue.help',
          'The field takes one answer and the form sent more. The first was kept and the others were left out.',
        ),
      };
    case 'checkbox_no_mapping':
      return {
        title: t('leadForms.reason.checkbox.title', 'Tick box not mapped'),
        help: t(
          'leadForms.reason.checkbox.help',
          'A tick box was sent, but it is not mapped as consent. It is never treated as consent until you map it.',
        ),
      };
    case 'consent_without_contact_point':
      return {
        title: t('leadForms.reason.consentNoContact.title', 'Consent without a way to reach the person'),
        help: t(
          'leadForms.reason.consentNoContact.help',
          'The box was ticked, but the form gave no phone number or e-mail for that channel, so no consent was recorded.',
        ),
      };
    case 'duplicate_key':
      return {
        title: t('leadForms.reason.duplicate.title', 'The same question sent twice'),
        help: t(
          'leadForms.reason.duplicate.help',
          'Two questions of one entry had the same key. Give each question its own key on your form.',
        ),
      };
  }
}

/** The button on an unmapped row: some reasons add answers to a mapping that exists, the others make the first mapping. */
export function mapActionWords(reason: Reason): string {
  return reason === 'unknown_option' || reason === 'unknown_location'
    ? t('leadForms.unmapped.addAnswers', 'Add answers to the mapping')
    : t('leadForms.unmapped.map', 'Map this question');
}

/** A list in the active language: "A, B and C". */
export function listWords(items: readonly string[]): string {
  return new Intl.ListFormat(i18n.locale || undefined, { style: 'long', type: 'conjunction' }).format(items);
}

export function kindWords(kind: PickKind): string {
  switch (kind) {
    case 'contact':
      return t('leadForms.kind.contact', 'A field of the {contact}', {
        contact: lower(entityLabel('contact', 'one')),
      });
    case 'inquiry_field':
      return t('leadForms.kind.inquiry', 'A custom field of the {lead}', {
        lead: lower(entityLabel('inquiry', 'one')),
      });
    case 'location':
      return t('leadForms.kind.location', 'The Location');
    case 'consent':
      return t('leadForms.kind.consent', 'Consent to be contacted');
    case 'ad_sharing':
      return t('leadForms.kind.adSharing', 'Sharing with ad platforms');
    case 'ignore':
      return t('leadForms.kind.ignore', 'Ignore this question');
    case 'visit':
      return t('leadForms.kind.visit', 'Ad and website details of the {lead}', {
        lead: lower(entityLabel('inquiry', 'one')),
      });
  }
}

/** What a ticked box means for sharing; the same words in the choice, its help and the summary of a saved mapping. */
export function sharingChoiceWords(choice: SharingChoice): string {
  return choice === 'yes'
    ? t('leadForms.sharing.yes', 'A tick allows sharing')
    : t('leadForms.sharing.no', 'A tick stops sharing');
}

/** The short words of a tick in a saved mapping's summary ("a tick allows sharing"). */
export const sharingTickWords = (choice: SharingChoice): string =>
  choice === 'yes'
    ? t('leadForms.sharing.tick.yes', 'allows sharing')
    : t('leadForms.sharing.tick.no', 'stops sharing');

export function visitPartWords(part: VisitPart): string {
  switch (part) {
    case 'value':
      return t('leadForms.visit.value', 'A URL value, like utm_source');
    case 'click_id':
      return t('leadForms.visit.clickId', 'A click id, like gclid');
    case 'page':
      return t('leadForms.visit.page', 'The page the person landed on');
    case 'referrer':
      return t('leadForms.visit.referrer', 'The site the person came from');
    case 'visitor_id':
      return t('leadForms.visit.visitorId', 'The visitor id of the website script');
    case 'clicked_at':
      return t('leadForms.visit.clickedAt', 'The time of the ad click');
  }
}

export function touchWords(touch: Touch): string {
  return touch === 'first'
    ? t('leadForms.touch.first', 'Keep the first one')
    : t('leadForms.touch.latest', 'Keep the latest one');
}

export function contactFieldWords(field: ContactField): string {
  switch (field) {
    case 'full_name':
      return t('leadForms.contact.fullName', 'Full name');
    case 'first_name':
      return t('leadForms.contact.firstName', 'First name');
    case 'last_name':
      return t('leadForms.contact.lastName', 'Last name');
    case 'phone':
      return t('leadForms.contact.phone', 'Phone number');
    case 'email':
      return t('leadForms.contact.email', 'E-mail');
  }
}

export function channelWords(channel: Channel): string {
  switch (channel) {
    case 'whatsapp':
      return t('leadForms.channel.whatsapp', 'WhatsApp');
    case 'sms':
      return t('leadForms.channel.sms', 'SMS');
    case 'email':
      return t('leadForms.channel.email', 'E-mail');
  }
}

/** What a form is called: its first allowed website, and how many others it has. Never a key. */
export function formName(origins: readonly string[]): string {
  const first = origins[0];
  if (!first) return t('leadForms.name.none', 'Website form');
  let site = first;
  try {
    site = new URL(first).host;
  } catch {
    // an address the server stored is shown as it is
  }
  const more = origins.length - 1;
  return more > 0
    ? t('leadForms.name.more', '{site} and {count, plural, one {# more} other {# more}}', {
        site: isolate(site),
        count: more,
      })
    : isolate(site);
}

export const FORM_PARAM = 'form';
/** The page's own address (the list); the mapping screen is `?form=<id>` on it. */
export const LIST_PATH = '/integrations/lead-forms';
