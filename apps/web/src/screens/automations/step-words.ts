// The words and the lists of the steps of an automation (M6-17, moved here by M16-08d): a length of time, a guard, the
// parameters of a message, the kinds of task and notice, a permission, and what a refusal of the server means. Pure
// functions, no React, no network. The model of the builder is model.ts; this file only holds words and fixed lists.
import { i18n } from '@lingui/core';
import { codeLabel } from '@/lib/code-label';
import { listWords } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { bookingWord } from '../settings/attention-words';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/**
 * The option lists of an action's parameters. They mirror the server (src/app/workflow-messaging.ts,
 * src/app/workflow-tags.ts, src/modules/task/automation.ts): keep them in step when one of those changes. The server
 * is still the authority - a value it does not accept comes back as a refusal in words, never as a silent save.
 */
export const MESSAGE_CATEGORIES = ['transactional', 'marketing'] as const;
export const RECIPIENT_SETS = ['active', 'cancelled', 'attended'] as const;
export const APPROVED_VARIABLE_FIELDS = [
  'first_name',
  'appointment_date',
  'appointment_time',
  'location_name',
] as const;
export const TAG_OPERATIONS = ['add', 'remove'] as const;
/* ---- plain words ---- */

/** A length of time in whole units, in the plural the language needs: "2 hours", "7 days", "30 minutes". */
export function durationWords(ms: number): string {
  const abs = Math.abs(ms);
  if (abs === 0) return t('automations.wait.none', 'no time');
  if (abs % DAY_MS === 0) {
    return t('automations.wait.days', '{count, plural, one {# day} other {# days}}', { count: abs / DAY_MS });
  }
  if (abs % HOUR_MS === 0) {
    return t('automations.wait.hours', '{count, plural, one {# hour} other {# hours}}', {
      count: abs / HOUR_MS,
    });
  }
  return t('automations.wait.minutes', '{count, plural, one {# minute} other {# minutes}}', {
    count: Math.round(abs / 60_000),
  });
}

const GUARDS: Record<string, () => string> = {
  booking_active: () =>
    t('automations.guard.booking_active', 'Only while the {booking} is still on', { booking: bookingWord() }),
  not_rebooked: () =>
    t('automations.guard.not_rebooked', 'Only if the {booking} has not been moved', {
      booking: bookingWord(),
    }),
  record_state: () => t('automations.guard.record_state', 'Only while the record is still open'),
  contact_not_merging: () =>
    t('automations.guard.contact_not_merging', 'Not while the person is being merged'),
  contact_not_held: () => t('automations.guard.contact_not_held', 'Not while the person is held for staff'),
  contact_marketing_allowed: () =>
    t('automations.guard.contact_marketing_allowed', 'Only if the person allows marketing messages'),
};

export function guardWords(code: string): string {
  const known = GUARDS[code];
  return known ? known() : codeLabel(code);
}

/* ---- the parameters, in words ---- */

const CATEGORY_WORDS: Record<string, () => string> = {
  transactional: () =>
    t('automations.category.transactional', 'about a {booking}', { booking: bookingWord() }),
  marketing: () => t('automations.category.marketing', 'marketing'),
};
const RECIPIENT_WORDS: Record<string, () => string> = {
  active: () => t('automations.recipients.active', 'the people still booked'),
  cancelled: () => t('automations.recipients.cancelled', 'the people who cancelled'),
  attended: () => t('automations.recipients.attended', 'the people who attended'),
};
const VARIABLE_WORDS: Record<string, () => string> = {
  first_name: () => t('automations.variable.first_name', 'first name'),
  appointment_date: () =>
    t('automations.variable.appointment_date', 'date of the {booking}', { booking: bookingWord() }),
  appointment_time: () =>
    t('automations.variable.appointment_time', 'time of the {booking}', { booking: bookingWord() }),
  location_name: () => t('automations.variable.location_name', 'name of the Location'),
};

/** What a message about a lead or a customer is called: the answer to their request (`transactional`) or marketing. */
const LEAD_CATEGORY_WORDS: Record<string, () => string> = {
  transactional: () => t('automations.category.answer', 'Answer to their request'),
  marketing: () => t('automations.category.marketing', 'marketing'),
};
export const categoryWords = (code: string, entity?: string): string =>
  (entity === 'inquiry' || entity === 'contact' ? LEAD_CATEGORY_WORDS : CATEGORY_WORDS)[code]?.() ?? code;

/** The two fields a message to a lead or a customer may be filled from (the server refuses any other). */
export const LEAD_VARIABLE_FIELDS = ['first_name', 'location_name'] as const;
export const recipientWords = (code: string): string => RECIPIENT_WORDS[code]?.() ?? code;
export const variableWords = (code: string): string => VARIABLE_WORDS[code]?.() ?? code;

/**
 * The kinds of {task} and the notices the platform's own starter automations use (src/platform/automation/starters.ts).
 * The server takes any code that fits the pattern, so a code that is not here (one an older automation already holds)
 * stays on the list under its words (`codeLabel`) and is never lost.
 */
export const TASK_TYPES = [
  'follow_up',
  'call_enquirer',
  'first_reply',
  'recall_call',
  'rebook_call',
  'to_rebook',
  'enquiry_follow_up',
] as const;
export const NOTICES = ['new_enquiry', 'enquiry_unanswered'] as const;

const TASK_TYPE_WORDS: Record<string, () => string> = {
  follow_up: () => t('automations.taskType.follow_up', 'Follow up'),
  call_enquirer: () => t('automations.taskType.call_enquirer', 'Call the person who got in touch'),
  first_reply: () => t('automations.taskType.first_reply', 'Send a first reply'),
  recall_call: () => t('automations.taskType.recall_call', 'Call to invite back'),
  rebook_call: () => t('automations.taskType.rebook_call', 'Call to rebook'),
  to_rebook: () => t('automations.taskType.to_rebook', 'Find a new time'),
  enquiry_follow_up: () =>
    t('automations.taskType.enquiry_follow_up', 'Follow up on the {inquiry}', {
      inquiry: lower(entityLabel('inquiry', 'one')),
    }),
};
const NOTICE_WORDS: Record<string, () => string> = {
  new_enquiry: () =>
    t('automations.notice.new_enquiry', 'A new {inquiry} came in', {
      inquiry: lower(entityLabel('inquiry', 'one')),
    }),
  enquiry_unanswered: () =>
    t('automations.notice.enquiry_unanswered', 'A {inquiry} has had no reply', {
      inquiry: lower(entityLabel('inquiry', 'one')),
    }),
};

export const taskTypeWords = (code: string): string => TASK_TYPE_WORDS[code]?.() ?? codeLabel(code);
export const noticeWords = (code: string): string => NOTICE_WORDS[code]?.() ?? codeLabel(code);

/** What a permission lets a person do, as a verb phrase: "manage activities". For a sentence "Publishing needs permission to ...". */
export function permissionWords(code: string): string {
  switch (code) {
    case 'tasks.manage':
      return t('automations.permission.tasks', 'manage {tasks}', {
        tasks: lower(entityLabel('task', 'many')),
      });
    case 'contacts.manage':
      return t('automations.permission.contacts', 'manage {contacts}', {
        contacts: lower(entityLabel('contact', 'many')),
      });
    case 'conversations.manage':
      return t('automations.permission.conversations', 'manage conversations');
    default:
      return codeLabel(code).toLocaleLowerCase(i18n.locale || undefined);
  }
}

/** A list of permissions in words: "manage activities and manage conversations". */
export const permissionsWords = (codes: readonly string[]): string => listWords(codes.map(permissionWords));

/* ---- what the refusals mean ---- */

/**
 * The server refuses a definition with a field and a code (RFC 9457, `validateDefinition` and the publish check).
 * This turns the pair into a sentence. An unknown pair still says which part was refused, so nothing is swallowed.
 */
export function definitionErrorWords(field: string, code: string): string {
  const pairs: Record<string, () => string> = {
    'steps:required': () =>
      t('automations.invalid.stepsRequired', 'An automation needs at least one step before it can be saved.'),
    'steps:too_many': () =>
      t('automations.invalid.stepsTooMany', 'There are more steps than one automation is allowed.'),
    'steps.id:invalid': () =>
      t('automations.invalid.stepId', 'Two steps have the same name, or a step name is not allowed.'),
    'steps.type:unknown': () => t('automations.invalid.stepType', 'One step is of a kind nobody knows.'),
    'steps.anchor:unknown': () =>
      t('automations.invalid.anchor', 'The wait is measured from something this automation cannot use.'),
    'steps.offset_ms:invalid': () =>
      t('automations.invalid.offset', 'A wait can be at most a year before or after the {booking}.', {
        booking: bookingWord(),
      }),
    'steps.action:unknown': () =>
      t('automations.invalid.actionUnknown', 'One step does something nobody knows.'),
    'steps.action:not_registered': () =>
      t('automations.invalid.actionNotRegistered', 'One step does something this system cannot do yet.'),
    'steps.action:not_for_this_record': () =>
      t(
        'automations.invalid.actionWrongRecord',
        'One step does not fit what starts this automation: it works on another kind of record.',
      ),
    'steps.guards:unknown': () => t('automations.invalid.guards', 'One step names a check nobody knows.'),
    'steps.drop_after_ms:invalid': () =>
      t('automations.invalid.dropAfter', '"Give up after" must be at least a minute and at most a year.'),
    'steps.params:invalid': () =>
      t('automations.invalid.params', 'One step has a setting that is not allowed here.'),
    'steps.params:template_required': () =>
      t('automations.invalid.templateRequired', 'A message step needs a template.'),
    'steps.params:language_required': () =>
      t('automations.invalid.languageRequired', 'A message step needs a language.'),
    'steps.params:category_invalid': () =>
      t(
        'automations.invalid.categoryInvalid',
        'A message step must say whether it is about a {booking} or marketing.',
        { booking: bookingWord() },
      ),
    'steps.params:recipients_invalid': () =>
      t('automations.invalid.recipientsInvalid', 'A message step names people it cannot reach.'),
    'steps.params:reply_buttons_invalid': () =>
      t(
        'automations.invalid.replyButtons',
        'Confirm buttons go only on a message about a {booking}, never marketing.',
        { booking: bookingWord() },
      ),
    'steps.params:field_not_approved': () =>
      t(
        'automations.invalid.fieldNotApproved',
        'A message can only be filled from the fields the platform approves.',
      ),
    'steps.params:param_unknown': () =>
      t('automations.invalid.paramUnknown', 'One step has a setting that does not belong to it.'),
    'steps.params:tag_required': () => t('automations.invalid.tagRequired', 'A tag step needs a tag.'),
    'steps.params:tag_unknown': () =>
      t('automations.invalid.tagUnknown', 'A tag step names a tag that is not in your list any more.'),
    'steps.params:tag_retired': () =>
      t('automations.invalid.tagRetired', 'A tag step adds a tag that was retired. Pick another one.'),
    'steps.params:op_invalid': () =>
      t('automations.invalid.opInvalid', 'A tag step must say whether it adds or removes the tag.'),
    'steps.params:role_required': () =>
      t('automations.invalid.roleRequired', 'A step that gives the record to someone needs a role.'),
    'steps.params:notice_required': () =>
      t('automations.invalid.noticeRequired', 'A step that tells the staff needs a notice.'),
    'steps.params:type_code_invalid': () =>
      t('automations.invalid.typeCode', 'The kind of {task} is not one the system accepts.', {
        task: lower(entityLabel('task', 'one')),
      }),
    'steps.params:due_in_conflict': () =>
      t('automations.invalid.dueConflict', 'A due time is set in hours or in working days, never both.'),
    'steps.params:due_in_hours_invalid': () =>
      t('automations.invalid.dueHours', 'The hours until it is due are outside what is allowed.'),
    'steps.params:due_in_working_days_invalid': () =>
      t('automations.invalid.dueDays', 'The working days until it is due are outside what is allowed.'),
    'steps.condition:value_personal': () =>
      t(
        'automations.invalid.valuePersonal',
        'A condition value looks like an e-mail address or a phone number. Personal details cannot be saved here.',
      ),
    'steps.condition:value_too_long': () =>
      t('automations.invalid.valueTooLong', 'A value in a condition is longer than 200 characters.'),
    'steps.condition:values_invalid': () =>
      t('automations.invalid.valuesInvalid', 'A condition needs 1 to 50 different values.'),
    'steps.condition:value_not_allowed': () =>
      t('automations.invalid.valueNotAllowed', 'This field cannot be compared with a typed value.'),
    'steps.condition:unknown_option': () =>
      t('automations.invalid.unknownOption', 'A condition uses a choice that does not exist any more.'),
    'steps.condition:unknown_field': () =>
      t('automations.invalid.conditionField', 'A condition names a field that cannot be used.'),
    'steps.condition:operator_not_allowed': () =>
      t('automations.invalid.operator', 'A condition compares a field in a way that field does not offer.'),
    'steps.condition:value_invalid': () =>
      t('automations.invalid.value', 'A condition has a value that does not fit its field.'),
    'trigger_event:unknown': () =>
      t('automations.invalid.trigger', 'What starts this automation is not something the system knows.'),
  };
  const known = pairs[`${field}:${code}`];
  if (known) return known();
  return t('automations.invalid.other', 'This was refused: {field} ({code}).', {
    field: field.replace(/_/g, ' '),
    code: code.replace(/_/g, ' '),
  });
}
