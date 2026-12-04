// Plain words for the Standard messages screen (M6-18). The API answers with codes and numbers; a clinic
// administrator reads sentences. Every string goes through t() with its own id.
//
// The five types are the platform's own (src/platform/notifications/index.ts). A code this file does not know is
// still shown readably, so a sixth type could be added without the screen going blank.
import { entityLabel } from '@/nav/labels';
import { t } from '@/records/t';

export type TypeCode =
  | 'booking_confirmation'
  | 'reminder'
  | 'same_day_reminder'
  | 'reschedule_notice'
  | 'cancellation_notice';

const NAMES: Record<string, () => string> = {
  booking_confirmation: () =>
    t('notifications.name.booking_confirmation', '{booking} confirmation', {
      booking: entityLabel('booking', 'one'),
    }),
  reminder: () => t('notifications.name.reminder', 'Reminder before the visit'),
  same_day_reminder: () => t('notifications.name.same_day_reminder', 'Reminder on the day'),
  reschedule_notice: () => t('notifications.name.reschedule_notice', 'Notice that the visit moved'),
  cancellation_notice: () =>
    t('notifications.name.cancellation_notice', 'Notice that the visit was cancelled'),
};

const PURPOSES: Record<string, () => string> = {
  booking_confirmation: () =>
    t('notifications.purpose.booking_confirmation', 'Sent as soon as a visit is booked.'),
  reminder: () =>
    t(
      'notifications.purpose.reminder',
      'Sent before the visit, at the time you choose, to the people booked.',
    ),
  same_day_reminder: () =>
    t('notifications.purpose.same_day_reminder', 'A second, shorter reminder on the day of the visit.'),
  reschedule_notice: () =>
    t('notifications.purpose.reschedule_notice', 'Sent as soon as a visit is moved to another time.'),
  cancellation_notice: () =>
    t(
      'notifications.purpose.cancellation_notice',
      'Sent as soon as a visit is cancelled, to the people who lost their place.',
    ),
};

export const typeName = (code: string): string => NAMES[code]?.() ?? code.replace(/_/g, ' ');
export const typePurpose = (code: string): string => PURPOSES[code]?.() ?? '';

/** The timing, in words: "1 day before the visit starts", or "as soon as it happens" for a notice. */
export function timingWords(type: { anchored: boolean; offset_minutes: number }): string {
  if (!type.anchored) return t('notifications.timing.atOnce', 'As soon as it happens');
  const minutes = Math.abs(type.offset_minutes);
  const when =
    minutes % (24 * 60) === 0
      ? minutes / (24 * 60) === 1
        ? t('notifications.timing.day', '1 day')
        : t('notifications.timing.days', '{count} days', { count: minutes / (24 * 60) })
      : minutes % 60 === 0
        ? minutes / 60 === 1
          ? t('notifications.timing.hour', '1 hour')
          : t('notifications.timing.hours', '{count} hours', { count: minutes / 60 })
        : t('notifications.timing.minutes', '{count} minutes', { count: minutes });
  return type.offset_minutes <= 0
    ? t('notifications.timing.before', '{when} before the visit starts', { when })
    : t('notifications.timing.after', '{when} after the visit starts', { when });
}

/** The bounds, so the person knows what they may choose before they try. */
export function boundsWords(bounds: { min: number; max: number }): string {
  if (bounds.min === 0 && bounds.max === 0) {
    return t(
      'notifications.bounds.none',
      'The timing of this one is fixed: it goes out as soon as it happens.',
    );
  }
  const asWords = (minutes: number) => {
    const abs = Math.abs(minutes);
    if (abs % (24 * 60) === 0) {
      const days = abs / (24 * 60);
      return days === 1
        ? t('notifications.bounds.day', '1 day')
        : t('notifications.bounds.days', '{count} days', { count: days });
    }
    if (abs % 60 === 0) {
      const hours = abs / 60;
      return hours === 1
        ? t('notifications.bounds.hour', '1 hour')
        : t('notifications.bounds.hours', '{count} hours', { count: hours });
    }
    return abs === 1
      ? t('notifications.bounds.minute', '1 minute')
      : t('notifications.bounds.minutes', '{count} minutes', { count: abs });
  };
  return t('notifications.bounds.range', 'Choose between {earliest} and {latest} before the visit starts.', {
    earliest: asWords(bounds.min),
    latest: asWords(bounds.max),
  });
}

/** The state of a type in one word, for the badge. */
export function stateWord(type: { enabled: boolean; switched_off_at: string | null }): string {
  if (type.enabled) return t('notifications.state.on', 'On');
  return type.switched_off_at
    ? t('notifications.state.turnedOff', 'Turned off')
    : t('notifications.state.off', 'Off');
}

export function stateTone(type: {
  enabled: boolean;
  switched_off_at: string | null;
}): 'success' | 'outline' | 'warning' {
  if (type.enabled) return 'success';
  return type.switched_off_at ? 'warning' : 'outline';
}

/** What still has to be done before the switch can be turned on. Empty: it is ready. */
export function blockers(type: { template_name: string | null; old_sender_off_at: string | null }): string[] {
  const out: string[] = [];
  if (!type.template_name) {
    out.push(t('notifications.blocker.template', 'Pick the approved template this message uses.'));
  }
  if (!type.old_sender_off_at) {
    out.push(
      t(
        'notifications.blocker.oldSender',
        'Confirm that whatever sent this message before - the clinic system or the front desk - is switched off.',
      ),
    );
  }
  return out;
}

/** The words of a refusal this screen knows. null: the shared words are right. */
export function refusalWords(error: { status: number; code?: string | null }): string | null {
  if (error.code === 'out_of_bounds') {
    return t(
      'notifications.error.outOfBounds',
      'That time is outside what this message allows. Pick a time inside the range shown above.',
    );
  }
  if (error.status === 400) {
    return t(
      'notifications.error.notReady',
      'This cannot be switched on yet: the template must be set, approved and classified as a message about a visit, and the old sender must be confirmed off.',
    );
  }
  if (error.status === 404) {
    return t(
      'notifications.error.gone',
      'This could not be done: the message type may already be in that state. The page now shows the latest state.',
    );
  }
  if (error.status === 403) {
    return t('notifications.error.notPermitted', 'You do not have permission to change standard messages.');
  }
  return null;
}
