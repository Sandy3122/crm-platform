// Plain words for the Automations screens (M6-16, M6-17). The API answers in CODES only - a status, a trigger name,
// a run state, a reason, a step outcome - because a code is the one thing that carries no tenant text and no personal
// data. This module is the single place that turns a code into a sentence a clinic administrator understands, so the
// screens never show a raw code and never invent their own wording.
//
// Rules this file keeps:
//   * Every string goes through `t()` with its own id, so a catalogue can translate it.
//   * A code nobody here knows is still shown readably (`readable()`: underscores become spaces), never as "unknown":
//     the platform can register a new action or a new reason without this screen going blank.
//   * Nothing here reads a name, a number or any message text: codes and whole numbers only.
import { i18n } from '@lingui/core';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { bookingWord } from '../settings/attention-words';

const leadWord = (): string => lower(entityLabel('inquiry', 'one'));

const i18nLocale = (): string | undefined => i18n.locale || undefined;

/** A code shown as words when nothing else knows it: `held_attention` -> "held attention". */
export function readable(code: string): string {
  return code.replace(/_/g, ' ');
}

/* ---- the workflow itself ---- */

export type WorkflowStatus = 'draft' | 'active' | 'paused' | 'archived';

export function statusWord(status: WorkflowStatus): string {
  switch (status) {
    case 'draft':
      return t('automations.status.draft', 'Draft');
    case 'active':
      return t('automations.status.active', 'On');
    case 'paused':
      return t('automations.status.paused', 'Paused');
    case 'archived':
      return t('automations.status.archived', 'Archived');
  }
}

/** What the state means, in one sentence: what it does right now, not what it is called. */
export function statusLine(w: {
  status: WorkflowStatus;
  pause_reason: 'manual' | 'circuit_breaker' | null;
  version: number;
}): string {
  switch (w.status) {
    case 'draft':
      return t('automations.statusLine.draft', 'Never published, so it cannot run yet.');
    case 'active':
      return t('automations.statusLine.active', 'Running on version {version}.', { version: w.version });
    case 'paused':
      return w.pause_reason === 'circuit_breaker'
        ? t(
            'automations.statusLine.pausedBreaker',
            'Paused by the safety limit: it tried to act far more often than usual. Check it before turning it on.',
          )
        : t(
            'automations.statusLine.pausedManual',
            'Paused by a person. No new run starts; waiting runs hold.',
          );
    case 'archived':
      return t('automations.statusLine.archived', 'Archived. This cannot be undone.');
  }
}

/** The colour family for the status badge, so one rule decides it everywhere. */
export function statusTone(status: WorkflowStatus): 'success' | 'outline' | 'warning' | 'secondary' {
  switch (status) {
    case 'active':
      return 'success';
    case 'draft':
      return 'outline';
    case 'paused':
      return 'warning';
    case 'archived':
      return 'secondary';
  }
}

/* ---- triggers ---- */

/**
 * What starts an automation, said as "when ...". The API gives the EVENT TYPE a workflow is subscribed to
 * (`booking.created`), not the trigger's internal name, so this map is keyed by event type; the five the platform
 * registers today are in `src/app/workflow-triggers.ts`, the rest are the events the modules already publish.
 */
const TRIGGERS: Record<string, () => string> = {
  'booking.created': () =>
    t('automations.trigger.bookingCreated', 'When a {booking} is made', { booking: bookingWord() }),
  'booking.rescheduled': () =>
    t('automations.trigger.bookingRescheduled', 'When a {booking} is moved', { booking: bookingWord() }),
  'booking.cancelled': () =>
    t('automations.trigger.bookingCancelled', 'When a {booking} is cancelled', { booking: bookingWord() }),
  'booking.rebooked': () =>
    t('automations.trigger.bookingRebooked', 'When a {booking} is replaced by a new one', {
      booking: bookingWord(),
    }),
  'contact.created': () =>
    t('automations.trigger.contactCreated', 'When a new {contact} is added', {
      contact: lower(entityLabel('contact', 'one')),
    }),
  'inquiry.created': () =>
    t('automations.trigger.inquiryCreated', 'When a new {inquiry} arrives', {
      inquiry: lower(entityLabel('inquiry', 'one')),
    }),
  'inquiry.linked': () =>
    t('automations.trigger.inquiryLinked', 'When an {inquiry} is linked to someone', {
      inquiry: lower(entityLabel('inquiry', 'one')),
    }),
  'inquiry.stage_changed': () =>
    t('automations.trigger.inquiryStageChanged', 'When an {inquiry} moves to another stage', {
      inquiry: lower(entityLabel('inquiry', 'one')),
    }),
  'attendance.changed': () =>
    t('automations.trigger.attendanceChanged', 'When someone attends or misses their {booking}', {
      booking: bookingWord(),
    }),
  'message.received': () => t('automations.trigger.messageReceived', 'When a message arrives'),
};

export function triggerWord(eventType: string): string {
  const known = TRIGGERS[eventType];
  return known
    ? known()
    : t('automations.trigger.other', 'When this happens: {code}', {
        code: readable(eventType).replace(/\./g, ' '),
      });
}

/* ---- actions ---- */

/* ---- runs ---- */

export type RunState = 'waiting' | 'completed' | 'exited' | 'dropped' | 'blocked';

export function runStateWord(state: RunState): string {
  switch (state) {
    case 'waiting':
      return t('automations.run.waiting', 'Waiting');
    case 'completed':
      return t('automations.run.completed', 'Finished');
    case 'exited':
      return t('automations.run.exited', 'Stopped early');
    case 'dropped':
      return t('automations.run.dropped', 'Too late, dropped');
    case 'blocked':
      return t('automations.run.blocked', 'Stuck');
  }
}

/** Reason codes a run ends or blocks with (src/platform/automation/engine.ts, conditions.ts). */
const REASONS: Record<string, () => string> = {
  workflow_archived: () => t('automations.reason.workflow_archived', 'the automation was archived'),
  rebooked: () =>
    t('automations.reason.rebooked', 'the {booking} was moved, so this run no longer applied', {
      booking: bookingWord(),
    }),
  condition_false: () => t('automations.reason.condition_false', 'a condition was not true'),
  expired: () => t('automations.reason.expired', 'it became due too late to be worth doing'),
  chain_depth_exceeded: () =>
    t('automations.reason.chain_depth_exceeded', 'too many automations started one another'),
  blocked_no_contact: () =>
    t('automations.reason.blocked_no_contact', 'the person this is about could not be worked out'),
  blocked_no_location: () => t('automations.reason.blocked_no_location', 'the record has no Location'),
  blocked_unknown_field: () =>
    t('automations.reason.blocked_unknown_field', 'a field a condition uses is gone or cannot be read'),
  blocked_unknown_operator: () =>
    t(
      'automations.reason.blocked_unknown_operator',
      'a condition uses a comparison that does not fit the field',
    ),
  blocked_unknown_tag: () => t('automations.reason.blocked_unknown_tag', 'a tag a condition uses is gone'),
  blocked_wrong_entity: () =>
    t('automations.reason.blocked_wrong_entity', 'the condition does not fit this kind of record'),
  blocked_unreadable: () =>
    t('automations.reason.blocked_unreadable', 'the saved automation is damaged and cannot be read'),
  blocked_value_expired: () =>
    t(
      'automations.reason.blocked_value_expired',
      'the click id was already deleted, so nobody can say whether there was one',
    ),
  blocked_needs_setups: () =>
    t(
      'automations.reason.blocked_needs_setups',
      'this automation used several Setups, which could not run at that time',
    ),
  blocked_stage: () =>
    t('automations.reason.blocked_stage', 'the stage the step names is gone or does not fit this {lead}', {
      lead: leadWord(),
    }),
  blocked_lost_reason: () =>
    t('automations.reason.blocked_lost_reason', 'the reason for losing that the step names is gone'),
  blocked_location: () => t('automations.reason.blocked_location', 'the Location the step names is gone'),
  blocked_target_field: () =>
    t('automations.reason.blocked_target_field', 'the field the step changes is gone or cannot be changed'),
  blocked_option: () =>
    t('automations.reason.blocked_option', 'an option the step names is gone from its list'),
};

/** Reasons that say what a step outcome says (under the outcome's code, or another): the same sentence, in the middle of a line. */
const AS_OUTCOME: Record<string, string> = {
  guard_failed: 'guard_failed',
  blocked_record_gone: 'record_gone',
  setup_not_found: 'setup_not_found',
  hand_on_failed: 'hand_on_failed',
  reminder_passed_at_opening: 'reminder_passed_at_opening',
  reminder_time_passed: 'reminder_time_passed',
  setup_not_matched: 'setup_not_matched',
};

/** A reason code as words (the run history's own list); a code this list does not know is shown readable. */
export function reasonWords(code: string): string {
  const known = REASONS[code];
  if (known) return known();
  const same = AS_OUTCOME[code];
  if (same) {
    const w = outcomeWord(same);
    return w.charAt(0).toLocaleLowerCase(i18nLocale()) + w.slice(1);
  }
  return readable(code);
}

/** One line for a run: its state, and why when the run says why. */
export function runLine(run: { state: RunState; reason: string | null }): string {
  const state = runStateWord(run.state);
  if (!run.reason) return state;
  return t('automations.run.withReason', '{state}: {why}', { state, why: reasonWords(run.reason) });
}

/* ---- which Setup a run belongs to ---- */

/** The Setups of a version, for the filter of the run list: id and title; none unless there are several. */
export function setupChoices(definition: unknown): { id: string; title: string }[] {
  if (typeof definition !== 'object' || definition === null) return [];
  const setups = (definition as { setups?: unknown }).setups;
  if (!Array.isArray(setups) || setups.length <= 1) return [];
  return setups.flatMap((x) => {
    const id = (x as { id?: unknown } | null)?.id;
    const title = (x as { title?: unknown } | null)?.title;
    return typeof id === 'string' ? [{ id, title: typeof title === 'string' ? title : '' }] : [];
  });
}

/** What a run row says about its Setup: nothing, a number (and the Setup's title when it has one), or that it cannot be told. */
export type RunSetup = { kind: 'none' } | { kind: 'number'; n: number; title: string } | { kind: 'unknown' };

/**
 * The Setup of a run, numbered as in the version that ran (`definition` is that version's). Said only when that version has
 * more than one Setup. A run with no Setup id belongs to `setup_1`. An id the version does not have is never given another Setup's
 * number: it is `unknown`.
 */
export function runSetupOf(definition: unknown, setupId: string | null | undefined): RunSetup {
  if (typeof definition !== 'object' || definition === null) return { kind: 'none' };
  const setups = (definition as { setups?: unknown }).setups;
  if (!Array.isArray(setups) || setups.length <= 1) return { kind: 'none' };
  const id = setupId ?? 'setup_1';
  const at = setups.findIndex(
    (x) => typeof x === 'object' && x !== null && (x as { id?: unknown }).id === id,
  );
  if (at < 0) return { kind: 'unknown' };
  const title = (setups[at] as { title?: unknown }).title;
  return { kind: 'number', n: at + 1, title: typeof title === 'string' ? title : '' };
}

export function runSetupWords(setup: RunSetup): string | null {
  switch (setup.kind) {
    case 'none':
      return null;
    case 'number':
      return setup.title.trim() === ''
        ? t('automations.runs.setup', 'Setup {n}', { n: setup.n })
        : t('automations.runs.setupTitled', 'Setup {n}: {title}', { n: setup.n, title: setup.title });
    case 'unknown':
      return t('automations.runs.setupUnknown', 'One of its Setups');
  }
}

/* ---- step history ---- */

const OUTCOMES: Record<string, () => string> = {
  wait_over: () => t('automations.outcome.wait_over', 'The wait ended'),
  condition_true: () => t('automations.outcome.condition_true', 'The condition was true, so it carried on'),
  condition_false: () =>
    t('automations.outcome.condition_false', 'The condition was not true, so it stopped'),
  expired: () => t('automations.outcome.expired', 'It was too late to do this'),
  held_attention: () =>
    t('automations.outcome.held_attention', 'Held back: the {booking} needs a person to look at it first', {
      booking: bookingWord(),
    }),
  held_breaker: () => t('automations.outcome.held_breaker', 'Held back by the safety limit'),
  held_allowance: () =>
    t('automations.outcome.held_allowance', 'Held back: the allowance for this month is used up'),
  handed_off: () => t('automations.outcome.handed_off', 'Queued to be sent'),
  done: () => t('automations.outcome.done', 'Done'),
  already_done: () => t('automations.outcome.already_done', 'Already done, so nothing was repeated'),
  rebooked: () =>
    t('automations.outcome.rebooked', 'The {booking} was moved, so this step was skipped', {
      booking: bookingWord(),
    }),
  guard_failed: () => t('automations.outcome.guard_failed', 'A check before the step said no'),
  no_value: () =>
    t('automations.outcome.no_value', 'There was no value to copy, so the field stayed as it was'),
  value_does_not_fit: () =>
    t(
      'automations.outcome.value_does_not_fit',
      'The value did not fit the field, so the field stayed as it was',
    ),
  value_duplicate: () =>
    t(
      'automations.outcome.value_duplicate',
      'Another record already has this value, so the field stayed as it was',
    ),
  record_closed: () =>
    t('automations.outcome.record_closed', 'The {lead} was already closed, so nothing was changed', {
      lead: leadWord(),
    }),
  field_filled: () =>
    t('automations.outcome.field_filled', 'The field already had a value, so it was left as it was'),
  record_gone: () => t('automations.outcome.record_gone', 'The record is no longer there'),
  // the condition of a Setup that is not true: with "any" the Setup may still go on, so it does not say the run stopped
  setup_condition_false: () => t('automations.outcome.setup_condition_false', 'This condition was not true'),
  setup_not_matched: () =>
    t('automations.outcome.setup_not_matched', "This Setup's conditions were not met, so it was skipped"),
  setup_not_found: () =>
    t(
      'automations.outcome.setup_not_found',
      'The next Setup was removed after this run started, so it did not start',
    ),
  hand_on_failed: () =>
    t('automations.outcome.hand_on_failed', 'The run could not hand over, so the next Setup did not start'),
  reminder_time_passed: () =>
    t('automations.outcome.reminder_time_passed', 'The reminder time had passed, so it was not sent'),
  reminder_passed_at_opening: () =>
    t(
      'automations.outcome.reminder_passed_at_opening',
      'The reminder time passed while the business was closed, so it was not sent',
    ),
  conversation_cap: () =>
    t(
      'automations.outcome.conversation_cap',
      'Not sent: this customer had already received the most automated messages allowed for this hour or day',
    ),
  consent_missing: () =>
    t('automations.outcome.consent_missing', 'Not sent: the customer has not agreed to this kind of message'),
  opted_out: () => t('automations.outcome.opted_out', 'Not sent: the customer opted out of messages'),
  no_recipient: () => t('automations.outcome.no_recipient', 'Not sent: there was nobody to send it to'),
  no_location: () =>
    t(
      'automations.outcome.no_location',
      'Not sent: the record has no Location, so no WhatsApp number to send from',
    ),
  no_location_locale: () =>
    t(
      'automations.outcome.no_location_locale',
      "Not sent: the record's Location could not be read, so the message could not be filled in",
    ),
  answer_not_allowed: () =>
    t(
      'automations.outcome.answer_not_allowed',
      'Not sent: an answer goes only to a new {lead} that asked for it, and no request was found',
      { lead: leadWord() },
    ),
  answer_too_late: () =>
    t('automations.outcome.answer_too_late', 'Not sent: more than a day had passed since the request'),
  field_not_for_contact: () =>
    t(
      'automations.outcome.field_not_for_contact',
      'Not sent: the message holds a value that only a visit has',
    ),
  template_unknown: () =>
    t(
      'automations.outcome.template_unknown',
      "Not sent: the template is not on this Location's list in this language",
    ),
  template_not_sendable: () =>
    t('automations.outcome.template_not_sendable', 'Not sent: the template is not approved for sending'),
  template_category_mismatch: () =>
    t(
      'automations.outcome.template_category_mismatch',
      'Not sent: the template was approved as another kind than this step says',
    ),
  no_connection: () =>
    t('automations.outcome.no_connection', 'Not sent: the Location has no WhatsApp number connected'),
};

export function outcomeWord(code: string): string {
  const known = OUTCOMES[code];
  if (known) return known();
  // a code nobody here knows still starts like a sentence
  const words = readable(code);
  return words.charAt(0).toLocaleUpperCase(i18nLocale()) + words.slice(1);
}
