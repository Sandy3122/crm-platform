// Plain words for the Standard messages screen (M6-18). The API answers with codes and numbers; a clinic
// administrator reads sentences. Every string goes through t() with its own id.
//
// The five types are the platform's own (src/platform/notifications/index.ts). A code this file does not know is
// still shown readably, so a sixth type could be added without the screen going blank.
import { i18n } from '@lingui/core';
import { isForbidden } from '@/api/errors';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';

export type TypeCode =
  | 'booking_confirmation'
  | 'reminder'
  | 'same_day_reminder'
  | 'reschedule_notice'
  | 'cancellation_notice';

/** The one word for a visit, from the label catalogue: a tenant that renames it renames it everywhere. */
const booking = (): string => lower(entityLabel('booking', 'one'));

const NAMES: Record<string, () => string> = {
  booking_confirmation: () =>
    t('notifications.name.booking_confirmation', '{booking} confirmation', {
      booking: entityLabel('booking', 'one'),
    }),
  reminder: () => t('notifications.name.reminder', 'Reminder before the {booking}', { booking: booking() }),
  same_day_reminder: () => t('notifications.name.same_day_reminder', 'Reminder on the day'),
  reschedule_notice: () =>
    t('notifications.name.reschedule_notice', 'Notice that the {booking} moved', { booking: booking() }),
  cancellation_notice: () =>
    t('notifications.name.cancellation_notice', 'Notice that the {booking} was cancelled', {
      booking: booking(),
    }),
};

/**
 * What the message is for. For a message that waits for the {booking} the line does not say when it goes out (the
 * timing line does); for one that goes out at once the line says so, and there is no timing line (`whenLine`).
 */
const PURPOSES: Record<string, () => string> = {
  booking_confirmation: () =>
    t('notifications.purpose.booking_confirmation', 'Sent as soon as a {booking} is made.', {
      booking: booking(),
    }),
  reminder: () => t('notifications.purpose.reminder', 'Reminds the people who are booked.'),
  same_day_reminder: () =>
    t('notifications.purpose.same_day_reminder', 'A shorter second reminder on the day itself.'),
  reschedule_notice: () =>
    t('notifications.purpose.reschedule_notice', 'Sent as soon as a {booking} is moved to another time.', {
      booking: booking(),
    }),
  cancellation_notice: () =>
    t(
      'notifications.purpose.cancellation_notice',
      'Sent as soon as a {booking} is cancelled, to the people who lost their place.',
      { booking: booking() },
    ),
};

export const typeName = (code: string): string => NAMES[code]?.() ?? code.replace(/_/g, ' ');
export const typePurpose = (code: string): string => PURPOSES[code]?.() ?? '';

/** A length of time in whole units, in the plural the language needs: "1 day", "3 hours", "30 minutes". */
export function lengthWords(minutes: number): string {
  const abs = Math.abs(minutes);
  if (abs > 0 && abs % (24 * 60) === 0) {
    return t('notifications.length.days', '{count, plural, one {# day} other {# days}}', {
      count: abs / (24 * 60),
    });
  }
  if (abs > 0 && abs % 60 === 0) {
    return t('notifications.length.hours', '{count, plural, one {# hour} other {# hours}}', {
      count: abs / 60,
    });
  }
  return t('notifications.length.minutes', '{count, plural, one {# minute} other {# minutes}}', {
    count: abs,
  });
}

/** The timing, in words: "1 day before the booking starts", or "As soon as it happens" for a notice. */
export function timingWords(type: { anchored: boolean; offset_minutes: number }): string {
  if (!type.anchored) return t('notifications.timing.atOnce', 'As soon as it happens');
  const when = lengthWords(type.offset_minutes);
  return type.offset_minutes <= 0
    ? t('notifications.timing.before', '{when} before the {booking} starts', { when, booking: booking() })
    : t('notifications.timing.after', '{when} after the {booking} starts', { when, booking: booking() });
}

/** The timing line of a list row: only for a message that waits, because the others say "as soon as" in their purpose. */
export const whenLine = (type: { anchored: boolean; offset_minutes: number }): string | null =>
  type.anchored ? timingWords(type) : null;

/** The bounds, so the person knows what they may choose before they try. */
export function boundsWords(bounds: { min: number; max: number }): string {
  if (bounds.min === 0 && bounds.max === 0) {
    return t(
      'notifications.bounds.none',
      'The timing of this one is fixed: it goes out as soon as it happens.',
    );
  }
  return t(
    'notifications.bounds.range',
    'Choose between {earliest} and {latest} before the {booking} starts.',
    {
      earliest: lengthWords(bounds.min),
      latest: lengthWords(bounds.max),
      booking: booking(),
    },
  );
}

/** "Staff reported 1 person who got this message twice." in the plural the language needs. */
export const duplicateWords = (count: number): string =>
  t(
    'notifications.report.flags',
    'Staff reported {count, plural, one {# person who got} other {# people who got}} this message twice.',
    { count },
  );

/** A template language code ("en", "ar", "en_US") as its name in the page's language; the code itself if unknown. */
export function languageWords(code: string | null | undefined): string {
  if (!code) return '';
  try {
    const name = new Intl.DisplayNames([i18n.locale || 'en'], { type: 'language' }).of(
      code.replace(/_/g, '-'),
    );
    return name && name !== code ? name : code;
  } catch {
    return code;
  }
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

/** What still stands between the message and the switch, as short phrases a row can carry. Empty: it is ready. */
export function blockers(type: { template_name: string | null; old_sender_off_at: string | null }): string[] {
  const out: string[] = [];
  if (!type.template_name) out.push(t('notifications.blocker.template', 'Template missing'));
  if (!type.old_sender_off_at) {
    out.push(t('notifications.blocker.oldSender', 'Old sender not confirmed'));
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
      'This cannot be switched on yet: the template must be set, approved and classified as a message about a {booking}, and the old sender must be confirmed off.',
      { booking: booking() },
    );
  }
  if (error.status === 404) {
    return t(
      'notifications.error.gone',
      'This could not be done: the message type may already be in that state. The page now shows the latest state.',
    );
  }
  // an address refusal (403 ip_not_allowed) is not a permission: null leaves it to the shared words
  if (isForbidden(error)) {
    return t('notifications.error.notPermitted', 'You do not have permission to change standard messages.');
  }
  return null;
}
