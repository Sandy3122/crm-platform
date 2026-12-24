// The words of the automation builder (M16-08d, part B2): every string of the model in plain words, through the app's one
// translate helper. Rules this file keeps:
//   * Every message has its own id (`builder.*`), so a catalogue can translate it.
//   * Record words (lead, task, booking, contact) are never written by hand: they come in as {placeholders} from
//     entityLabel(), because a business can rename them (records/words.test.ts looks for a hand-written one).
//   * "business" and "customer", never "clinic" and "patient".
//   * A code nobody here knows is still shown readably, never as "unknown".
//   * A title, a typed value or a path is the business's own text: it is shown on the screen and never leaves it; nothing here
//     logs one.
//   * `{{...}}` is ICU syntax too, so an example path comes in as a {placeholder}.
// Earlier words are reused, not copied: the step, duration and refusal words of today's editor and the trigger words.
import { i18n } from '@lingui/core';
import { listWords } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { bookingWord } from '../settings/attention-words';
import { definitionErrorWords, durationWords, taskTypeWords } from '../settings/automations-steps';
import { readable, triggerWord } from '../settings/automations-words';
import type {
  ActionStep,
  ConditionFieldIn,
  EditorSetup,
  EditorStep,
  LimitReason,
  Limits,
  Problem,
  RowRef,
  SetupMode,
  Warning,
  WarningCode,
} from './model';
import type { PathReadError } from './paths';

const leadWord = (): string => lower(entityLabel('inquiry', 'one'));
const taskWord = (): string => lower(entityLabel('task', 'one'));
const contactWord = (): string => lower(entityLabel('contact', 'one'));

export { triggerWord };

/* ---- the page ---- */

/** Fixed help above the tabs. No "left" or "right": the tabs run the other way in a right-to-left language. */
export const setupsHelp = (): string =>
  t('builder.setups.help', 'Setups run in the order of the tabs. Every Setup that fits runs.');

export const emptySetupWords = (): string => t('builder.setup.empty', 'Add what should happen.');
export const advancedStepWords = (): string => t('builder.step.advanced', 'Advanced step, kept as it is');
export const advancedStepHint = (): string =>
  t(
    'builder.step.advancedHint',
    'This screen cannot show it. It still runs, and it can be moved or removed.',
  );

/** The name on a Setup's tab: "1 Google implants", or "Setup 1" when it has no title. */
export function setupTabName(position: number, title: string): string {
  return title.trim() === ''
    ? t('builder.setup.untitled', 'Setup {n}', { n: position })
    : t('builder.setup.titled', '{n} {title}', { n: position, title });
}

/** The name of a Setup in a sentence: "Setup 2". The title is not used there, so a long title cannot fill a message. */
export const setupNumberWords = (position: number): string =>
  t('builder.setup.number', 'Setup {n}', { n: position });

export function modeWords(mode: SetupMode): string {
  switch (mode) {
    case 'all':
      return t('builder.mode.all', 'All of these');
    case 'any':
      return t('builder.mode.any', 'Any of these');
    case 'none':
      return t('builder.mode.none', 'No conditions');
  }
}

export const onlyIfWords = (): string => t('builder.mode.onlyIf', 'Only if');
export const doThisWords = (): string => t('builder.steps.doThis', 'Do this');
/** Fixed text under the start card: where the choice of a Setup comes from. */
export const startWords = (): string => t('builder.start.when', 'When this happens');

/** The menu of a Setup's tab. "Earlier" and "later" are right in both reading directions. */
export const setupMenuWords = {
  rename: (): string => t('builder.menu.rename', 'Rename'),
  copy: (): string => t('builder.menu.copy', 'Copy'),
  moveEarlier: (): string => t('builder.menu.moveEarlier', 'Move earlier'),
  moveLater: (): string => t('builder.menu.moveLater', 'Move later'),
  remove: (): string => t('builder.menu.remove', 'Remove'),
  add: (): string => t('builder.menu.add', 'Add Setup'),
} as const;

/** The title of a copy: "{title} (copy)", or empty when the original has no title. */
export const copyTitleWords = (title: string): string =>
  title.trim() === '' ? '' : t('builder.setup.copyTitle', '{title} (copy)', { title });

/** What a screen reader hears after moving, copying and removing (plan section 10). */
export const announce = {
  moved: (position: number, total: number): string =>
    t('builder.announce.moved', 'Setup moved to place {position} of {total}.', { position, total }),
  copied: (position: number): string =>
    t('builder.announce.copied', 'Setup copied. The copy is Setup {position}.', { position }),
  removed: (position: number): string =>
    t('builder.announce.removed', 'Setup {position} removed.', { position }),
  added: (position: number): string => t('builder.announce.added', 'Setup {position} added.', { position }),
  rowMoved: (position: number, total: number): string =>
    t('builder.announce.rowMoved', 'Moved to place {position} of {total}.', { position, total }),
  rowRemoved: (): string => t('builder.announce.rowRemoved', 'Removed.'),
} as const;

/** The message of an add button that cannot add (the button stays focusable and says it). */
export function limitWords(reason: LimitReason, limits: Limits): string {
  switch (reason) {
    case 'setups':
      return t(
        'builder.limit.setups',
        'You can have up to {count, plural, one {# Setup} other {# Setups}}.',
        { count: limits.setups },
      );
    case 'steps_per_setup':
      return t(
        'builder.limit.stepsPerSetup',
        'A Setup can have up to {count, plural, one {# step} other {# steps}}.',
        { count: limits.stepsPerSetup },
      );
    case 'steps_in_all':
      return t(
        'builder.limit.stepsInAll',
        'An automation can have up to {count, plural, one {# step} other {# steps}} in all.',
        { count: limits.stepsInAll },
      );
    case 'conditions_per_setup':
      return t(
        'builder.limit.conditions',
        'A Setup can have up to {count, plural, one {# condition} other {# conditions}}.',
        { count: limits.conditionsPerSetup },
      );
  }
}

/* ---- steps ---- */

/** The title of a card: what the step is. */
export function stepTitle(step: EditorStep): string {
  switch (step.type) {
    case 'raw':
      return advancedStepWords();
    case 'wait':
      return t('builder.step.wait', 'Wait for a time');
    case 'wait_anchor':
      return t('builder.step.waitUntil', 'Wait until a date');
    case 'wait_event':
      return t('builder.step.waitEvent', 'Wait for something to happen');
    case 'condition':
      return t('builder.step.condition', 'Check a condition');
    case 'action':
      return actionTitle(step.action);
  }
}

export function actionTitle(kind: string): string {
  switch (kind) {
    case 'change_field':
      return t('builder.action.changeField', 'Change a field');
    case 'change_stage':
      return t('builder.action.changeStage', 'Change the stage');
    case 'change_location':
      return t('builder.action.changeLocation', 'Change the Location');
    case 'assign':
      return t('builder.action.assign', 'Assign to a person or a role');
    case 'create_task':
      return t('builder.action.createTask', 'Create a {task}', { task: taskWord() });
    case 'notify_staff':
      return t('builder.action.notify', 'Tell the staff');
    case 'tag_or_list':
      return t('builder.action.tag', 'Add or remove a tag');
    case 'send_message':
      return t('builder.action.sendMessage', 'Send a message');
    case 'exit':
      return t('builder.action.exit', 'Stop here');
    default:
      return readable(kind);
  }
}

/** The label and the two answers of a setting that is a choice, with the same words the plan names (5.3). */
export function paramChoiceWords(key: 'if_filled' | 'if_closed' | 'if_assigned'): {
  label: string;
  options: Record<string, string>;
} {
  switch (key) {
    case 'if_filled':
      return {
        label: t('builder.param.ifFilled', 'If it already has a value'),
        options: {
          replace: t('builder.param.replace', 'Replace it'),
          keep: t('builder.param.keep', 'Keep it'),
        },
      };
    case 'if_closed':
      return {
        label: t('builder.param.ifClosed', 'If the {lead} is closed', { lead: leadWord() }),
        options: { leave: t('builder.param.leave', 'Leave it'), move: t('builder.param.move', 'Move it') },
      };
    case 'if_assigned':
      return {
        label: t('builder.param.ifAssigned', 'If someone already has it'),
        options: {
          keep: t('builder.param.keepOwner', 'Keep'),
          replace: t('builder.param.replaceOwner', 'Replace'),
        },
      };
  }
}

export const valueModeWords = {
  label: (): string => t('builder.value.mode', 'Value'),
  value: (): string => t('builder.value.typed', 'Type a value'),
  path: (): string => t('builder.value.path', 'Use a value from the {lead}', { lead: leadWord() }),
  pickerButton: (): string => t('builder.value.pick', 'Pick a value'),
  searchPlaceholder: (): string => t('builder.value.search', 'Search values'),
} as const;

/** Why what was typed is not a path. */
export function pathErrorWords(reason: PathReadError): string {
  const example = '{{lead.utm_params.gclid}}';
  switch (reason) {
    case 'empty':
      return t('builder.path.empty', 'Pick a value from the list, or type a path such as {example}.', {
        example,
      });
    case 'unclosed':
      return t('builder.path.unclosed', 'The path is not closed. It ends with two closing braces.');
    case 'extra_text':
      return t('builder.path.extraText', 'Use one path and nothing else: for example {example}.', {
        example,
      });
    case 'not_a_path':
      return t(
        'builder.path.notAPath',
        'This is not a path. Use small letters, digits and underscores, with dots between the parts: for example {example}.',
        { example },
      );
  }
}

/* ---- conditions ---- */

/** An operator as a comparison: "is", "contains", "is at least" (a date says "is on or after"). */
export function operatorWords(op: string, type = 'text'): string {
  const date = type === 'date' || type === 'datetime';
  switch (op) {
    case 'eq':
      return t('builder.op.eq', 'is');
    case 'neq':
      return t('builder.op.neq', 'is not');
    case 'gte':
      return date ? t('builder.op.gteDate', 'is on or after') : t('builder.op.gte', 'is at least');
    case 'lte':
      return date ? t('builder.op.lteDate', 'is on or before') : t('builder.op.lte', 'is at most');
    case 'gt':
      return date ? t('builder.op.gtDate', 'is after') : t('builder.op.gt', 'is more than');
    case 'lt':
      return date ? t('builder.op.ltDate', 'is before') : t('builder.op.lt', 'is less than');
    case 'contains':
      return t('builder.op.contains', 'contains');
    case 'not_contains':
      return t('builder.op.notContains', 'does not contain');
    case 'in':
      return t('builder.op.in', 'is one of');
    case 'not_in':
      return t('builder.op.notIn', 'is none of');
    case 'is_set':
      return t('builder.op.isSet', 'has a value');
    case 'is_empty':
      return t('builder.op.isEmpty', 'is empty');
    default:
      return readable(op);
  }
}

/* ---- the sentence that sums up a Setup ---- */

/** What the summary needs from elsewhere. Anything it cannot name is said as "one that is gone", never left blank. */
export interface SummaryNames {
  fieldLabel: (id: string) => string | undefined;
  /** the label of a choice, named by its field and its id */
  optionLabel: (fieldId: string, optionId: string) => string | undefined;
  tagLabel: (id: string) => string | undefined;
  /** the fields the conditions may name, to tell a number from a choice; optional */
  fields?: readonly ConditionFieldIn[];
}

const gone = (): string => t('builder.summary.gone', 'one that is gone');

function conditionPhrase(c: EditorStep, names: SummaryNames): string {
  if (c.type !== 'condition') return t('builder.summary.advancedCondition', 'an advanced condition');
  if (c.kind === 'business_hours') {
    return c.when === 'open'
      ? t('builder.summary.open', 'the Location is open')
      : t('builder.summary.closed', 'the Location is closed');
  }
  if (c.kind === 'contact_tag') {
    const tag = names.tagLabel(c.tag) ?? gone();
    return c.has
      ? t('builder.summary.hasTag', 'the {contact} has the tag {tag}', { contact: contactWord(), tag })
      : t('builder.summary.hasNoTag', 'the {contact} does not have the tag {tag}', {
          contact: contactWord(),
          tag,
        });
  }
  if (c.kind === 'visit') {
    if (c.test === 'upcoming_booking') {
      return c.is === 'present'
        ? t('builder.summary.hasNext', 'another {booking} is coming', { booking: bookingWord() })
        : t('builder.summary.hasNoNext', 'no other {booking} is coming', { booking: bookingWord() });
    }
    return c.op === 'gte'
      ? t(
          'builder.summary.daysAtLeast',
          'the last visit was at least {count, plural, one {# day} other {# days}} ago',
          { count: c.days },
        )
      : t(
          'builder.summary.daysLess',
          'the last visit was less than {count, plural, one {# day} other {# days}} ago',
          { count: c.days },
        );
  }
  const field = names.fieldLabel(c.target) ?? gone();
  const type = names.fields?.find((f) => f.id === c.target)?.type ?? 'text';
  const op = operatorWords(c.op, type);
  const show = (v: string | number | boolean): string => {
    if (typeof v === 'boolean') return v ? t('builder.summary.yes', 'yes') : t('builder.summary.no', 'no');
    if (typeof v === 'number') return String(v);
    return type === 'choice' || type === 'reference' ? (names.optionLabel(c.target, v) ?? gone()) : v;
  };
  const values = c.values ?? (c.value === undefined ? [] : [c.value]);
  if (values.length === 0) return `${field} ${op}`;
  return `${field} ${op} ${listWords(values.map(show))}`;
}

function stepPhrase(step: EditorStep, names: SummaryNames): string {
  switch (step.type) {
    case 'raw':
      return t('builder.summary.advanced', 'an advanced step');
    case 'wait':
      return t('builder.summary.wait', 'wait {time}', { time: durationWords(step.durationMs) });
    case 'wait_anchor':
      return step.offsetMs === 0
        ? t('builder.summary.waitAtStart', 'wait until the {booking} starts', { booking: bookingWord() })
        : step.offsetMs < 0
          ? t('builder.summary.waitBefore', 'wait until {time} before the {booking} starts', {
              time: durationWords(step.offsetMs),
              booking: bookingWord(),
            })
          : t('builder.summary.waitAfter', 'wait until {time} after the {booking} starts', {
              time: durationWords(step.offsetMs),
              booking: bookingWord(),
            });
    case 'wait_event':
      return t('builder.summary.waitEvent', 'wait for something to happen');
    case 'condition':
      return t('builder.summary.carryOn', 'carry on only if {condition}', {
        condition: conditionPhrase(step, names),
      });
    case 'action':
      return actionPhrase(step, names);
  }
}

function actionPhrase(step: ActionStep, names: SummaryNames): string {
  const p = step.params;
  switch (step.action) {
    case 'change_field':
      return p.field
        ? t('builder.summary.setField', 'set {field}', { field: names.fieldLabel(p.field) ?? gone() })
        : t('builder.summary.setFieldNone', 'set a field');
    case 'change_stage':
      return t('builder.summary.setStage', 'change the stage');
    case 'change_location':
      return t('builder.summary.setLocation', 'change the Location');
    case 'assign':
      return p.membership_id
        ? t('builder.summary.assignPerson', 'assign to a person')
        : t('builder.summary.assignRole', 'assign to a role');
    case 'create_task':
      return t('builder.summary.createTask', 'create a {task}', { task: taskWord() });
    case 'notify_staff':
      return t('builder.summary.notify', 'tell the staff');
    case 'tag_or_list':
      return p.op === 'remove'
        ? t('builder.summary.tagRemove', 'remove a tag')
        : t('builder.summary.tagAdd', 'add a tag');
    case 'send_message':
      return p.category === 'marketing'
        ? t('builder.summary.sendMarketing', 'send a marketing message')
        : t('builder.summary.sendMessage', 'send a message');
    case 'exit':
      return t('builder.summary.exit', 'stop here');
    default:
      return readable(step.action);
  }
}

/**
 * One line that sums up a Setup, in plain words: "If Source is Google and Campaign contains implant: set Product, assign to
 * a person, wait 1 day, create a task." A Setup without conditions says "Every time:". It names fields and choices and shows a
 * typed value as it stands (on the screen only); it never names a person or shows a message text.
 */
export function setupSummary(setup: EditorSetup, names: SummaryNames): string {
  if (setup.steps.length === 0) return t('builder.summary.nothing', 'Nothing happens yet.');
  const steps = setup.steps.map((s) => stepPhrase(s, names)).join(', ');
  if (setup.mode === 'none' || setup.conditions.length === 0)
    return t('builder.summary.always', 'Every time: {steps}.', { steps });
  const phrases = setup.conditions.map((c) => conditionPhrase(c, names));
  const conditions =
    setup.mode === 'any'
      ? new Intl.ListFormat(i18n.locale || undefined, { style: 'long', type: 'disjunction' }).format(phrases)
      : listWords(phrases);
  return t('builder.summary.if', 'If {conditions}: {steps}.', { conditions, steps });
}

/* ---- what is not complete ---- */

/** What is missing, as the end of a sentence: "choose a person or a role". Codes of `incompleteProblems` and `misfitProblems`. */
function missingPhrase(code: string): string | null {
  switch (code) {
    case 'person_required':
      return t('builder.missing.person', 'choose a person or a role');
    case 'field_required':
      return t('builder.missing.field', 'choose a field');
    case 'value_required':
      return t('builder.missing.value', 'fill in a value');
    case 'values_required':
      return t('builder.missing.values', 'choose at least one value');
    case 'path_invalid':
      return t('builder.missing.path', 'pick a value of the {lead}, or switch to a typed value', {
        lead: leadWord(),
      });
    case 'stage_required':
      return t('builder.missing.stage', 'choose a stage');
    case 'location_required':
      return t('builder.missing.location', 'choose a Location');
    case 'task_type_required':
      return t('builder.missing.taskType', 'choose the kind of {task}', { task: taskWord() });
    case 'notice_required':
      return t('builder.missing.notice', 'choose what the staff are told');
    case 'tag_required':
      return t('builder.missing.tag', 'choose a tag');
    case 'template_required':
      return t('builder.missing.template', 'choose a message template');
    case 'language_required':
      return t('builder.missing.language', 'choose a language');
    case 'category_required':
      return t('builder.missing.category', 'say what kind of message it is');
    case 'event_required':
      return t('builder.missing.event', 'choose what to wait for');
    case 'anchor_required':
      return t('builder.missing.anchor', 'choose the date to wait for');
    case 'days_invalid':
      return t('builder.missing.days', 'give a whole number of days');
    case 'not_for_this_record':
      return t(
        'builder.missing.notForRecord',
        'remove it or change what starts this automation: it does not fit the record that starts it',
      );
    case 'action_unknown':
      return t('builder.missing.actionUnknown', 'remove it: the system does not know what it does');
    default:
      return null;
  }
}

/**
 * A problem as one line the summary links from: "Setup 2: choose a person in step 3." `position` comes from `positionOf`.
 * A Setup without steps says "Add what should happen". The link of the line goes to the row.
 */
export function problemWords(
  problem: Pick<Problem, 'code' | 'section'>,
  position: { setup: number; row: number | null } | null,
): string {
  const setup = position?.setup ?? 0;
  switch (problem.code) {
    case 'setup_empty':
      return t('builder.problem.setupEmpty', 'Setup {setup}: add what should happen.', { setup });
    case 'condition_required':
      return t(
        'builder.problem.conditionRequired',
        'Setup {setup}: add a condition, or choose "No conditions".',
        { setup },
      );
    case 'no_conditions_allowed':
      return t(
        'builder.problem.noConditions',
        'Setup {setup}: remove the conditions, or choose "All of these" or "Any of these".',
        { setup },
      );
    default: {
      const what = missingPhrase(problem.code) ?? readable(problem.code);
      if (!position || position.row === null)
        return t('builder.problem.inSetup', 'Setup {setup}: {what}.', { setup, what });
      return problem.section === 'conditions'
        ? t('builder.problem.inCondition', 'Setup {setup}: {what} in condition {row}.', {
            setup,
            what,
            row: position.row,
          })
        : t('builder.problem.inStep', 'Setup {setup}: {what} in step {row}.', {
            setup,
            what,
            row: position.row,
          });
    }
  }
}

/** The mark on a tab with a mistake: hidden text for a screen reader (the mark itself is not only a colour). */
export const tabMistakeWords = (): string => t('builder.problem.tabMark', 'has a mistake');

/* ---- warnings ---- */

export function warningWords(code: WarningCode): string {
  switch (code) {
    case 'marketing_within_hour':
      return t(
        'builder.warning.marketing',
        'Only one marketing message an hour is sent to a person. The second may be left out.',
      );
    case 'retired_stage':
      return t('builder.warning.retiredStage', 'This stage was retired.');
    case 'retired_option':
      return t('builder.warning.retiredOption', 'This option was retired.');
    case 'unknown_path':
      return t(
        'builder.warning.unknownPath',
        'We have not seen this value yet. The step is skipped when it is empty.',
      );
    case 'plain_digits':
      return t(
        'builder.warning.plainDigits',
        'A long number is fine for an id, such as a campaign. A phone number typed here is not recognised, so do not type one.',
      );
  }
}

export const warningLine = (w: Pick<Warning, 'code'>): string => warningWords(w.code);

/* ---- what the server refused ---- */

/** The codes of the settings of a step (`steps.params`), from the actions of M16-08c. */
function paramCodeWords(code: string): string | null {
  switch (code) {
    case 'field_required':
      return t('builder.refusal.fieldRequired', 'A step that changes a field needs a field.');
    case 'value_required':
      return t('builder.refusal.valueRequired', 'A step that changes a field needs a value.');
    case 'value_not_allowed':
      return t('builder.refusal.valueNotAllowed', 'This value cannot be saved in this field.');
    case 'path_not_available':
      return t('builder.refusal.pathNotAvailable', 'Using a value from the {lead} is not available yet.', {
        lead: leadWord(),
      });
    case 'from_invalid':
      return t(
        'builder.refusal.fromInvalid',
        'A step must say whether its value is typed or taken from the {lead}.',
        { lead: leadWord() },
      );
    case 'if_filled_invalid':
    case 'if_closed_invalid':
    case 'if_assigned_invalid':
      return t('builder.refusal.choiceInvalid', 'A step has an answer that is not one of the choices.');
    case 'stage_required':
      return t('builder.refusal.stageRequired', 'A step that changes the stage needs a stage.');
    case 'lost_reason_invalid':
      return t('builder.refusal.lostReason', 'The reason for losing is not one the system knows.');
    case 'location_required':
      return t('builder.refusal.locationRequired', 'A step that changes the Location needs a Location.');
    case 'role_or_person':
      return t('builder.refusal.rolePerson', 'A step assigns to a role or to a person, not both.');
    case 'unknown_field':
      return t('builder.refusal.unknownField', 'A step names a field that is gone or that you may not use.');
    case 'field_not_allowed':
      return t('builder.refusal.fieldNotAllowed', 'This field cannot be changed by an automation.');
    case 'field_external':
      return t(
        'builder.refusal.fieldExternal',
        'This field is kept by another system, so it cannot be changed here.',
      );
    case 'wrong_entity':
      return t('builder.refusal.wrongEntity', 'This does not fit the record that starts the automation.');
    default:
      return null;
  }
}

/** The codes of a condition (`steps.condition`) that today's words do not have. */
function conditionCodeWords(code: string): string | null {
  switch (code) {
    case 'unknown_kind':
    case 'unknown_key':
    case 'unknown_test':
      return t('builder.refusal.conditionUnknown', 'A condition is of a kind the system does not know.');
    case 'invalid_fact':
    case 'invalid_field':
      return t('builder.refusal.conditionTarget', 'A condition names a field that cannot be used.');
    case 'unknown_operator':
      return t(
        'builder.refusal.conditionOperator',
        'A condition compares a field in a way the system does not know.',
      );
    case 'value_missing':
      return t('builder.refusal.conditionValueMissing', 'A condition needs a value.');
    case 'value_unexpected':
      return t('builder.refusal.conditionValueUnexpected', 'A condition has a value it does not need.');
    case 'invalid_tag':
      return t('builder.refusal.conditionTag', 'A condition needs a tag.');
    default:
      return null;
  }
}

/**
 * The server's refusal as a sentence. The pairs of the new form and of M16-08b and 08c are here; the older ones are today's
 * words (`definitionErrorWords`, which still says which part was refused for a pair nobody knows).
 */
export function refusalWords(field: string, code: string): string {
  const pair = `${field}:${code}`;
  switch (pair) {
    case 'definition:unknown_field':
    case 'setups:unknown_field':
      return t('builder.refusal.unknownKey', 'This automation holds something the system does not know.');
    case 'definition:invalid':
      return t('builder.refusal.definitionInvalid', 'This automation could not be read.');
    case 'setups:required':
      return t('builder.refusal.setupsRequired', 'An automation needs at least one Setup.');
    case 'setups:invalid':
      return t('builder.refusal.setupsInvalid', 'The Setups of this automation could not be read.');
    case 'setups:too_many':
      return t('builder.refusal.setupsTooMany', 'There are more Setups than one automation may have.');
    case 'setups.id:invalid':
    case 'setups.id:duplicate':
      return t(
        'builder.refusal.setupId',
        'Two Setups have the same name inside, or a Setup name is not allowed.',
      );
    case 'setups.title:invalid':
      return t(
        'builder.refusal.setupTitle',
        'A Setup name is too long or has a character that is not allowed.',
      );
    case 'setups.mode:invalid':
      return t(
        'builder.refusal.setupMode',
        'A Setup has a choice between "all" and "any" that is not allowed.',
      );
    case 'setups.mode:no_conditions_allowed':
      return t('builder.refusal.noConditionsAllowed', 'A Setup with no conditions cannot hold conditions.');
    case 'setups.mode:condition_required':
      return t(
        'builder.refusal.conditionRequired',
        'A Setup that needs "all" or "any" of its conditions needs at least one condition.',
      );
    case 'setups.conditions:too_many':
      return t('builder.refusal.conditionsTooMany', 'A Setup has more conditions than it may have.');
    case 'setups.conditions:not_a_condition':
    case 'setups.conditions:invalid':
      return t('builder.refusal.notACondition', 'A Setup holds a condition that could not be read.');
    case 'setups.conditions:duplicate':
      return t('builder.refusal.conditionDuplicate', 'Two conditions have the same name inside.');
    case 'setups.steps:required':
      return t('builder.refusal.stepsRequired', 'Every Setup needs at least one step.');
    case 'setups.steps:too_many':
      return t('builder.refusal.setupStepsTooMany', 'A Setup has more steps than it may have.');
    case 'setups.steps:too_many_in_all':
      return t(
        'builder.refusal.stepsTooManyInAll',
        'There are more steps in all the Setups than one automation may have.',
      );
    case 'sync_grace_ms:invalid':
    case 'emits:invalid':
    case 'triggerFilter.changedField:invalid':
    case 'triggerFilter.changedField:wrong_entity':
    case 'triggerFilter:not_available':
      return t('builder.refusal.startSetting', 'A setting of what starts this automation is not allowed.');
    case 'emits:cycle':
      return t(
        'builder.refusal.cycle',
        'This automation could start itself through others. Remove a step that starts another automation.',
      );
    default:
  }
  if (field === 'steps.params') {
    const known = paramCodeWords(code);
    if (known) return known;
  }
  if (field === 'steps.condition') {
    const known = conditionCodeWords(code);
    if (known) return known;
  }
  return definitionErrorWords(field, code);
}

/** The refusal of a new name for an automation. */
export function renameRefusalWords(code: string): string {
  switch (code) {
    case 'duplicate':
      return t('builder.refusal.nameDuplicate', 'Another automation already has this name.');
    case 'name_reserved':
      return t('builder.refusal.nameReserved', 'This name is kept for the system. Choose another one.');
    default:
      return t('builder.refusal.nameOther', 'This name cannot be used.');
  }
}

/** A refusal at its place: "Setup 2: ..." with the sentence. Where the refusal could not be placed, only the sentence. */
export function refusalLine(
  e: { field: string; code: string },
  where: RowRef & { level: 'row' | 'setup' | 'definition' },
  position: { setup: number; row: number | null } | null,
): string {
  const what = refusalWords(e.field, e.code);
  if (where.level === 'definition' || !position) return what;
  return t('builder.refusal.at', 'Setup {setup}: {what}', { setup: position.setup, what });
}

/** Re-exported so a screen takes its words from one place. */
export { durationWords, taskTypeWords };
