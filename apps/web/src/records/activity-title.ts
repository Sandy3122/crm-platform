// How an Activity (API: task) is named in a heading, a row or a link. Shared by the Activity screens and the
// Contact's Activities tab, so a task with no title reads the same everywhere. Pure, no DOM.
import { codeLabel } from '../lib/code-label';
import { entityLabel } from '../nav/labels';
import { lower, t } from './t';

interface Named {
  title: string | null;
  type_code: string;
}

/** The type code as words ("Call back"): the type is a free code with no definitions API yet. */
export const typeLabel = (activity: Pick<Named, 'type_code'>): string => codeLabel(activity.type_code);

/**
 * The Tasks the platform raises for the business's administrators carry a fixed notice code as their title (never a name, a
 * number or a message text: PADR-053). Here each code is words a person reads: a short `title` (one sentence, so a row or a
 * heading never cuts it) and the `advice` for the Details of the Task. The Task carries only the code, so the advice cannot name
 * the automation: it says where to look.
 */
interface NoticeWords {
  title: () => string;
  advice?: () => string;
}
const LOOK = () =>
  t('activity.notice.look', 'Open Automations: the one with this problem shows it in its run history.');
const NOTICES: Record<string, NoticeWords> = {
  'automation.setups_not_started': {
    title: () =>
      t(
        'activity.notice.setupsNotStarted',
        'An automation did not start one of its Setups for some {contacts} or {bookings}.',
        { contacts: lower(entityLabel('contact', 'many')), bookings: lower(entityLabel('booking', 'many')) },
      ),
    advice: LOOK,
  },
  'automation.new_visits_not_started': {
    title: () =>
      t(
        'activity.notice.newVisitsNotStarted',
        'An automation did not run its other steps for {bookings} that arrived after the business was opened again.',
        { bookings: lower(entityLabel('booking', 'many')) },
      ),
    // true to src/platform/restore/reminders.ts `remindNewVisits`: the reminders of these visits are set up by the same
    // judgement; a Setup that is no reminder has no event to start it, and nothing is written in the run history
    advice: () =>
      t(
        'activity.notice.newVisitsNotStartedAdvice',
        'Reminders for these {bookings} are set up; where that was not possible, the {booking} is listed under Needs attention. The other steps of the automation did not run for them. Look at the newest {bookings} and do those steps by hand.',
        { booking: lower(entityLabel('booking', 'one')), bookings: lower(entityLabel('booking', 'many')) },
      ),
  },
  'automation.run_blocked': {
    title: () =>
      t('activity.notice.runBlocked', 'An automation is stuck and did nothing for a {contact}.', {
        contact: lower(entityLabel('contact', 'one')),
      }),
    advice: LOOK,
  },
  'automation.breaker_tripped': {
    title: () =>
      t(
        'activity.notice.breakerTripped',
        'An automation was paused because it ran far more often than usual.',
      ),
    advice: () =>
      t(
        'activity.notice.breakerTrippedAdvice',
        'Open Automations: the paused one says so at the top. Check what starts it, then turn it back on.',
      ),
  },
  'automation.breaker_soft_limit': {
    title: () => t('activity.notice.breakerSoft', 'An automation is running much more often than usual.'),
    advice: () =>
      t(
        'activity.notice.breakerSoftAdvice',
        'It is paused by itself if it keeps going. Open Automations and check what starts it.',
      ),
  },
  'automation.allowance_warning': {
    title: () =>
      t(
        'activity.notice.allowanceWarning',
        "Your business has used most of this month's allowance for automation steps.",
      ),
    advice: () =>
      t(
        'activity.notice.allowanceWarningAdvice',
        'When it is used up and 7 days have passed, steps wait until next month or a bigger plan. Reminders and confirmations are never held. A step that becomes too late by then is dropped.',
      ),
  },
  new_enquiry: {
    title: () =>
      t('activity.notice.newEnquiry', 'A new {inquiry} came in', {
        inquiry: lower(entityLabel('inquiry', 'one')),
      }),
  },
  enquiry_unanswered: {
    title: () =>
      t('activity.notice.enquiryUnanswered', 'A {inquiry} has had no reply', {
        inquiry: lower(entityLabel('inquiry', 'one')),
      }),
  },
};

/** A notice code nobody wrote a sentence for yet (a new server code): still plain words, never the code. */
const UNKNOWN_NOTICE: NoticeWords = {
  title: () => t('activity.notice.unknown', 'An automation needs your attention.'),
  advice: () => t('activity.notice.unknownAdvice', 'Open Automations to see why.'),
};

/** The type of the Tasks raised for the administrators (`ADMIN_ALERT_TASK_TYPE` of the task module). */
const ADMIN_ALERT = 'admin_alert';

/** A title that is a notice code with a dot in it ("automation.some_new_code"), said in words when no sentence is known yet. */
const LOOKS_LIKE_CODE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

const noticeOf = (title: string, typeCode: string): NoticeWords | null => {
  if (typeCode !== ADMIN_ALERT) return null; // a title somebody typed on any other Task is theirs
  return NOTICES[title] ?? (LOOKS_LIKE_CODE.test(title) ? UNKNOWN_NOTICE : null);
};

/** The words of a notice code, or null when the title is not one. */
export const noticeTitle = (title: string, typeCode: string = ADMIN_ALERT): string | null =>
  noticeOf(title, typeCode)?.title() ?? null;

/** What to do about a notice, for the Details of the Task; null when there is nothing to add. */
export const noticeAdvice = (title: string | null, typeCode: string): string | null =>
  title ? (noticeOf(title, typeCode)?.advice?.() ?? null) : null;

/** A title is optional: the type's words stand in for it, so a row or heading is never blank or a raw code. */
export const activityTitle = (activity: Named): string =>
  (activity.title ? (noticeTitle(activity.title, activity.type_code) ?? activity.title) : '') ||
  typeLabel(activity);
