// The step rules of the automation editor (M6-17): reading a definition into a list the editor can hold, writing it
// back, moving steps, and saying in plain words what each step will do and when. Pure functions only - no React, no
// network - so the wording and the ordering are tested on their own (automations-steps.test.ts).
//
// Two rules the whole editor rests on:
//   * A definition carries CODES, numbers and ids, never free text and never personal data (PADR-051 `05d`; the
//     server refuses anything else). So every control here picks from a list or takes a number.
//   * A step this version of the screen does not understand is KEPT AS IT IS (`raw`), shown as such and written back
//     unchanged. A newer automation is never silently emptied by an older screen. "Does not understand" means any
//     key, value type or action kind this screen has no control for: such a step is kept whole, never half read.
import { i18n } from '@lingui/core';
import { codeLabel } from '@/lib/code-label';
import { listWords } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { bookingWord } from './attention-words';
import { actionWord } from './automations-words';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** The anchor the engine offers (src/platform/automation/engine.ts ANCHORS): the start of the visit. */
export const ANCHOR = 'booking.starts_at';
/** A step id: lower case, digits and underscores (the engine's CODE pattern). */
const CODE = /^[a-z][a-z0-9_.]{0,63}$/;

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
/** The code of a task type or of a staff notice: a code, not a sentence (the contract's own pattern). */
export const TYPE_CODE = /^[a-z][a-z0-9_.:-]{0,63}$/;
export const MAX_DUE_HOURS = 24 * 90;

/* ---- the step model ---- */

export interface WaitStep {
  id: string;
  type: 'wait_anchor';
  anchor: string;
  offsetMs: number;
}
export interface ActionStep {
  id: string;
  type: 'action';
  action: string;
  guards: string[];
  params: Record<string, string>;
  dropAfterMs?: number;
  /** `guards` or `params` were stored empty (`[]`, `{}`): written back empty, so the stored step stays as it was. */
  keepEmpty?: ('guards' | 'params')[];
}
export type ConditionStep =
  | { id: string; type: 'condition'; kind: 'business_hours'; when: 'open' | 'closed' }
  | { id: string; type: 'condition'; kind: 'contact_tag'; tag: string; has: boolean }
  | {
      id: string;
      type: 'condition';
      kind: 'field';
      field: string;
      op: string;
      value?: string | number | boolean;
    };
/** A step made by a newer version of the product: kept exactly as it came and written back unchanged. */
export interface RawStep {
  id: string;
  type: 'raw';
  raw: Record<string, unknown>;
}
export type EditorStep = WaitStep | ActionStep | ConditionStep | RawStep;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The actions this screen has controls for. Any other action (a number or yes/no setting, "set a field", "move to a
 * stage", "set the Location", "give it to a named person", whatever comes next) is a `raw` step: shown by its name,
 * moved or removed here, changed in the editor that knows it (M16-08d).
 */
export const EDITABLE_ACTIONS: readonly string[] = [
  'send_message',
  'create_task',
  'notify_staff',
  'assign',
  'tag_or_list',
  'exit',
];
/**
 * The settings each of those actions takes in this screen. A step with another setting (the same action, but a named
 * person for `assign`, say) is kept whole, because the controls here would show it as something it is not.
 */
const PARAM_KEYS: Record<string, (key: string) => boolean> = {
  send_message: (k) =>
    ['template', 'language', 'category', 'recipients', 'reply_buttons'].includes(k) || k.startsWith('var_'),
  create_task: (k) => ['type_code', 'due_in_hours', 'due_in_working_days'].includes(k),
  notify_staff: (k) => k === 'notice',
  assign: (k) => k === 'role_id',
  tag_or_list: (k) => k === 'tag_id' || k === 'op',
  exit: () => false,
};
/**
 * A wait the controls can show without changing it: whole hours, and either whole days or at most 365 hours (the
 * controls take 0 to 365 of hours or days). Any other offset, such as 90 minutes, would be rounded on the first edit.
 */
function isEditableOffset(v: unknown): v is number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  const abs = Math.abs(v);
  if (abs % HOUR_MS !== 0) return false;
  return abs % DAY_MS === 0 ? abs / DAY_MS <= 365 : abs / HOUR_MS <= 365;
}
const WAIT_KEYS: readonly string[] = ['id', 'type', 'anchor', 'offsetMs'];
const ACTION_KEYS: readonly string[] = ['id', 'type', 'action', 'guards', 'params', 'dropAfterMs'];
const hasOnly = (raw: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(raw).every((k) => keys.includes(k));

/** The comparisons this screen can hold: those from before M16-08b. The server knows more; any other one stays `raw`. */
const KNOWN_OPERATORS: readonly string[] = ['eq', 'neq', 'gte', 'lte', 'is_set', 'is_empty'];
/** The keys each condition kind carries today. A condition with any other key is kept as it came (`raw`). */
const CONDITION_KEYS: Record<string, readonly string[]> = {
  business_hours: ['id', 'type', 'kind', 'when'],
  contact_tag: ['id', 'type', 'kind', 'tag', 'has'],
  field: ['id', 'type', 'kind', 'field', 'op', 'value'],
};
const onlyKnownKeys = (raw: Record<string, unknown>, kind: string): boolean =>
  Object.keys(raw).every((k) => CONDITION_KEYS[kind]?.includes(k));

/** One step of a stored definition, as the editor holds it. Anything unexpected becomes a `raw` step. */
export function readStep(raw: Record<string, unknown>, index: number): EditorStep {
  const kept: EditorStep = { id: str(raw.id) ?? `step_${index + 1}`, type: 'raw', raw };
  const id = str(raw.id);
  if (id === undefined) return kept;
  if (
    raw.type === 'wait_anchor' &&
    hasOnly(raw, WAIT_KEYS) &&
    isEditableOffset(raw.offsetMs) &&
    raw.anchor === ANCHOR
  ) {
    return { id, type: 'wait_anchor', anchor: str(raw.anchor) ?? ANCHOR, offsetMs: raw.offsetMs };
  }
  if (
    raw.type === 'action' &&
    EDITABLE_ACTIONS.includes(str(raw.action) ?? '') &&
    hasOnly(raw, ACTION_KEYS) &&
    (raw.guards === undefined ||
      (Array.isArray(raw.guards) && raw.guards.every((g) => typeof g === 'string'))) &&
    (raw.params === undefined ||
      (isRecord(raw.params) &&
        Object.entries(raw.params).every(
          ([k, v]) => typeof v === 'string' && PARAM_KEYS[str(raw.action) ?? '']?.(k) === true,
        ))) &&
    (raw.dropAfterMs === undefined || typeof raw.dropAfterMs === 'number')
  ) {
    const guards = (raw.guards ?? []) as string[];
    const params = { ...((raw.params ?? {}) as Record<string, string>) };
    const keepEmpty: ('guards' | 'params')[] = [];
    if (Array.isArray(raw.guards) && guards.length === 0) keepEmpty.push('guards');
    if (isRecord(raw.params) && Object.keys(params).length === 0) keepEmpty.push('params');
    return {
      id,
      type: 'action',
      action: str(raw.action) ?? '',
      guards: [...guards],
      params,
      ...(typeof raw.dropAfterMs === 'number' ? { dropAfterMs: raw.dropAfterMs } : {}),
      ...(keepEmpty.length > 0 ? { keepEmpty } : {}),
    };
  }
  // a condition with a key, a comparison or a kind this screen does not know is kept whole: reading it into the
  // fields above and writing it back would drop the part that decides who gets a message
  if (raw.type === 'condition' && typeof raw.kind === 'string' && onlyKnownKeys(raw, raw.kind)) {
    if (raw.kind === 'business_hours' && (raw.when === 'open' || raw.when === 'closed')) {
      return { id, type: 'condition', kind: 'business_hours', when: raw.when };
    }
    if (raw.kind === 'contact_tag' && str(raw.tag) !== undefined && typeof raw.has === 'boolean') {
      return { id, type: 'condition', kind: 'contact_tag', tag: str(raw.tag) ?? '', has: raw.has };
    }
    if (
      raw.kind === 'field' &&
      str(raw.field) !== undefined &&
      KNOWN_OPERATORS.includes(str(raw.op) ?? '') &&
      (raw.value === undefined || ['string', 'number', 'boolean'].includes(typeof raw.value))
    ) {
      const value = raw.value;
      return {
        id,
        type: 'condition',
        kind: 'field',
        field: str(raw.field) ?? '',
        op: str(raw.op) ?? '',
        ...(typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
          ? { value }
          : {}),
      };
    }
  }
  return kept;
}

export function readSteps(definition: { steps: Record<string, unknown>[] } | null | undefined): EditorStep[] {
  const steps = definition?.steps;
  // a server that answered something other than a list must not empty the screen or throw
  return Array.isArray(steps) ? steps.map((s, i) => readStep(s, i)) : [];
}

/** A definition made of Setups (M16-08a1): this screen reads only `steps`, so it must not offer to change it (M16-08d will). */
export function hasSetups(definition: object | null | undefined): boolean {
  return definition != null && 'setups' in definition;
}

/** The stored definition with its steps replaced: every other part of it (a filter on the start, for example) stays. */
export function withSteps(
  stored: object | null | undefined,
  steps: EditorStep[],
): { steps: Record<string, unknown>[] } {
  return { ...stored, steps: writeSteps(steps) };
}

/** What the saved automation looks like to the editor: the draft if there is one, else the live version. */
interface StoredWorkflow {
  trigger_event: string;
  allow_chained: boolean;
  definition?: object | null;
  draft?:
    | ({ trigger_event: string; allow_chained?: boolean; definition: object } & Record<string, unknown>)
    | null;
}

/**
 * The body of "save the draft": the draft as it is stored with only the steps replaced. Every other key of the
 * automation (its start, its conditions, anything a newer version added) goes back as it came.
 */
export function draftBody(workflow: StoredWorkflow, steps: EditorStep[]) {
  const stored = workflow.draft?.definition ?? workflow.definition;
  return {
    ...workflow.draft,
    trigger_event: workflow.draft?.trigger_event ?? workflow.trigger_event,
    allow_chained: workflow.draft?.allow_chained ?? workflow.allow_chained,
    definition: withSteps(stored, steps),
  };
}

/** A condition on a field of the record, whether the screen can show it or only keeps it. */
export function isFieldCondition(step: EditorStep): boolean {
  if (step.type === 'raw') return step.raw.type === 'condition' && step.raw.kind === 'field';
  return step.type === 'condition' && step.kind === 'field';
}

/** The action a step does, also for a step this screen only keeps: for the permissions and for its name. */
export function actionKindOf(step: EditorStep): string | undefined {
  if (step.type === 'action') return step.action;
  return step.type === 'raw' && step.raw.type === 'action' ? str(step.raw.action) : undefined;
}

/** Back to what the API stores. A `raw` step goes back byte for byte; nothing is added to any step. */
export function writeStep(step: EditorStep): Record<string, unknown> {
  if (step.type === 'raw') return step.raw;
  if (step.type === 'wait_anchor') {
    return { id: step.id, type: 'wait_anchor', anchor: step.anchor, offsetMs: step.offsetMs };
  }
  if (step.type === 'action') {
    return {
      id: step.id,
      type: 'action',
      action: step.action,
      ...(step.guards.length > 0 || step.keepEmpty?.includes('guards') ? { guards: step.guards } : {}),
      ...(Object.keys(step.params).length > 0 || step.keepEmpty?.includes('params')
        ? { params: step.params }
        : {}),
      ...(step.dropAfterMs !== undefined ? { dropAfterMs: step.dropAfterMs } : {}),
    };
  }
  if (step.kind === 'business_hours') {
    return { id: step.id, type: 'condition', kind: 'business_hours', when: step.when };
  }
  if (step.kind === 'contact_tag') {
    return { id: step.id, type: 'condition', kind: 'contact_tag', tag: step.tag, has: step.has };
  }
  return {
    id: step.id,
    type: 'condition',
    kind: 'field',
    field: step.field,
    op: step.op,
    ...(step.value !== undefined ? { value: step.value } : {}),
  };
}

export const writeSteps = (steps: readonly EditorStep[]): Record<string, unknown>[] => steps.map(writeStep);

/* ---- adding, moving, removing ---- */

/** A new step id that is not in use: `wait_2`, `send_3`. Ids are codes and never say anything about a person. */
export function freeId(prefix: string, steps: readonly EditorStep[]): string {
  const used = new Set(steps.map((s) => s.id));
  if (CODE.test(prefix) && !used.has(prefix)) return prefix;
  for (let n = 2; n < 1000; n += 1) {
    const id = `${prefix}_${n}`;
    if (!used.has(id)) return id;
  }
  return `${prefix}_${Date.now()}`;
}

export type NewStepKind = 'wait' | 'action' | 'business_hours' | 'contact_tag';

/** A step with the safest defaults: nothing is set that the person has not chosen. */
export function newStep(kind: NewStepKind, steps: readonly EditorStep[], firstAction: string): EditorStep {
  switch (kind) {
    case 'wait':
      return { id: freeId('wait', steps), type: 'wait_anchor', anchor: ANCHOR, offsetMs: -DAY_MS };
    case 'action':
      return { id: freeId('step', steps), type: 'action', action: firstAction, guards: [], params: {} };
    case 'business_hours':
      return { id: freeId('open_hours', steps), type: 'condition', kind: 'business_hours', when: 'open' };
    case 'contact_tag':
      return { id: freeId('has_tag', steps), type: 'condition', kind: 'contact_tag', tag: '', has: true };
  }
}

/** The list with one step moved by `delta` (-1 up, +1 down). Out of range: the same list, unchanged. */
export function moveStep(steps: readonly EditorStep[], index: number, delta: number): EditorStep[] {
  const to = index + delta;
  if (index < 0 || index >= steps.length || to < 0 || to >= steps.length) return [...steps];
  const out = [...steps];
  const [moved] = out.splice(index, 1);
  if (!moved) return [...steps];
  out.splice(to, 0, moved);
  return out;
}

export const removeStep = (steps: readonly EditorStep[], index: number): EditorStep[] =>
  steps.filter((_, i) => i !== index);

export const replaceStep = (steps: readonly EditorStep[], index: number, step: EditorStep): EditorStep[] =>
  steps.map((s, i) => (i === index ? step : s));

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

/** The wait, said as a clinic would say it: "2 hours before the booking starts". */
export function waitWords(step: WaitStep): string {
  const booking = bookingWord();
  if (step.offsetMs === 0) return t('automations.wait.atStart', 'When the {booking} starts', { booking });
  return step.offsetMs < 0
    ? t('automations.wait.before', 'Wait until {time} before the {booking} starts', {
        time: durationWords(step.offsetMs),
        booking,
      })
    : t('automations.wait.after', 'Wait until {time} after the {booking} starts', {
        time: durationWords(step.offsetMs),
        booking,
      });
}

/** The guards the engine and the modules register, said as the check they make. Each starts like a sentence. */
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

export const categoryWords = (code: string): string => CATEGORY_WORDS[code]?.() ?? code;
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
        'One step cannot be used with what starts this automation: it only works on another kind of record.',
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
        'Confirm buttons can only be put on a message about a {booking}, never on a marketing message.',
        { booking: bookingWord() },
      ),
    'steps.params:field_not_approved': () =>
      t(
        'automations.invalid.fieldNotApproved',
        'A message can only be filled from the few fields the platform approves.',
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
        'A value in a condition looks like an e-mail address or a phone number. Personal details cannot be saved here.',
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

/* ---- "what will happen and when" ---- */

/** The names the summary needs from elsewhere: a tag's label, a role's name. Missing: said as "one that is gone". */
export interface SummaryNames {
  tagLabel: (id: string) => string | undefined;
  roleName: (id: string) => string | undefined;
}

/** One step as a sentence. Codes become words; nothing here can show a name of a person or any message text. */
export function stepSummary(step: EditorStep, names: SummaryNames): string {
  if (step.type === 'raw') return rawName(step);
  if (step.type === 'wait_anchor') return waitWords(step);
  if (step.type === 'condition') {
    if (step.kind === 'business_hours') {
      return step.when === 'open'
        ? t('automations.summary.hoursOpen', 'Carry on only while the Location is open')
        : t('automations.summary.hoursClosed', 'Carry on only while the Location is closed');
    }
    if (step.kind === 'contact_tag') {
      const label = names.tagLabel(step.tag) ?? t('automations.summary.tagGone', 'a tag that is gone');
      return step.has
        ? t('automations.summary.hasTag', 'Carry on only if the person has the tag "{tag}"', { tag: label })
        : t('automations.summary.hasNotTag', 'Carry on only if the person does not have the tag "{tag}"', {
            tag: label,
          });
    }
    return t(
      'automations.summary.fieldCondition',
      'Carry on only while a field of the record passes a check',
    );
  }
  return actionSummary(step, names);
}

/** What a kept step is, by its name: "Set a field", "A condition", "A step of the kind branch". Never a value. */
function rawName(step: RawStep): string {
  const action = actionKindOf(step);
  if (action !== undefined) return actionWord(action);
  const type = str(step.raw.type);
  if (type === 'condition') {
    return t('automations.summary.rawCondition', 'A condition this screen cannot show');
  }
  if (type === 'wait_event') {
    return t('automations.summary.rawWaitEvent', 'Wait for something to happen');
  }
  if (type === 'wait_anchor' || type === 'wait') return t('automations.summary.rawWait', 'A wait');
  return type !== undefined
    ? t('automations.summary.rawKind', 'A step of the kind "{kind}"', { kind: codeLabel(type) })
    : t('automations.summary.raw', 'A step this screen cannot show yet');
}

function actionSummary(step: ActionStep, names: SummaryNames): string {
  const p = step.params;
  switch (step.action) {
    case 'send_message': {
      const who = recipientWords(p.recipients ?? 'active');
      const kind = categoryWords(p.category ?? 'transactional');
      const base = t('automations.summary.sendMessage', 'Send the "{template}" message ({kind}) to {who}', {
        template: p.template ?? '',
        kind,
        who,
      });
      return p.reply_buttons === 'yes'
        ? t('automations.summary.sendMessageReply', '{base}, with buttons to confirm or ask to change', {
            base,
          })
        : base;
    }
    case 'create_task': {
      const task = lower(entityLabel('task', 'one'));
      const base = p.type_code
        ? t('automations.summary.createTask', 'Open a "{type}" {task}', {
            type: taskTypeWords(p.type_code),
            task,
          })
        : t('automations.summary.createTaskNoType', 'Open a staff {task}', { task });
      const due =
        p.due_in_hours !== undefined
          ? Number.isFinite(Number(p.due_in_hours))
            ? t(
                'automations.summary.dueHours',
                '{base}, due in {count, plural, one {# hour} other {# hours}}',
                { base, count: Number(p.due_in_hours) },
              )
            : t('automations.summary.dueHoursRaw', '{base}, due in {count} hours', {
                base,
                count: p.due_in_hours,
              })
          : p.due_in_working_days !== undefined
            ? Number.isFinite(Number(p.due_in_working_days))
              ? t(
                  'automations.summary.dueDays',
                  '{base}, due in {count, plural, one {# working day} other {# working days}}',
                  { base, count: Number(p.due_in_working_days) },
                )
              : t('automations.summary.dueDaysRaw', '{base}, due in {count} working days', {
                  base,
                  count: p.due_in_working_days,
                })
            : base;
      // nothing was picked: say so instead of describing a kind nobody chose
      return p.type_code
        ? due
        : t('automations.summary.typeNotChosen', '{base} (kind not chosen yet)', { base: due });
    }
    case 'notify_staff':
      return p.notice
        ? t('automations.summary.notifyStaff', 'Tell the staff: "{notice}"', {
            notice: noticeWords(p.notice),
          })
        : t('automations.summary.notifyStaffNone', 'Tell the staff (notice not chosen yet)');
    case 'assign': {
      const role =
        names.roleName(p.role_id ?? '') ?? t('automations.summary.roleGone', 'a role that is gone');
      return t('automations.summary.assign', 'Give the record to someone with the role "{role}"', { role });
    }
    case 'tag_or_list': {
      const label = names.tagLabel(p.tag_id ?? '') ?? t('automations.summary.tagGone', 'a tag that is gone');
      return p.op === 'remove'
        ? t('automations.summary.tagRemove', 'Take the tag "{tag}" off the person', { tag: label })
        : t('automations.summary.tagAdd', 'Put the tag "{tag}" on the person', { tag: label });
    }
    case 'exit':
      return t('automations.summary.exit', 'Stop here and do nothing more');
    default:
      return step.action.replace(/_/g, ' ');
  }
}

/** The whole step in one line: what it does, then the checks before it and when it gives up, each its own sentence. */
export function stepLine(step: EditorStep, names: SummaryNames): string {
  const base = stepSummary(step, names);
  if (step.type !== 'action') return base;
  const parts: string[] = step.guards.map(guardWords);
  if (step.dropAfterMs !== undefined) {
    parts.push(
      t('automations.summary.dropAfter', 'Gives up if it is more than {time} late', {
        time: durationWords(step.dropAfterMs),
      }),
    );
  }
  return parts.length === 0
    ? base
    : t('automations.summary.withChecks', '{base}. {parts}.', { base, parts: parts.join('. ') });
}
