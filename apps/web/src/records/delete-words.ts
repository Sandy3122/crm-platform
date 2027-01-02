// The words of the shared Delete dialog (PADR-107): one line per kind of use the server counts, and for a blocker what to
// do about it. Kinds and counts only: the server never sends a name, and the dialog never shows one but the item's own.
// A kind added later reads as a plain count ("3 other records"), never as its code.
import { entityLabel } from '@/nav/labels';
import type { UsageCount } from './delete-rules';
import { lower, t } from './t';

/** `{count, plural, …}` of a core record, in the business's own words ("42 leads", "1 enquiry"). */
function records(count: number, key: Parameters<typeof entityLabel>[0]): string {
  return t('delete.records', '{count, plural, one {# {one}} other {# {many}}}', {
    count,
    one: lower(entityLabel(key, 'one')),
    many: lower(entityLabel(key, 'many')),
  });
}

/** What one line of the usage is, as a count in plain words. */
export function usageWords(u: UsageCount): string {
  const count = u.count;
  switch (u.kind) {
    case 'contacts':
      return records(count, 'contact');
    case 'leads':
      return records(count, 'inquiry');
    case 'deals':
      return records(count, 'deal');
    case 'tasks':
      return records(count, 'task');
    case 'past_bookings':
      return t(
        'delete.kind.pastBookings',
        '{count, plural, one {# past or cancelled booking} other {# past or cancelled bookings}}',
        { count },
      );
    case 'conversations':
      return t('delete.kind.conversations', '{count, plural, one {# conversation} other {# conversations}}', {
        count,
      });
    case 'draft_automations':
      return t(
        'delete.kind.drafts',
        '{count, plural, one {# draft automation} other {# draft automations}}',
        { count },
      );
    case 'saved_views':
      return t('delete.kind.savedViews', '{count, plural, one {# saved view} other {# saved views}}', {
        count,
      });
    case 'form_field_maps':
      return t(
        'delete.kind.formMaps',
        '{count, plural, one {# lead form mapping} other {# lead form mappings}}',
        { count },
      );
    case 'lead_sources':
      return t(
        'delete.kind.leadSources',
        '{count, plural, one {# incoming lead connection} other {# incoming lead connections}}',
        { count },
      );
    case 'facebook_pages':
      return t(
        'delete.kind.facebookPages',
        '{count, plural, one {# Facebook Page} other {# Facebook Pages}}',
        {
          count,
        },
      );
    case 'ad_result_rules':
      return t('delete.kind.adRules', '{count, plural, one {# ad result rule} other {# ad result rules}}', {
        count,
      });
    case 'booking_resources':
      return t(
        'delete.kind.resources',
        '{count, plural, one {# booking resource} other {# booking resources}}',
        { count },
      );
    case 'service_eligibility':
      return t(
        'delete.kind.serviceEligibility',
        '{count, plural, one {# service link (which services it may do)} other {# service links (which services it may do)}}',
        { count },
      );
    case 'members':
      return t(
        'delete.kind.members',
        '{count, plural, one {# staff member holds it} other {# staff members hold it}}',
        {
          count,
        },
      );
    case 'service_clients':
      return t(
        'delete.kind.serviceClients',
        '{count, plural, one {# API client holds it} other {# API clients hold it}}',
        { count },
      );
    case 'stored_values':
      return t(
        'delete.kind.storedValues',
        '{count, plural, one {# record holds a value} other {# records hold a value}}',
        { count },
      );
    case 'location_access':
      return t(
        'delete.kind.access',
        '{count, plural, one {# staff access right held only here} other {# staff access rights held only here}}',
        { count },
      );
    case 'settings':
      return t(
        'delete.kind.settings',
        'Its own settings, such as hours, permissions or which services it may do',
      );
    default:
      return t('delete.kind.other', '{count, plural, one {# other record} other {# other records}}', {
        count,
      });
  }
}

/** A blocker, with what to do before the delete can go on. */
export function blockerWords(u: UsageCount): string {
  const count = u.count;
  switch (u.kind) {
    case 'future_bookings':
      return t(
        'delete.block.futureBookings',
        '{count, plural, one {# future {one}} other {# future {many}}}. Rebook or cancel them first: only a change to the {one} tells the customer.',
        { count, one: lower(entityLabel('booking', 'one')), many: lower(entityLabel('booking', 'many')) },
      );
    case 'past_bookings':
      return t(
        'delete.block.pastBookings',
        '{count, plural, one {# {one} was} other {# {many} were}} made on it, past ones too. A resource that was ever booked cannot be deleted, so its {many} stay true. To stop using it, rename it, for example to “Not in use”.',
        { count, one: lower(entityLabel('booking', 'one')), many: lower(entityLabel('booking', 'many')) },
      );
    case 'slot_holds':
      return t(
        'delete.block.slotHolds',
        '{count, plural, one {# time is} other {# times are}} held on it while someone books. Wait a few minutes, then try again.',
        { count },
      );
    case 'published_automations':
      return t(
        'delete.block.published',
        '{count, plural, one {# live automation names it} other {# live automations name it}}. Edit them so they no longer use it, then delete.',
        { count },
      );
    case 'booking_system':
      return t(
        'delete.block.bookingSystem',
        'It is linked to the {booking} system (Unite). Change or remove that link on the Unite page under Integrations first.',
        { booking: lower(entityLabel('booking', 'one')) },
      );
    case 'whatsapp_channel':
      return t(
        'delete.block.whatsapp',
        'A WhatsApp number is connected to it. Disconnect the number or move it to another Location under Integrations first.',
      );
    case 'booking_resource_same_name':
      return t(
        'delete.block.sameName',
        '{count, plural, one {# booking resource has a name} other {# booking resources have a name}} the other Location already uses. Rename them first.',
        { count },
      );
    case 'running_bulk_changes':
      return t(
        'delete.block.bulk',
        '{count, plural, one {# bulk change is} other {# bulk changes are}} still running. Wait until they finish.',
        { count },
      );
    case 'records_with_both_fields':
      return t(
        'delete.block.bothFields',
        '{count, plural, one {# record holds} other {# records hold}} a value in both fields. Clear one of them, or pick another field.',
        { count },
      );
    case 'values_not_valid_there':
      return t(
        'delete.block.notValid',
        '{count, plural, one {# value does} other {# values do}} not fit the other field. Pick another field.',
        { count },
      );
    case 'auto_assign_rules':
      return t(
        'delete.block.autoAssign',
        '{count, plural, one {# Location shares its new chats among it} other {# Locations share their new chats among it}}. Change that under Automatic sharing of new chats first.',
        { count },
      );
    case 'notification_types':
      return t(
        'delete.block.standardMessage',
        'A standard message uses it. Change that on the Standard messages page first.',
      );
    default:
      return t(
        'delete.block.other',
        '{count, plural, one {# other record uses it} other {# other records use it}}, so it cannot be deleted yet. Ask your platform team.',
        { count },
      );
  }
}

/** A name kept in history after its setting was deleted (PADR-107 point 5): in kept-name.ts, shared with history screens. */
export { deletedName } from './kept-name';

/** A role the item plays that passes to the replacement (a warning, never a block). */
export function roleWords(u: UsageCount, replacement: string | null): string {
  const lead = lower(entityLabel('inquiry', 'one'));
  const leads = lower(entityLabel('inquiry', 'many'));
  if (u.kind === 'initial_stage')
    return replacement
      ? t('delete.role.initial', 'It is the first stage of every new {lead}. {to} becomes the first stage.', {
          lead,
          to: replacement,
        })
      : t(
          'delete.role.initialAny',
          'It is the first stage of every new {lead}. The stage you pick becomes the first stage.',
          { lead },
        );
  return replacement
    ? t('delete.role.inactivity', 'The inactivity rule closes {leads} into it. {to} takes that place.', {
        leads,
        to: replacement,
      })
    : t(
        'delete.role.inactivityAny',
        'The inactivity rule closes {leads} into it. The stage you pick takes that place.',
        { leads },
      );
}
