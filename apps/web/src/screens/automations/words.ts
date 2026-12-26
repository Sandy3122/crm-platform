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
import { listWords, zoneLabel } from '@/lib/format';
import { ENTITY_DEFAULTS, type EntityKey } from '@/nav/entities';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { bookingWord } from '../settings/attention-words';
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
  WarningCode,
} from './model';
import { type PathReadError, pathToText } from './paths';
import { readable, triggerWord } from './run-words';
import { definitionErrorWords, durationWords, taskTypeWords } from './step-words';

const leadWord = (): string => lower(entityLabel('inquiry', 'one'));
const taskWord = (): string => lower(entityLabel('task', 'one'));
/** The word of the record an automation starts from; the lead's when the record type is not known (yet). */
export const recordWord = (entity?: string): string =>
  entity !== undefined && entity in ENTITY_DEFAULTS
    ? lower(entityLabel(entity as EntityKey, 'one'))
    : leadWord();
const contactWord = (): string => lower(entityLabel('contact', 'one'));

export { triggerWord };

/* ---- the page ---- */

/** Fixed help above the tabs. No "left" or "right": the tabs run the other way in a right-to-left language. */
export const setupsHelp = (): string =>
  t('builder.setups.help', 'Setups run in the order of the tabs. Every Setup that fits runs.');

export const emptySetupWords = (): string => t('builder.setup.empty', 'Add what should happen.');
export const advancedStepWords = (): string => t('builder.step.advanced', 'Advanced step, kept as it is');
export const advancedConditionWords = (): string =>
  t('builder.condition.advanced', 'Advanced condition, kept as it is');
export const advancedStepHint = (): string =>
  t('builder.step.advancedHint', 'This screen cannot show it. It still runs and can be moved or removed.');

/** The name on a Setup's tab: "1 Google implants", or "Setup 1" when it has no title. */
export function setupTabName(position: number, title: string): string {
  return title.trim() === ''
    ? t('builder.setup.untitled', 'Setup {n}', { n: position })
    : t('builder.setup.titled', '{n} {title}', { n: position, title });
}

export function modeWords(mode: SetupMode): string {
  switch (mode) {
    case 'all':
      return t('builder.mode.all', 'All of these are true');
    case 'any':
      return t('builder.mode.any', 'Any one of these is true');
    case 'none':
      return noneModeWords();
  }
}

/** What a Setup without conditions says: it runs every time, and how to narrow it. */
export const noneModeWords = (entity?: string): string =>
  t('builder.mode.none', 'Runs for every {record}. Add a condition to narrow it.', {
    record: recordWord(entity),
  });

/** The same for a person who can only look: nothing to add. */
export const noneModeViewWords = (entity?: string): string =>
  t('builder.mode.noneView', 'Runs for every {record}.', { record: recordWord(entity) });

/** A phrase as the start of a line: the first letter in capitals (the phrases are made to follow other words). */
export const capital = (text: string): string =>
  `${text.charAt(0).toLocaleUpperCase(i18n.locale || undefined)}${text.slice(1)}`;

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
  rowRemoved: (): string => t('builder.announce.rowRemoved', 'Removed. You can undo it.'),
  mistakes: (count: number): string =>
    t(
      'builder.announce.mistakes',
      '{count, plural, one {# thing needs} other {# things need}} fixing before saving.',
      { count },
    ),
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

/** An action that is on but not for this record type: its name and the record types it is for (nothing is hidden without a word). */
export function onlyForWords(kind: string, entityTypes: readonly string[]): string {
  const types = listWords(
    entityTypes.map((e) => (e in ENTITY_DEFAULTS ? lower(entityLabel(e as EntityKey, 'many')) : e)),
  );
  return t('builder.action.onlyFor', '{action} (only for {types})', { action: actionTitle(kind), types });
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
      return t('builder.action.createTask', 'Create {task}', { task: taskWord() });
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
  const example = pathToText('lead.utm_params.gclid');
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
        'This is not a path. Use small letters, digits and underscores, with dots between parts, such as {example}.',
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
    if (type === 'choice' || type === 'reference') return names.optionLabel(c.target, v) ?? gone();
    // a value that holds a comma is quoted, so a list reads as the list it is ("Smith, John" is one value)
    return /[,"]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
  };
  const values = c.values ?? (c.value === undefined ? [] : [c.value]);
  if (values.length === 0) return `${field} ${op}`;
  return `${field} ${op} ${listWords(values.map(show))}`;
}

/** The date a wait counts from, as a phrase after "before" or "after": the visit's own times, or a date field of the record. */
export function anchorWords(anchor: string, names: Pick<SummaryNames, 'fieldLabel'>): string {
  switch (anchor) {
    case 'booking.starts_at':
      return t('builder.anchor.starts', 'the {booking} starts', { booking: bookingWord() });
    case 'booking.ends_at':
      return t('builder.anchor.ends', 'the {booking} ends', { booking: bookingWord() });
    case 'booking_attendee.attended_at':
      return t('builder.anchor.attended', 'the {booking} is marked as attended', { booking: bookingWord() });
    default:
      return names.fieldLabel(anchor) ?? gone();
  }
}

function stepPhrase(step: EditorStep, names: SummaryNames): string {
  switch (step.type) {
    case 'raw':
      return t('builder.summary.advanced', 'an advanced step');
    case 'wait':
      return t('builder.summary.wait', 'wait {time}', { time: durationWords(step.durationMs) });
    case 'wait_anchor': {
      const anchor = anchorWords(step.anchor, names);
      return step.offsetMs === 0
        ? t('builder.summary.waitAtStart', 'wait until {anchor}', { anchor })
        : step.offsetMs < 0
          ? t('builder.summary.waitBefore', 'wait until {time} before {anchor}', {
              time: durationWords(step.offsetMs),
              anchor,
            })
          : t('builder.summary.waitAfter', 'wait until {time} after {anchor}', {
              time: durationWords(step.offsetMs),
              anchor,
            });
    }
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
      return t('builder.summary.createTask', 'create {task}', { task: taskWord() });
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
    case 'entry_unreadable':
      return t('builder.missing.entry', 'fix what you typed, it cannot be read yet');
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
    case 'op_required':
      return t('builder.missing.op', 'say whether the tag is put on or taken off');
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
        'remove it or change the start: it does not fit the record that starts this',
      );
    case 'visit_only_values':
      return t(
        'builder.missing.visitOnly',
        'take out the {booking} settings: buttons, recipients and values',
        { booking: bookingWord() },
      );
    case 'marketing_only':
      return t('builder.missing.marketingOnly', 'choose Marketing for this message');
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
    case 'no_steps_yet':
      return t('builder.warning.noSteps', 'This does nothing yet. Add a step; this wait can stay or go.');
    case 'ad_values_on_new_lead':
      return t(
        'builder.warning.adValuesNewLead',
        'A {lead} from a WhatsApp chat gets ad values and the click only when someone links the chat. To act on them, start from "{start}".',
        { lead: leadWord(), start: triggerWord('inquiry.stage_changed') },
      );
    case 'changed_while_waiting':
      return t(
        'builder.warning.changedWhileWaiting',
        'The {lead} may change while this waits. Add "Continue only if" before the message.',
        { lead: leadWord() },
      );
  }
}

/**
 * The warnings of the server (`POST /v1/workflow-checks`, `GET /v1/workflows/{id}/warnings`): codes only. They never stop a
 * save or a publish. An unknown path, a hidden one and a misspelt one share one sentence on purpose: the answer must not tell
 * whether a field with a special right exists.
 */
export function checkWarningWords(code: string): string {
  switch (code) {
    case 'path_unknown':
      return t(
        'builder.check.pathUnknown',
        'We do not know this value. If it is empty, the step is skipped.',
      );
    case 'path_personal':
      return t(
        'builder.check.pathPersonal',
        'This name usually holds a person. It is not read, so the step is skipped.',
      );
    case 'path_click_id_kept':
      return t(
        'builder.check.pathClickIdKept',
        'The field keeps this click id. The click id itself is deleted after 90 days.',
      );
    case 'path_never_fits':
      return t(
        'builder.check.pathNeverFits',
        'This value never fits this field, so the step is always skipped. Choose another.',
      );
    case 'plain_number':
      return t(
        'builder.check.plainNumber',
        'A long number is fine for an id, such as a campaign. A phone number typed here is not recognised.',
      );
    case 'unique_field':
      return t(
        'builder.check.uniqueField',
        'No two {lead} may hold the same value in this field. If one does, the step is skipped.',
        { lead: leadWord() },
      );
    case 'marketing_within_hour':
      return warningWords('marketing_within_hour');
    case 'first_name_may_be_unknown':
      return t(
        'builder.check.firstNameUnknown',
        'With no first name known, a neutral word is used, never {lead}.',
        { lead: leadWord() },
      );
    case 'may_message_twice':
      return t(
        'builder.check.messageTwice',
        'A new {lead} also makes a new customer, so one person may get a message from this and another automation.',
        { lead: leadWord() },
      );
    default:
      return t('builder.check.other', 'The system has a note about this step: {code}.', {
        code: code.replace(/_/g, ' '),
      });
  }
}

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
    case 'path_required':
      return t('builder.refusal.pathRequired', 'A step that uses a value of the {lead} needs the value.', {
        lead: leadWord(),
      });
    case 'path_invalid':
      return t(
        'builder.refusal.pathInvalid',
        'A path is one value in double braces, with no text around it and no formula.',
      );
    case 'value_personal':
      return t(
        'builder.refusal.valuePersonal',
        'A value looks like an e-mail address or a phone number. Personal details cannot be saved here.',
      );
    case 'param_unknown':
      return t('builder.refusal.paramUnknown', 'A step has a setting that does not belong to it.');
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
    case 'answer_not_allowed':
      return t('builder.refusal.answerNotAllowed', 'Choose Marketing for this message.');
    case 'answer_too_late':
      return t(
        'builder.refusal.answerTooLate',
        'An answer must go out within a day of the request. Shorten the waits, or choose Marketing.',
      );
    case 'field_not_for_lead':
    case 'field_not_for_contact':
      return t(
        'builder.refusal.fieldNotForLead',
        'A message to a {lead} or customer uses only the first name and the Location name, and has no buttons.',
        { lead: leadWord() },
      );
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
    case 'publish:forbidden':
      return t('builder.refusal.publishForbidden', 'You may save drafts here, but not publish them.');
    case 'allow_chained:forbidden':
      return t(
        'builder.refusal.chainedForbidden',
        'Starting this from another automation needs a right you do not have.',
      );
    case 'emits:cycle':
      return t(
        'builder.refusal.cycle',
        'This automation could start itself through others. Remove a step that starts another automation.',
      );
    default:
  }
  // an earlier version had this Setup and a later one dropped it: a Setup that comes back is a new one with a new id
  if (field === 'setups.id') return setupIdReusedWords();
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

/**
 * The refusal of a Setup id that an earlier published version had and a later one dropped (publish). Plain words: what it means
 * for the person and what to do, with no id in them. The builder gives every added or copied Setup an id of its own, so this is met
 * only by a draft written some other way (an older tab, the API).
 */
export const setupIdReusedWords = (): string =>
  t(
    'builder.refusal.setupIdReused',
    'This Setup was removed in an earlier version and cannot come back changed. Copy it, remove the original, then publish.',
  );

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

/* ---- the path picker ---- */

/** The heading of a group of values a step may copy (`group` of `GET /v1/workflow-action-fields`). */
export function pathGroupWords(group: string): string {
  switch (group) {
    case 'lead':
      return t('builder.pathGroup.lead', 'The {lead}', { lead: leadWord() });
    case 'latest_visit':
      return t('builder.pathGroup.latestVisit', 'How the latest visit came in');
    case 'first_visit':
      return t('builder.pathGroup.firstVisit', 'How the first visit came in');
    case 'click_id':
      return t('builder.pathGroup.clickId', 'Click ids');
    case 'field':
      return t('builder.pathGroup.field', 'Fields of the {lead}', { lead: leadWord() });
    default:
      return readable(group);
  }
}

/** The ready-made field "Working source" says what it is for (M16-08c). Shown beside it in a list of fields. */
export const workingSourceHint = (): string =>
  t('builder.workingSource.hint', 'A ready-made field for the source you work with. A step can set it.', {
    lead: leadWord(),
  });

/** The person in a pick list: the sign-in e-mail when the route gave one, else a short id. Never a guessed name. */
export function personWords(label: string | null, id: string): string {
  return label && label.trim() !== ''
    ? label
    : t('builder.person.short', 'Person {id}', { id: id.replace(/-/g, '').slice(0, 6) });
}

export const pathFieldWords = {
  label: (): string => t('builder.value.pathLabel', 'Value from the {lead}', { lead: leadWord() }),
  help: (): string =>
    t('builder.value.pathHelp', 'Pick it from the list, or type its name between double braces.'),
  nothingFound: (): string => t('builder.value.nothingFound', 'No value like that.'),
} as const;

/** One row as a short phrase (the line a folded card shows). */
export const rowPhrase = (row: EditorStep, names: SummaryNames): string =>
  row.type === 'condition' ? conditionPhrase(row, names) : stepPhrase(row, names);

/** What a row still needs, as a sentence of its own for the note under the row ("Choose a person or a role."). */
export function rowProblemWords(code: string): string {
  const what = missingPhrase(code);
  if (!what) return readable(code);
  return `${what.charAt(0).toLocaleUpperCase(i18n.locale || undefined)}${what.slice(1)}.`;
}

/** What is said beside a typed value that does not read (entry.tsx). */
export const entryWords = {
  number: (): string => t('builder.entry.number', 'Enter a number, such as 5, -2.5 or 0.75.'),
  date: (): string => t('builder.entry.date', 'Enter a real date.'),
  datetime: (): string => t('builder.entry.datetime', 'Enter a real date and time.'),
  zone: (zone: string | null): string =>
    t(
      'builder.entry.zone',
      "Typed on the clock of {zone}, your first Location's zone, and kept as one exact moment. If this time comes twice when the clock goes back, the later one is used.",
      { zone: zoneLabel(zone) },
    ),
  days: (): string => t('builder.entry.days', 'Enter a whole number of days, 0 or more.'),
  hours: (max: number): string =>
    t('builder.entry.hours', 'Enter a whole number of hours from 0 to {max}.', { max }),
  list: (): string =>
    t(
      'builder.entry.listHelp',
      'Separate values with commas. Put a value that holds a comma in double quotes.',
    ),
  length: (reason: 'not_a_number' | 'too_short' | 'too_long', min: string, max: string): string =>
    reason === 'not_a_number'
      ? t('builder.entry.lengthNumber', 'Enter a number, such as 2 or 1.5.')
      : reason === 'too_short'
        ? t('builder.entry.lengthShort', 'That is too short. The shortest is {min}.', { min })
        : t('builder.entry.lengthLong', 'That is too long. The longest is {max}.', { max }),
  stillTyped: (): string =>
    t(
      'builder.entry.stillTyped',
      'Some of what you typed cannot be read yet. Fix the marked fields, then save.',
    ),
} as const;
