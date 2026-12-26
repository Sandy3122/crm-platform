// The model of the automation builder (M16-08d, part B2; plan 5.1 to 5.6): a stored definition read into the state the
// builder holds, written back without losing anything, and every rule about it that needs no screen: ids, limits, adding,
// copying, moving, removing, what a record type allows, what a refusal points at, and the warnings that never stop a save.
// Pure functions, no React, no network, no i18n (the words are in words.ts, the path text in paths.ts).
//
// Rules the builder rests on:
//   * Nothing is lost. Every key this file does not know is kept, on the automation, on a Setup and on a step. A step or a
//     condition it cannot show (a kind, a value or a key it does not know) is kept as it came (`raw`), can be moved or
//     removed, and is written back unchanged. A newer automation is never emptied by an older screen.
//   * Two forms are stored: the old `{ steps }` and the new `{ setups }`, never both. An automation is written in the old
//     form while it is one Setup with the id `setup_1`, no title, no conditions and mode `none`; as soon as one of those
//     changes it is written as `setups`, and the first Setup keeps `setup_1` (src/platform/automation/setups.ts).
//   * An id is never used twice in one definition (the server keeps one namespace for Setups, conditions and steps) and never
//     used again after its Setup or step was removed: the state remembers every id it has seen.
//   * The server is the authority. The checks here (limits, what is missing, what a record type allows) only help the
//     person early; a refusal of the server is located at its Setup and row (`locateRefusal`), never swallowed.
//   * A title, a typed value or a path is the business's own text. Nothing in this file writes one anywhere.
//
// It does not import the types of the generated API client: the contract it reads is written below (`CatalogueIn`,
// `ConditionFieldIn`, `RefusalIn`), so it can be built against the contract and tested on its own.
import { storedPath } from './paths';

/* ---- the contract it reads ---- */

export type SetupMode = 'all' | 'any' | 'none';
const MODES: readonly string[] = ['all', 'any', 'none'];

/** The id the one Setup of an old-form definition is read with (src/platform/automation/setups.ts). */
export const OLD_FORM_SETUP_ID = 'setup_1';
/** The id pattern the server holds every Setup, condition and step id to. */
export const ID_PATTERN = /^[a-z][a-z0-9_.]{0,63}$/;

/** The limits of the new form: `setup_limits` of `GET /v1/workflow-choices` and `caps.max_steps` of the catalogue (`limitsFrom`). */
export interface Limits {
  setups: number;
  stepsPerSetup: number;
  stepsInAll: number;
  conditionsPerSetup: number;
  titleChars: number;
  /** the old form's own limit (`caps.max_steps`) */
  oldFormSteps: number;
}

export const DEFAULT_LIMITS: Limits = {
  setups: 10,
  stepsPerSetup: 20,
  stepsInAll: 50,
  conditionsPerSetup: 20,
  titleChars: 80,
  oldFormSteps: 20,
};

/** `setup_limits` of `GET /v1/workflow-choices`. */
export interface SetupLimitsIn {
  setups: number;
  steps_per_setup: number;
  steps_in_all: number;
  conditions_per_setup: number;
  title_chars: number;
}

const positive = (n: unknown, fallback: number): number =>
  typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : fallback;

/**
 * The limits from what the API says. Either part may be missing (the choices are still being read): a missing number keeps the
 * value of today's server, so the screen never has no limit at all.
 */
export function limitsFrom(
  setupLimits: Partial<SetupLimitsIn> | null | undefined,
  maxSteps?: number | null,
): Limits {
  return {
    setups: positive(setupLimits?.setups, DEFAULT_LIMITS.setups),
    stepsPerSetup: positive(setupLimits?.steps_per_setup, DEFAULT_LIMITS.stepsPerSetup),
    stepsInAll: positive(setupLimits?.steps_in_all, DEFAULT_LIMITS.stepsInAll),
    conditionsPerSetup: positive(setupLimits?.conditions_per_setup, DEFAULT_LIMITS.conditionsPerSetup),
    titleChars: positive(setupLimits?.title_chars, DEFAULT_LIMITS.titleChars),
    oldFormSteps: positive(maxSteps, DEFAULT_LIMITS.oldFormSteps),
  };
}

/** What the builder takes from GET /v1/workflow-catalogue. */
export interface CatalogueIn {
  triggers: readonly { event_type: string; entity_type: string }[];
  actions: readonly { kind: string; entity_types: readonly string[] }[];
}

/** One entry of GET /v1/workflow-condition-fields. */
export interface ConditionFieldIn {
  id: string;
  entity_type: string;
  type: string;
  label: string;
  operators: readonly string[];
  options_from: string | null;
}

/** One error or warning of the server, with where it is (B1 adds `setup_id` and `row_id`; 08c names a row `step_id`). */
export interface RefusalIn {
  field: string;
  code: string;
  setup_id?: string | null;
  row_id?: string | null;
  step_id?: string | null;
}

/* ---- the state ---- */

type Extra = Record<string, unknown>;
const isRecord = (x: unknown): x is Extra => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown): x is string => typeof x === 'string';
const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

interface Base {
  id: string;
  /** the keys this screen does not know, written back as they were */
  extra: Extra;
}
export interface WaitAnchorStep extends Base {
  type: 'wait_anchor';
  anchor: string;
  offsetMs: number;
}
export interface WaitStep extends Base {
  type: 'wait';
  durationMs: number;
}
export interface WaitEventStep extends Base {
  type: 'wait_event';
  event: string;
  timeoutMs: number;
  onTimeout: 'continue' | 'exit';
}
export interface ActionStep extends Base {
  type: 'action';
  action: string;
  guards: string[];
  params: Record<string, string>;
  dropAfterMs?: number;
}
export type ConditionKind = 'field' | 'fact' | 'business_hours' | 'contact_tag' | 'visit';
export interface FieldCondition extends Base {
  type: 'condition';
  /** `field` for a custom field (`<entity>.cf_<32 hex>`), `fact` for what a module declares (`inquiry.stage`) */
  kind: 'field' | 'fact';
  target: string;
  op: string;
  value?: string | number | boolean;
  values?: string[];
}
export interface HoursCondition extends Base {
  type: 'condition';
  kind: 'business_hours';
  when: 'open' | 'closed';
}
export interface TagCondition extends Base {
  type: 'condition';
  kind: 'contact_tag';
  tag: string;
  has: boolean;
}
export type VisitCondition = Base & { type: 'condition'; kind: 'visit' } & (
    | { test: 'upcoming_booking'; is: 'present' | 'absent' }
    | { test: 'days_since_attended'; op: 'gte' | 'lt'; days: number }
  );
export type ConditionRow = FieldCondition | HoursCondition | TagCondition | VisitCondition;
/** A step this screen cannot show: kept exactly as it came ("Advanced step, kept as it is"). */
export interface RawStep {
  id: string;
  type: 'raw';
  raw: unknown;
}
export type EditorStep = WaitAnchorStep | WaitStep | WaitEventStep | ActionStep | ConditionRow | RawStep;

export interface EditorSetup {
  id: string;
  title: string;
  mode: SetupMode;
  conditions: EditorStep[];
  steps: EditorStep[];
  extra: Extra;
}

export interface EditorDoc {
  /** the form it was read in; a new automation starts in the old form (it is stored like every automation before the builder) */
  origin: 'old' | 'setups';
  /** the keys of the definition that are not `steps` or `setups` (`triggerFilter`, `syncGraceMs`, `emits`, ...) */
  top: Extra;
  setups: EditorSetup[];
  /** every id this automation has had, in this session or earlier: removed ones stay here so none is used twice */
  usedIds: string[];
}

export type ReadResult = { ok: true; doc: EditorDoc } | { ok: false; reason: 'unreadable' | 'both_forms' };

/* ---- reading ---- */

const STEP_KEYS = {
  wait_anchor: ['id', 'type', 'anchor', 'offsetMs'],
  wait: ['id', 'type', 'durationMs'],
  wait_event: ['id', 'type', 'event', 'timeoutMs', 'onTimeout'],
  action: ['id', 'type', 'action', 'guards', 'params', 'dropAfterMs'],
} as const;
const CONDITION_KEYS = {
  field: ['id', 'type', 'kind', 'field', 'op', 'value', 'values'],
  fact: ['id', 'type', 'kind', 'fact', 'op', 'value', 'values'],
  business_hours: ['id', 'type', 'kind', 'when'],
  contact_tag: ['id', 'type', 'kind', 'tag', 'has'],
  upcoming_booking: ['id', 'type', 'kind', 'test', 'is'],
  days_since_attended: ['id', 'type', 'kind', 'test', 'op', 'days'],
} as const;

const restOf = (raw: Extra, known: readonly string[]): Extra =>
  Object.fromEntries(Object.entries(raw).filter(([k]) => !known.includes(k)));
const onlyKnownKeys = (raw: Extra, known: readonly string[]): boolean =>
  Object.keys(raw).every((k) => known.includes(k));
const stringList = (x: unknown): x is string[] => Array.isArray(x) && x.every(str);

const rawStep = (raw: unknown, index: number): RawStep => ({
  id: isRecord(raw) && str(raw.id) ? raw.id : `step_${index + 1}`,
  type: 'raw',
  raw,
});

/** One stored step or condition as the builder holds it. Anything it does not fully understand becomes `raw`. */
export function readRow(raw: unknown, index: number): EditorStep {
  if (!isRecord(raw) || !str(raw.id)) return rawStep(raw, index);
  const id = raw.id;
  switch (raw.type) {
    case 'wait_anchor':
      return str(raw.anchor) && num(raw.offsetMs)
        ? {
            id,
            type: 'wait_anchor',
            anchor: raw.anchor,
            offsetMs: raw.offsetMs,
            extra: restOf(raw, STEP_KEYS.wait_anchor),
          }
        : rawStep(raw, index);
    case 'wait':
      return num(raw.durationMs)
        ? { id, type: 'wait', durationMs: raw.durationMs, extra: restOf(raw, STEP_KEYS.wait) }
        : rawStep(raw, index);
    case 'wait_event':
      return str(raw.event) &&
        num(raw.timeoutMs) &&
        (raw.onTimeout === 'continue' || raw.onTimeout === 'exit')
        ? {
            id,
            type: 'wait_event',
            event: raw.event,
            timeoutMs: raw.timeoutMs,
            onTimeout: raw.onTimeout,
            extra: restOf(raw, STEP_KEYS.wait_event),
          }
        : rawStep(raw, index);
    case 'action': {
      const params = raw.params;
      const paramsOk = params === undefined || (isRecord(params) && Object.values(params).every(str));
      if (
        !str(raw.action) ||
        !paramsOk ||
        !(raw.guards === undefined || stringList(raw.guards)) ||
        !(raw.dropAfterMs === undefined || num(raw.dropAfterMs))
      )
        return rawStep(raw, index);
      return {
        id,
        type: 'action',
        action: raw.action,
        guards: raw.guards === undefined ? [] : [...raw.guards],
        params: isRecord(params) ? ({ ...params } as Record<string, string>) : {},
        ...(raw.dropAfterMs === undefined ? {} : { dropAfterMs: raw.dropAfterMs }),
        extra: restOf(raw, STEP_KEYS.action),
      };
    }
    case 'condition':
      return readCondition(raw, id, index);
    default:
      return rawStep(raw, index);
  }
}

/**
 * A condition with a key, a kind or a value this screen does not know is kept whole (`raw`): reading it into the fields below
 * and writing it back could drop the part that decides who a message goes to.
 */
function readCondition(raw: Extra, id: string, index: number): EditorStep {
  const valueOk = raw.value === undefined || ['string', 'number', 'boolean'].includes(typeof raw.value);
  const valuesOk = raw.values === undefined || stringList(raw.values);
  if (raw.kind === 'field' || raw.kind === 'fact') {
    const known = CONDITION_KEYS[raw.kind];
    const target = raw.kind === 'field' ? raw.field : raw.fact;
    if (!str(target) || !str(raw.op) || !valueOk || !valuesOk || !onlyKnownKeys(raw, known))
      return rawStep(raw, index);
    return {
      id,
      type: 'condition',
      kind: raw.kind,
      target,
      op: raw.op,
      ...(raw.value === undefined ? {} : { value: raw.value as string | number | boolean }),
      ...(raw.values === undefined ? {} : { values: [...(raw.values as string[])] }),
      extra: {},
    };
  }
  if (raw.kind === 'business_hours' && (raw.when === 'open' || raw.when === 'closed')) {
    return onlyKnownKeys(raw, CONDITION_KEYS.business_hours)
      ? { id, type: 'condition', kind: 'business_hours', when: raw.when, extra: {} }
      : rawStep(raw, index);
  }
  if (raw.kind === 'contact_tag' && str(raw.tag) && typeof raw.has === 'boolean') {
    return onlyKnownKeys(raw, CONDITION_KEYS.contact_tag)
      ? { id, type: 'condition', kind: 'contact_tag', tag: raw.tag, has: raw.has, extra: {} }
      : rawStep(raw, index);
  }
  if (raw.kind === 'visit') {
    if (raw.test === 'upcoming_booking' && (raw.is === 'present' || raw.is === 'absent')) {
      return onlyKnownKeys(raw, CONDITION_KEYS.upcoming_booking)
        ? { id, type: 'condition', kind: 'visit', test: 'upcoming_booking', is: raw.is, extra: {} }
        : rawStep(raw, index);
    }
    if (raw.test === 'days_since_attended' && (raw.op === 'gte' || raw.op === 'lt') && num(raw.days)) {
      return onlyKnownKeys(raw, CONDITION_KEYS.days_since_attended)
        ? {
            id,
            type: 'condition',
            kind: 'visit',
            test: 'days_since_attended',
            op: raw.op,
            days: raw.days,
            extra: {},
          }
        : rawStep(raw, index);
    }
  }
  return rawStep(raw, index);
}

const readRows = (list: unknown[]): EditorStep[] => list.map((raw, i) => readRow(raw, i));

function idsOfSetups(setups: readonly EditorSetup[]): string[] {
  const out: string[] = [];
  for (const s of setups) {
    out.push(s.id);
    for (const r of [...s.conditions, ...s.steps]) if (r.id !== '') out.push(r.id);
  }
  return out;
}

/** Every Setup, condition and step id of a stored definition: what an editor must never use again (also an older version's). */
export function idsOfDefinition(definition: unknown): string[] {
  const read = readDefinition(definition);
  return read.ok ? idsOfSetups(read.doc.setups) : [];
}

/** A new automation: the old form with one empty Setup, so it publishes like every automation before the builder. */
export function newDocument(): EditorDoc {
  return {
    origin: 'old',
    top: {},
    setups: [{ id: OLD_FORM_SETUP_ID, title: '', mode: 'none', conditions: [], steps: [], extra: {} }],
    usedIds: [OLD_FORM_SETUP_ID],
  };
}

/**
 * A stored definition (the draft, or the live one) as the builder holds it. `earlierIds` are the ids of other versions of the
 * same automation (`idsOfDefinition`), so an id a published version had is not used again. A definition that cannot be read
 * answers `ok: false`: the screen shows it read-only and never saves over it.
 */
export function readDefinition(
  definition: unknown,
  opts: { earlierIds?: Iterable<string> } = {},
): ReadResult {
  if (definition === null || definition === undefined) return { ok: true, doc: newDocument() };
  if (!isRecord(definition)) return { ok: false, reason: 'unreadable' };
  const { steps, setups } = definition;
  if (steps !== undefined && setups !== undefined) return { ok: false, reason: 'both_forms' };
  const top = restOf(definition, ['steps', 'setups']);
  let doc: EditorDoc;
  if (steps !== undefined) {
    if (!Array.isArray(steps)) return { ok: false, reason: 'unreadable' };
    doc = {
      origin: 'old',
      top,
      setups: [
        { id: OLD_FORM_SETUP_ID, title: '', mode: 'none', conditions: [], steps: readRows(steps), extra: {} },
      ],
      usedIds: [],
    };
  } else {
    if (!Array.isArray(setups)) return { ok: false, reason: 'unreadable' };
    const read: EditorSetup[] = [];
    for (const s of setups) {
      if (
        !isRecord(s) ||
        !str(s.id) ||
        !str(s.title) ||
        !str(s.mode) ||
        !MODES.includes(s.mode) ||
        !Array.isArray(s.conditions) ||
        !Array.isArray(s.steps)
      )
        return { ok: false, reason: 'unreadable' };
      read.push({
        id: s.id,
        title: s.title,
        mode: s.mode as SetupMode,
        conditions: readRows(s.conditions),
        steps: readRows(s.steps),
        extra: restOf(s, ['id', 'title', 'mode', 'conditions', 'steps']),
      });
    }
    doc = { origin: 'setups', top, setups: read, usedIds: [] };
  }
  const used = new Set<string>([OLD_FORM_SETUP_ID, ...idsOfSetups(doc.setups), ...(opts.earlierIds ?? [])]);
  return { ok: true, doc: { ...doc, usedIds: [...used] } };
}

/* ---- writing ---- */

/** The row as the API stores it. A `raw` row goes back as it came; nothing is added to any row. */
export function writeRow(row: EditorStep): unknown {
  switch (row.type) {
    case 'raw':
      return row.raw;
    case 'wait_anchor':
      return { ...row.extra, id: row.id, type: 'wait_anchor', anchor: row.anchor, offsetMs: row.offsetMs };
    case 'wait':
      return { ...row.extra, id: row.id, type: 'wait', durationMs: row.durationMs };
    case 'wait_event':
      return {
        ...row.extra,
        id: row.id,
        type: 'wait_event',
        event: row.event,
        timeoutMs: row.timeoutMs,
        onTimeout: row.onTimeout,
      };
    case 'action':
      return {
        ...row.extra,
        id: row.id,
        type: 'action',
        action: row.action,
        ...(row.guards.length > 0 ? { guards: row.guards } : {}),
        ...(Object.keys(row.params).length > 0 ? { params: row.params } : {}),
        ...(row.dropAfterMs === undefined ? {} : { dropAfterMs: row.dropAfterMs }),
      };
    case 'condition':
      return writeCondition(row);
  }
}

function writeCondition(c: ConditionRow): Extra {
  const head = { ...c.extra, id: c.id, type: 'condition', kind: c.kind };
  switch (c.kind) {
    case 'business_hours':
      return { ...head, when: c.when };
    case 'contact_tag':
      return { ...head, tag: c.tag, has: c.has };
    case 'visit':
      return c.test === 'upcoming_booking'
        ? { ...head, test: c.test, is: c.is }
        : { ...head, test: c.test, op: c.op, days: c.days };
    default:
      return {
        ...head,
        [c.kind]: c.target,
        op: c.op,
        ...(c.value === undefined ? {} : { value: c.value }),
        ...(c.values === undefined ? {} : { values: c.values }),
      };
  }
}

/**
 * True while the document may still be stored in the old form: it was read in that form (or is new) and it is still one Setup
 * with the id `setup_1`, no title, no conditions, mode `none` and no key of its own. Once any of these changes it is `setups`.
 */
export function fitsOldForm(doc: EditorDoc): boolean {
  const only = doc.setups[0];
  return (
    doc.origin === 'old' &&
    doc.setups.length === 1 &&
    only !== undefined &&
    only.id === OLD_FORM_SETUP_ID &&
    only.title === '' &&
    only.mode === 'none' &&
    only.conditions.length === 0 &&
    Object.keys(only.extra).length === 0
  );
}

/** The definition to send: the old form while it fits, else `setups`. Every key it did not know is written back. */
export function writeDefinition(doc: EditorDoc): Record<string, unknown> {
  if (fitsOldForm(doc)) {
    return { ...doc.top, steps: (doc.setups[0]?.steps ?? []).map(writeRow) };
  }
  return {
    ...doc.top,
    setups: doc.setups.map((s) => ({
      ...s.extra,
      id: s.id,
      title: s.title,
      mode: s.mode,
      conditions: s.conditions.map(writeRow),
      steps: s.steps.map(writeRow),
    })),
  };
}

/* ---- ids ---- */

/** Random characters for an id; replaceable in a test. */
export type RandomSource = (length: number) => string;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const randomChars: RandomSource = (length) => {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => ALPHABET.charAt(b % ALPHABET.length)).join('');
};

/** What the operations need besides the document: the limits and, in a test, the source of the random ids. */
export interface Env {
  limits: Limits;
  random?: RandomSource;
}

/** An id with a prefix and 12 random characters, not in `used`. A Setup is `setup_...` (plan 5.5). */
function freshId(used: ReadonlySet<string>, prefix: string, random: RandomSource): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = `${prefix}_${random(12)}`;
    if (!used.has(id) && ID_PATTERN.test(id)) return id;
  }
  throw new Error('no free id');
}

export type RowKind = 'setup' | 'condition' | 'wait' | 'wait_anchor' | 'wait_event' | 'send' | 'step';
const PREFIX: Record<RowKind, string> = {
  setup: 'setup',
  condition: 'cond',
  wait: 'wait',
  wait_anchor: 'wait',
  wait_event: 'wait',
  send: 'send',
  step: 'step',
};

/** A new id for a row of a kind; the document remembers it once the row is added (`addRow`). */
export function newRowId(doc: EditorDoc, kind: RowKind, env: Pick<Env, 'random'> = {}): string {
  return freshId(new Set(doc.usedIds), PREFIX[kind], env.random ?? randomChars);
}

const remember = (doc: EditorDoc, ids: readonly string[]): string[] => [...new Set([...doc.usedIds, ...ids])];

/* ---- limits ---- */

export type LimitReason = 'setups' | 'steps_per_setup' | 'steps_in_all' | 'conditions_per_setup';

const stepsInAll = (doc: EditorDoc): number => doc.setups.reduce((n, s) => n + s.steps.length, 0);

/** The most steps one Setup holds: the old form has its own limit while the document fits it. */
const stepCap = (doc: EditorDoc, limits: Limits): number =>
  fitsOldForm(doc) ? Math.min(limits.oldFormSteps, limits.stepsPerSetup) : limits.stepsPerSetup;

export type AddWhat =
  | { add: 'setup' }
  | { add: 'copy'; setupId: string }
  | { add: 'step'; setupId: string }
  | { add: 'condition'; setupId: string };

/** Why this cannot be added (the add button stays focusable and says it), or null when it can. */
export function limitReason(doc: EditorDoc, limits: Limits, what: AddWhat): LimitReason | null {
  if (what.add === 'setup') return doc.setups.length >= limits.setups ? 'setups' : null;
  const setup = doc.setups.find((s) => s.id === what.setupId);
  if (!setup) return null;
  if (what.add === 'copy') {
    if (doc.setups.length >= limits.setups) return 'setups';
    return stepsInAll(doc) + setup.steps.length > limits.stepsInAll ? 'steps_in_all' : null;
  }
  if (what.add === 'condition')
    return setup.conditions.length >= limits.conditionsPerSetup ? 'conditions_per_setup' : null;
  if (setup.steps.length >= stepCap(doc, limits)) return 'steps_per_setup';
  return stepsInAll(doc) >= limits.stepsInAll ? 'steps_in_all' : null;
}

/* ---- Setups: add, copy, rename, move, remove ---- */

/** The document with one Setup changed. The same document when the Setup is not there or the change changed nothing. */
const mapSetup = (doc: EditorDoc, setupId: string, fn: (s: EditorSetup) => EditorSetup): EditorDoc => {
  const at = doc.setups.findIndex((s) => s.id === setupId);
  const before = doc.setups[at];
  if (!before) return doc;
  const after = fn(before);
  if (after === before) return doc;
  const setups = [...doc.setups];
  setups[at] = after;
  return { ...doc, setups };
};

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** A title as the server takes it: no control character, at most `titleChars` characters (not code units). */
export function cleanTitle(title: string, limits: Pick<Limits, 'titleChars'>): string {
  const noControl = title.replace(/\p{Cc}/gu, ' ');
  return Array.from(noControl).slice(0, limits.titleChars).join('');
}

/** A new empty Setup at the end, with an id never used before in this automation. Refused at the limit (the same document). */
export function addSetup(doc: EditorDoc, env: Env, title = ''): EditorDoc {
  if (limitReason(doc, env.limits, { add: 'setup' })) return doc;
  const id = newRowId(doc, 'setup', env);
  const setup: EditorSetup = {
    id,
    title: cleanTitle(title, env.limits),
    mode: 'none',
    conditions: [],
    steps: [],
    extra: {},
  };
  return { ...doc, setups: [...doc.setups, setup], usedIds: remember(doc, [id]) };
}

/**
 * A copy of a Setup right after the original. The copy gets a new id for itself and for every condition and step, so the
 * two never share an id and changing one leaves the other alone. `title` is given by the screen ("... (copy)").
 */
export function copySetup(doc: EditorDoc, setupId: string, env: Env, title?: string): EditorDoc {
  const at = doc.setups.findIndex((s) => s.id === setupId);
  const source = doc.setups[at];
  if (!source || limitReason(doc, env.limits, { add: 'copy', setupId })) return doc;
  const used = new Set(doc.usedIds);
  const take = (kind: RowKind): string => {
    const id = freshId(used, PREFIX[kind], env.random ?? randomChars);
    used.add(id);
    return id;
  };
  const copyRow = (row: EditorStep): EditorStep => {
    const next = clone(row);
    // a raw row is kept as it came, its id with it (the server refuses a duplicate and the person is told which)
    if (next.type === 'raw') return reidRaw(next, take);
    return { ...next, id: take(rowKindOf(next)) };
  };
  const id = take('setup');
  const copy: EditorSetup = {
    ...clone(source),
    id,
    title: cleanTitle(title ?? source.title, env.limits),
    conditions: source.conditions.map(copyRow),
    steps: source.steps.map(copyRow),
  };
  const setups = [...doc.setups];
  setups.splice(at + 1, 0, copy);
  return { ...doc, setups, usedIds: [...used] };
}

/** A raw row keeps its content; only its own `id` key (when it has a string one) is replaced, so the copy cannot clash. */
function reidRaw(row: RawStep, take: (kind: RowKind) => string): RawStep {
  if (!isRecord(row.raw) || !str(row.raw.id)) return row;
  const id = take('step');
  return { ...row, id, raw: { ...row.raw, id } };
}

function rowKindOf(row: Exclude<EditorStep, RawStep>): RowKind {
  if (row.type === 'condition') return 'condition';
  if (row.type === 'action') return row.action === 'send_message' ? 'send' : 'step';
  return row.type;
}

export function renameSetup(
  doc: EditorDoc,
  setupId: string,
  title: string,
  env: Pick<Env, 'limits'>,
): EditorDoc {
  return mapSetup(doc, setupId, (s) => ({ ...s, title: cleanTitle(title, env.limits) }));
}

/** Moves a Setup by `delta` places (-1 earlier, +1 later). Its id stays. Out of range: the same document. */
export function moveSetup(doc: EditorDoc, setupId: string, delta: number): EditorDoc {
  const from = doc.setups.findIndex((s) => s.id === setupId);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= doc.setups.length || delta === 0) return doc;
  const setups = [...doc.setups];
  const [moved] = setups.splice(from, 1);
  if (!moved) return doc;
  setups.splice(to, 0, moved);
  return { ...doc, setups };
}

/** The last Setup cannot be removed: an automation needs one. */
export const canRemoveSetup = (doc: EditorDoc): boolean => doc.setups.length > 1;

/** Whether removing it should ask first: it has a title, conditions or steps. */
export const setupHasContent = (s: EditorSetup): boolean =>
  s.title !== '' || s.conditions.length > 0 || s.steps.length > 0;

/**
 * Whether a lone Setup may take `setup_1` again. The server refuses an id that a later published version dropped and that comes
 * back with other steps, so `setup_1` is free only when nothing was ever published (`version` 0) or the live version still has it.
 */
export const mayTakeFirstId = (version: number, liveIds: ReadonlySet<string>): boolean =>
  version === 0 || liveIds.has(OLD_FORM_SETUP_ID);

/**
 * Removes a Setup. Its ids stay remembered. The caller moves the focus to the neighbour (`neighbourOf`).
 *
 * When one Setup is left and its id was never published (`publishedIds` is every id a published version had; without it nothing is renamed), it takes `setup_1`
 * again (see `mayTakeFirstId`): that is the id of the one Setup of the old form, and the waiting runs of an automation hang on it (one per record and
 * Setup), so an automation that is back to one Setup must not carry a new name for it.
 */
export function removeSetup(doc: EditorDoc, setupId: string, publishedIds?: ReadonlySet<string>): EditorDoc {
  if (!canRemoveSetup(doc) || !doc.setups.some((s) => s.id === setupId)) return doc;
  const next = { ...doc, setups: doc.setups.filter((s) => s.id !== setupId) };
  const only = next.setups[0];
  if (!publishedIds || next.setups.length !== 1 || !only || only.id === OLD_FORM_SETUP_ID) return next;
  if (publishedIds.has(only.id)) return next;
  const rows = [...only.conditions, ...only.steps].map((r) => r.id);
  if (rows.includes(OLD_FORM_SETUP_ID)) return next;
  return { ...next, setups: [{ ...only, id: OLD_FORM_SETUP_ID }] };
}

/** Where the focus goes after a removal: the Setup that now stands at that place, else the one before, else null (the add button). */
export function neighbourOf(before: EditorDoc, after: EditorDoc, removedId: string): string | null {
  const at = before.setups.findIndex((s) => s.id === removedId);
  return after.setups[at]?.id ?? after.setups[at - 1]?.id ?? null;
}

/* ---- mode ---- */

/** `none` only without conditions; `all` and `any` only with at least one (the server refuses the others). */
export function canSetMode(setup: EditorSetup, mode: SetupMode): boolean {
  return mode === 'none' ? setup.conditions.length === 0 : setup.conditions.length > 0;
}

export function setMode(doc: EditorDoc, setupId: string, mode: SetupMode): EditorDoc {
  return mapSetup(doc, setupId, (s) => (canSetMode(s, mode) ? { ...s, mode } : s));
}

/* ---- rows: add, replace, move, remove ---- */

export type Section = 'conditions' | 'steps';

/** The first free place of a section, or the place asked for. A condition added to a Setup without any switches it to "all". */
export function addRow(
  doc: EditorDoc,
  setupId: string,
  section: Section,
  row: EditorStep,
  env: Env,
  at?: number,
): EditorDoc {
  const what =
    section === 'steps' ? ({ add: 'step', setupId } as const) : ({ add: 'condition', setupId } as const);
  if (limitReason(doc, env.limits, what)) return doc;
  if (doc.usedIds.includes(row.id)) return doc; // an id is never used twice, nor again after its row was removed
  const next = mapSetup(doc, setupId, (s) => {
    const list = [...s[section]];
    list.splice(at === undefined ? list.length : Math.max(0, Math.min(at, list.length)), 0, row);
    return {
      ...s,
      [section]: list,
      mode: section === 'conditions' && s.mode === 'none' ? 'all' : s.mode,
    };
  });
  return { ...next, usedIds: remember(next, [row.id]) };
}

/**
 * Puts a removed row back where it was ("Undo"). The row keeps its own id, which the automation remembers having used, so this is
 * the one way a remembered id comes back, and only for the row that had it. Refused at the limit or when the id is in use.
 */
export function restoreRow(
  doc: EditorDoc,
  setupId: string,
  section: Section,
  row: EditorStep,
  at: number,
  env: Pick<Env, 'limits'>,
): EditorDoc {
  const what =
    section === 'steps' ? ({ add: 'step', setupId } as const) : ({ add: 'condition', setupId } as const);
  if (limitReason(doc, env.limits, what)) return doc;
  if (idsOfSetups(doc.setups).includes(row.id)) return doc;
  return mapSetup(doc, setupId, (s) => {
    const list = [...s[section]];
    list.splice(Math.max(0, Math.min(at, list.length)), 0, row);
    return {
      ...s,
      [section]: list,
      mode: section === 'conditions' && s.mode === 'none' ? 'all' : s.mode,
    };
  });
}

export function replaceRow(doc: EditorDoc, setupId: string, section: Section, row: EditorStep): EditorDoc {
  return mapSetup(doc, setupId, (s) => ({
    ...s,
    [section]: s[section].map((r) => (r.id === row.id ? row : r)),
  }));
}

export function moveRow(
  doc: EditorDoc,
  setupId: string,
  section: Section,
  rowId: string,
  delta: number,
): EditorDoc {
  return mapSetup(doc, setupId, (s) => {
    const from = s[section].findIndex((r) => r.id === rowId);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= s[section].length || delta === 0) return s;
    const list = [...s[section]];
    const [moved] = list.splice(from, 1);
    if (!moved) return s;
    list.splice(to, 0, moved);
    return { ...s, [section]: list };
  });
}

/** Removes a row. The last condition of a Setup takes its mode back to `none`. */
export function removeRow(doc: EditorDoc, setupId: string, section: Section, rowId: string): EditorDoc {
  return mapSetup(doc, setupId, (s) => {
    const list = s[section].filter((r) => r.id !== rowId);
    if (list.length === s[section].length) return s;
    return {
      ...s,
      [section]: list,
      mode: section === 'conditions' && list.length === 0 ? 'none' : s.mode,
    };
  });
}

/* ---- new rows ---- */

/** A new action with nothing set that the person has not chosen. */
export function newAction(
  doc: EditorDoc,
  action: string,
  env: Pick<Env, 'random'> = {},
  start: MessageStart = {},
): ActionStep {
  return {
    id: newRowId(doc, action === 'send_message' ? 'send' : 'step', env),
    type: 'action',
    action,
    guards: [],
    params: { ...defaultParams(action, start) },
    extra: {},
  };
}

/** What starts the automation, as far as a message step needs to know: the record type and the event. */
export interface MessageStart {
  entity?: string | undefined;
  trigger?: string | undefined;
}

/** The answer to a new lead goes out as `transactional`; any other message about a lead or a customer is marketing. */
export const ANSWER_START = 'inquiry.created';

/** The kind a new message step starts with: an answer after "new lead", marketing for every other lead or customer start. */
export function defaultMessageKind(start: MessageStart): 'transactional' | 'marketing' {
  if (start.entity === 'contact') return 'marketing';
  if (start.entity === 'inquiry') return start.trigger === ANSWER_START ? 'transactional' : 'marketing';
  return 'transactional';
}

/** Settings of a message that only a message about a visit has (who it goes to, the buttons, the visit fields). */
export function visitOnlyValues(p: Readonly<Record<string, string>>): boolean {
  return (
    p.recipients !== undefined ||
    p.reply_buttons !== undefined ||
    Object.entries(p).some(([k, v]) => k.startsWith('var_') && v !== 'first_name' && v !== 'location_name')
  );
}

/** A message without the settings only a visit has: `recipients`, `reply_buttons` and the values filled from a visit. Nothing else goes. */
export function withoutVisitSettings(step: ActionStep): ActionStep {
  const params = Object.fromEntries(
    Object.entries(step.params).filter(
      ([k, v]) =>
        k !== 'recipients' &&
        k !== 'reply_buttons' &&
        !(k.startsWith('var_') && v !== 'first_name' && v !== 'location_name'),
    ),
  );
  return { ...step, params };
}

/** The name of a template value as typed: `{{ 1 }}`, `1` and ` 1 ` are the same name. */
export const cleanVariableName = (raw: string): string =>
  raw
    .trim()
    .replace(/^\{\{\s*|\s*\}\}$/g, '')
    .trim();

/** Why a typed template value name cannot be added yet; null when it can. `empty` is not a mistake, only nothing to add. */
export function variableNameProblem(raw: string, step: ActionStep): 'empty' | 'invalid' | 'taken' | null {
  const name = cleanVariableName(raw);
  if (name === '') return 'empty';
  if (!/^[A-Za-z0-9_]+$/.test(name)) return 'invalid';
  return `var_${name}` in step.params ? 'taken' : null;
}

/**
 * The settings an action must hold that the screen shows as already chosen: what is shown is what is stored, never a default the
 * server would not see. A message is about a booking (`transactional`) until marketing is chosen; a tag is put on until "take off".
 */
export function defaultParams(action: string, start: MessageStart = {}): Record<string, string> {
  if (action === 'send_message') return { category: defaultMessageKind(start) };
  if (action === 'tag_or_list') return { op: 'add' };
  return {};
}

const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

/** A wait for a time (default one day). */
export function newWait(doc: EditorDoc, env: Pick<Env, 'random'> = {}, durationMs = DAY_MS): WaitStep {
  return { id: newRowId(doc, 'wait', env), type: 'wait', durationMs, extra: {} };
}

/** A wait until a date of the record (default the start of the visit, one day before). */
export function newWaitUntil(
  doc: EditorDoc,
  anchor: string,
  env: Pick<Env, 'random'> = {},
  offsetMs = -DAY_MS,
): WaitAnchorStep {
  return { id: newRowId(doc, 'wait_anchor', env), type: 'wait_anchor', anchor, offsetMs, extra: {} };
}

/** A wait for something to happen to the same record (default: carry on after a day). */
export function newWaitForEvent(doc: EditorDoc, event: string, env: Pick<Env, 'random'> = {}): WaitEventStep {
  return {
    id: newRowId(doc, 'wait_event', env),
    type: 'wait_event',
    event,
    timeoutMs: DAY_MS,
    onTimeout: 'continue',
    extra: {},
  };
}

const FIELD_REF = /^[a-z][a-z0-9_]*\.cf_[0-9a-f]{32}$/;
/** `field` for a custom field, `fact` for what a module declares: told from the id, as the server does. */
export const kindOfTarget = (target: string): 'field' | 'fact' => (FIELD_REF.test(target) ? 'field' : 'fact');

/** The operator a new condition starts with: "is" when the field offers it, else its first. */
export const defaultOperator = (field: Pick<ConditionFieldIn, 'operators'>): string =>
  field.operators.includes('eq') ? 'eq' : (field.operators[0] ?? 'eq');

/** A new condition on a field or fact, with its first operator and no value. */
export function newFieldCondition(
  doc: EditorDoc,
  field: ConditionFieldIn,
  env: Pick<Env, 'random'> = {},
): FieldCondition {
  return {
    id: newRowId(doc, 'condition', env),
    type: 'condition',
    kind: kindOfTarget(field.id),
    target: field.id,
    op: defaultOperator(field),
    extra: {},
  };
}

export function newHoursCondition(doc: EditorDoc, env: Pick<Env, 'random'> = {}): HoursCondition {
  return {
    id: newRowId(doc, 'condition', env),
    type: 'condition',
    kind: 'business_hours',
    when: 'open',
    extra: {},
  };
}
export function newTagCondition(doc: EditorDoc, env: Pick<Env, 'random'> = {}): TagCondition {
  return {
    id: newRowId(doc, 'condition', env),
    type: 'condition',
    kind: 'contact_tag',
    tag: '',
    has: true,
    extra: {},
  };
}
export function newVisitCondition(doc: EditorDoc, env: Pick<Env, 'random'> = {}): VisitCondition {
  return {
    id: newRowId(doc, 'condition', env),
    type: 'condition',
    kind: 'visit',
    test: 'upcoming_booking',
    is: 'present',
    extra: {},
  };
}

/* ---- editing a condition ---- */

const LIST_OPERATORS: readonly string[] = ['in', 'not_in'];
const PRESENCE_OPERATORS: readonly string[] = ['is_set', 'is_empty'];
export const takesList = (op: string): boolean => LIST_OPERATORS.includes(op);
export const takesValue = (op: string): boolean => !PRESENCE_OPERATORS.includes(op);

/** Another field: the value belonged to the old one, so it goes; the operator stays when the new field offers it. */
export function setConditionTarget(c: FieldCondition, field: ConditionFieldIn): FieldCondition {
  const op = field.operators.includes(c.op) ? c.op : defaultOperator(field);
  return { id: c.id, type: 'condition', kind: kindOfTarget(field.id), target: field.id, op, extra: c.extra };
}

/** Another operator: a list becomes one value and back where it can, and "has a value" / "is empty" take no value. */
export function setConditionOperator(c: FieldCondition, op: string): FieldCondition {
  const { value, values, ...rest } = c;
  if (!takesValue(op)) return { ...rest, op };
  if (takesList(op)) {
    const list = values ?? (typeof value === 'string' && value !== '' ? [value] : []);
    return { ...rest, op, values: list };
  }
  const single = value ?? values?.[0];
  return { ...rest, op, ...(single === undefined ? {} : { value: single }) };
}

export function setConditionValue(
  c: FieldCondition,
  value: string | number | boolean | undefined,
): FieldCondition {
  const { value: _old, ...rest } = c;
  return value === undefined ? rest : { ...rest, value };
}

export function setConditionValues(c: FieldCondition, values: readonly string[]): FieldCondition {
  return { ...c, values: [...values] };
}

/** What was typed, as the field's type holds it: a number as a number, yes/no as a boolean, anything else as text. */
export function coerceValue(type: string, text: string): string | number | boolean | undefined {
  if (type === 'number') {
    const n = Number(text);
    return text.trim() !== '' && Number.isFinite(n) ? n : undefined;
  }
  if (type === 'boolean') return text === 'true' ? true : text === 'false' ? false : undefined;
  return text;
}

/** The settings that are a choice between two codes, with the one the engine takes when the setting is left out. */
export const PARAM_CHOICES = {
  /** change a field: if it already has a value */
  if_filled: { values: ['replace', 'keep'], default: 'replace' },
  /** change the stage: if the lead is closed */
  if_closed: { values: ['leave', 'move'], default: 'leave' },
  /** assign to a named person: if someone already has it */
  if_assigned: { values: ['keep', 'replace'], default: 'keep' },
} as const;

/* ---- editing an action ---- */

/** One setting of an action; `undefined` or an empty text takes it away. A setting is always text (the server holds codes and ids). */
export function setParam(step: ActionStep, key: string, value: string | undefined): ActionStep {
  const { [key]: _old, ...rest } = step.params;
  return { ...step, params: value === undefined || value === '' ? rest : { ...rest, [key]: value } };
}

/** Another action: the settings of one action do not belong to another (the server refuses them), so they start empty. */
export function setActionKind(step: ActionStep, action: string, start: MessageStart = {}): ActionStep {
  return { ...step, action, params: { ...defaultParams(action, start) }, guards: [] };
}

export type ValueMode = 'value' | 'path';
/** "Type a value" or "Use a value from the lead": `from` is `path` for the second, else a typed or chosen value. */
export const valueModeOf = (step: ActionStep): ValueMode => (step.params.from === 'path' ? 'path' : 'value');

/**
 * Another mode clears what the other held: a typed value is not a path and the other way round (the server refuses a step that
 * holds both). In path mode the step holds `from: 'path'` and the path with its braces in `path`; the other mode takes `from` away.
 */
export function setValueMode(step: ActionStep, mode: ValueMode): ActionStep {
  if (valueModeOf(step) === mode) return step;
  const cleared = setParam(setParam(step, 'value', undefined), 'path', undefined);
  return setParam(cleared, 'from', mode === 'path' ? 'path' : undefined);
}

/**
 * Puts what was typed or picked into a step in path mode. A whole path is held as the definition holds it (braces, lower
 * case). Anything else is kept as typed, so typing never loses work: the row then says what is wrong (`path_invalid`).
 */
export function setPathParam(step: ActionStep, text: string): ActionStep {
  const typed = text.trim();
  return setParam(
    setParam(step, 'from', 'path'),
    'path',
    typed === '' ? undefined : (storedPath(typed) ?? typed),
  );
}

/* ---- what a record type allows ---- */

/** The record type a trigger is about (`inquiry`, `booking`, `contact`, ...), or undefined for a trigger nobody knows. */
export const entityOfTrigger = (
  catalogue: Pick<CatalogueIn, 'triggers'>,
  eventType: string,
): string | undefined => catalogue.triggers.find((t) => t.event_type === eventType)?.entity_type;

/** An action with no list of record types fits every record (the catalogue sends an empty list for it). */
export const actionFits = (a: { entity_types: readonly string[] }, entity: string | undefined): boolean =>
  entity === undefined || a.entity_types.length === 0 || a.entity_types.includes(entity);

/** The actions the catalogue offers for this record type, so the list shows only what fits. */
export const actionsFor = <A extends { kind: string; entity_types: readonly string[] }>(
  actions: readonly A[],
  entity: string | undefined,
): A[] => actions.filter((a) => actionFits(a, entity));

/**
 * Which kinds of condition fit a record type. Mirrors the server's ports: office hours where the record has a Location (a booking
 * and a lead), the person's tags and visits where a person can be found (contact, lead, booking). A field or a fact is offered
 * for its own record type only (its `entity_type`). Unknown record type: fields and facts only.
 */
export function conditionKindsFor(entity: string | undefined): ConditionKind[] {
  const kinds: ConditionKind[] = ['field', 'fact'];
  if (entity === 'booking' || entity === 'inquiry') kinds.push('business_hours');
  if (entity === 'booking' || entity === 'inquiry' || entity === 'contact')
    kinds.push('contact_tag', 'visit');
  return kinds;
}

/** The fields and facts a condition of this record type may name. Without a record type, none: the record type comes first. */
export const conditionFieldsFor = <F extends { entity_type: string }>(
  fields: readonly F[],
  entity: string | undefined,
): F[] => (entity === undefined ? [] : fields.filter((f) => f.entity_type === entity));

/* ---- what is missing, what a record type refuses ---- */

/** Where a message belongs: a Setup, its conditions or its steps, and a row. `setupId` null: the automation as a whole. */
export interface RowRef {
  setupId: string | null;
  section: Section | null;
  rowId: string | null;
}
export interface Problem extends RowRef {
  /** a short code: `setup_empty`, `person_required`, `not_for_this_record`, ... (the words are in words.ts) */
  code: string;
}

const ref = (setupId: string, section: Section | null, rowId: string | null = null): RowRef => ({
  setupId,
  section,
  rowId,
});

/** What an action of each kind still needs before the server will take it. Mirrors checkParams of the actions. */
function missingOfAction(step: ActionStep): string | null {
  const p = step.params;
  switch (step.action) {
    case 'change_field':
      if (!p.field) return 'field_required';
      if (p.from === 'path') {
        if (!p.path) return 'path_required';
        return storedPath(p.path) === p.path ? null : 'path_invalid';
      }
      return p.value ? null : 'value_required';
    case 'change_stage':
      return p.stage_id ? null : 'stage_required';
    case 'change_location':
      return p.location_id ? null : 'location_required';
    case 'assign':
      return p.role_id || p.membership_id ? null : 'person_required';
    case 'create_task':
      return null; // no kind chosen is a plain follow-up: the server's own default
    case 'notify_staff':
      return p.notice ? null : 'notice_required';
    case 'tag_or_list':
      if (!p.op) return 'op_required';
      return p.tag_id ? null : 'tag_required';
    case 'send_message':
      if (!p.template) return 'template_required';
      if (!p.language) return 'language_required';
      return p.category ? null : 'category_required';
    default:
      return null;
  }
}

function missingOfRow(row: EditorStep): string | null {
  switch (row.type) {
    case 'action':
      return missingOfAction(row);
    case 'wait_event':
      return row.event === '' ? 'event_required' : null;
    case 'wait_anchor':
      return row.anchor === '' ? 'anchor_required' : null;
    case 'condition':
      if (row.kind === 'field' || row.kind === 'fact') {
        if (row.target === '') return 'field_required';
        if (!takesValue(row.op)) return null;
        if (takesList(row.op))
          return row.values && row.values.length > 0 && row.values.every((v) => v !== '')
            ? null
            : 'values_required';
        return row.value === undefined || row.value === '' ? 'value_required' : null;
      }
      if (row.kind === 'contact_tag') return row.tag === '' ? 'tag_required' : null;
      if (row.kind === 'visit' && row.test === 'days_since_attended')
        return Number.isInteger(row.days) && row.days >= 0 ? null : 'days_invalid';
      return null;
    default:
      return null;
  }
}

/**
 * "New automation" starts empty. The server takes no draft without a step, so the draft holds one wait with this id. While no
 * step does anything the row warns (a warning only: the draft can be saved, and the server takes it published as well); the first
 * step the person adds takes the placeholder out in the same change (`addStepDroppingPlaceholder`).
 */
export const PLACEHOLDER_ID = 'wait_placeholder';
export const emptyDefinition = () => ({
  setups: [
    {
      id: OLD_FORM_SETUP_ID,
      title: '',
      mode: 'none',
      conditions: [],
      steps: [{ id: PLACEHOLDER_ID, type: 'wait', durationMs: 3_600_000 }],
    },
  ],
});
/** Adds a step; when the Setup held only the placeholder wait, that goes in the same change and is given back, for "Undo". */
export function addStepDroppingPlaceholder(
  doc: EditorDoc,
  setupId: string,
  row: EditorStep,
  env: Env,
): { doc: EditorDoc; dropped: { row: EditorStep; at: number } | null } {
  const next = addRow(doc, setupId, 'steps', row, env);
  if (next === doc) return { doc, dropped: null };
  const only = doc.setups.find((s) => s.id === setupId)?.steps;
  const placeholder = only?.length === 1 && only[0]?.id === PLACEHOLDER_ID ? only[0] : undefined;
  if (!placeholder || row.id === PLACEHOLDER_ID) return { doc: next, dropped: null };
  return { doc: removeRow(next, setupId, 'steps', PLACEHOLDER_ID), dropped: { row: placeholder, at: 0 } };
}
const onlyPlaceholder = (s: EditorSetup): boolean =>
  s.steps.some((r) => r.id === PLACEHOLDER_ID) && !s.steps.some((r) => r.type === 'action');

/**
 * What is not complete, before the server is asked: a Setup without steps, a mode without conditions (or conditions under
 * "no conditions"), a row that needs a choice. The same rows the server would refuse, said early; the server still judges.
 */
export function incompleteProblems(doc: EditorDoc): Problem[] {
  const out: Problem[] = [];
  for (const s of doc.setups) {
    if (s.steps.length === 0) out.push({ ...ref(s.id, 'steps'), code: 'setup_empty' });
    if (s.mode !== 'none' && s.conditions.length === 0)
      out.push({ ...ref(s.id, 'conditions'), code: 'condition_required' });
    if (s.mode === 'none' && s.conditions.length > 0)
      out.push({ ...ref(s.id, 'conditions'), code: 'no_conditions_allowed' });
    for (const section of ['conditions', 'steps'] as const)
      for (const row of s[section]) {
        const code = missingOfRow(row);
        if (code) out.push({ ...ref(s.id, section, row.id), code });
      }
  }
  return out;
}

/**
 * The rows that do not fit the record type the automation starts from (a booking's office hours on a lead, an action for
 * another record, a field of another record), so changing the start does not leave a mistake nobody can see. A field the
 * list does not know is not a misfit: it may be one the person may not see, and the server judges it.
 */
export function misfitProblems(
  doc: EditorDoc,
  entity: string | undefined,
  catalogue: Pick<CatalogueIn, 'actions'>,
  fields: readonly ConditionFieldIn[],
): Problem[] {
  if (entity === undefined) return [];
  const out: Problem[] = [];
  const kinds = conditionKindsFor(entity);
  for (const s of doc.setups)
    for (const section of ['conditions', 'steps'] as const)
      for (const row of s[section]) {
        let code: string | null = null;
        if (row.type === 'action') {
          const def = catalogue.actions.find((a) => a.kind === row.action);
          if (!def) code = 'action_unknown';
          else if (!actionFits(def, entity)) code = 'not_for_this_record';
          else if (row.action === 'send_message' && (entity === 'inquiry' || entity === 'contact')) {
            // a message made for a visit and moved to a lead or a customer: its visit-only settings are marked, never dropped
            if (visitOnlyValues(row.params)) code = 'visit_only_values';
            else if (entity === 'contact' && row.params.category === 'transactional') code = 'marketing_only';
          }
        } else if (row.type === 'condition') {
          if (!kinds.includes(row.kind)) code = 'not_for_this_record';
          else if (row.kind === 'field' || row.kind === 'fact') {
            const field = fields.find((f) => f.id === row.target);
            if (field && field.entity_type !== entity) code = 'not_for_this_record';
          }
        }
        if (code) out.push({ ...ref(s.id, section, row.id), code });
      }
  return out;
}

/** A stored `triggerFilter` (a field-changed start): the field it waits for, or null. Kept in `top`, never dropped. */
export function changedFieldOf(doc: EditorDoc): string | null {
  const f = doc.top.triggerFilter;
  return isRecord(f) && str(f.changedField) ? f.changedField : null;
}

/** Sets or takes away the field a field-changed start waits for; every other key stays. */
export function setChangedField(doc: EditorDoc, field: string | null): EditorDoc {
  const { triggerFilter: _old, ...rest } = doc.top;
  return { ...doc, top: field === null ? rest : { ...rest, triggerFilter: { changedField: field } } };
}

/* ---- a refusal finds its Setup and row ---- */

export interface Located extends RowRef {
  /** how exactly it was found: the row, the Setup, or only the automation */
  level: 'row' | 'setup' | 'definition';
  field: string;
  code: string;
}

/** Which part of a Setup a refusal's `field` is about (`steps.params`, `setups.steps`, `setups.conditions`), or null. */
function sectionOfField(field: string): Section | null {
  if (field === 'steps' || field.startsWith('steps.') || field === 'setups.steps') return 'steps';
  if (field.startsWith('setups.conditions')) return 'conditions';
  return null;
}

/**
 * Where a refusal of the server (or a warning) belongs. B1 gives `setup_id` and `row_id`; 08c's warnings name the row
 * `step_id`. Without them: an old-form automation is one Setup, so a `steps` field is that Setup; anything else points at
 * the automation as a whole. An id that is not in the document (another editor removed it) also falls back, never throws.
 */
export function locateRefusal(doc: EditorDoc, e: RefusalIn): Located {
  const base = { field: e.field, code: e.code };
  const rowId = e.row_id ?? e.step_id ?? null;
  const named = e.setup_id ? doc.setups.find((s) => s.id === e.setup_id) : undefined;
  const search = named ? [named] : doc.setups;
  if (rowId !== null) {
    for (const s of search)
      for (const section of ['conditions', 'steps'] as const)
        if (s[section].some((r) => r.id === rowId))
          return { ...base, level: 'row', ...ref(s.id, section, rowId) };
  }
  const section = sectionOfField(e.field);
  if (named) return { ...base, level: 'setup', ...ref(named.id, section) };
  const only = doc.setups[0];
  // an old-form automation is one Setup, and its refusals say `steps...`
  if (doc.setups.length === 1 && only && section === 'steps')
    return { ...base, level: 'setup', ...ref(only.id, 'steps') };
  return { ...base, level: 'definition', setupId: null, section: null, rowId: null };
}

/** The place of a row for the words ("Setup 2: choose a person in step 3"): 1-based, or null when it is not there. */
export function positionOf(doc: EditorDoc, r: RowRef): { setup: number; row: number | null } | null {
  const setupIndex = doc.setups.findIndex((s) => s.id === r.setupId);
  const setup = doc.setups[setupIndex];
  if (!setup) return null;
  if (r.rowId === null || r.section === null) return { setup: setupIndex + 1, row: null };
  const rowIndex = setup[r.section].findIndex((x) => x.id === r.rowId);
  return { setup: setupIndex + 1, row: rowIndex < 0 ? null : rowIndex + 1 };
}

/* ---- warnings: they never stop a save ---- */

/** The warnings this file can tell by itself; the server tells the rest (`placeCheck`: `path_unknown`, `plain_number`, ...). */
export type WarningCode =
  | 'marketing_within_hour'
  | 'retired_stage'
  | 'retired_option'
  | 'changed_while_waiting'
  | 'ad_values_on_new_lead'
  | 'no_steps_yet';
export interface Warning extends RowRef {
  code: WarningCode;
  /** `note` is advice beside a value; `warning` is something that may go wrong */
  severity: 'warning' | 'note';
}

/** The facts of a lead that come from an ad: the values of its address and the click ids. */
const AD_FACTS = /^inquiry\.(latest_url|first_url|click)\./;

/** What the warnings need to know besides the automation. Every part is optional: what is not given is not judged. */
export interface WarningContext {
  fields?: readonly ConditionFieldIn[];
  /** ids of retired stages and options (from the choice lists) */
  retiredIds?: ReadonlySet<string>;
  /** the record type the automation starts from: a message to a lead or a customer may find it changed after a wait */
  entity?: string | undefined;
  /** the event that starts the automation, for the hint about ad values on "new lead" */
  trigger?: string | undefined;
}

/** At most one marketing message an hour is sent to a person (the cap of the engine). */
export const MARKETING_CAP_MS = HOUR_MS;

interface Send {
  rowId: string;
  /** what the time is counted from, or null when it cannot be told (a wait for an event) */
  base: string | null;
  ms: number;
}

/** When each marketing message of a Setup goes, counted from the start of the Setup or from the date a wait names. */
function marketingSends(setup: EditorSetup): Send[] {
  const out: Send[] = [];
  let base: string | null = 'start';
  let ms = 0;
  for (const row of setup.steps) {
    if (row.type === 'wait') ms += row.durationMs;
    else if (row.type === 'wait_anchor') {
      base = `anchor:${row.anchor}`;
      ms = row.offsetMs;
    } else if (row.type === 'wait_event') base = null;
    else if (row.type === 'action' && row.action === 'send_message' && row.params.category === 'marketing')
      out.push({ rowId: row.id, base, ms });
  }
  return out;
}

const norm = (v: string): string => v.normalize('NFKC').trim().toLocaleLowerCase();

/** The values a condition accepts when it is an "is" or "is one of" on a target, else null. */
function acceptedValues(c: EditorStep): { target: string; values: Set<string> } | null {
  if (c.type !== 'condition' || (c.kind !== 'field' && c.kind !== 'fact')) return null;
  if (c.op === 'eq' && typeof c.value === 'string' && c.value !== '')
    return { target: c.target, values: new Set([norm(c.value)]) };
  if (c.op === 'in' && c.values && c.values.length > 0)
    return { target: c.target, values: new Set(c.values.map(norm)) };
  return null;
}

/**
 * Two Setups that can never both fit: both need all their conditions and one condition of each names the same field with
 * values that share nothing ("Source is Google" and "Source is Facebook"). Only this clear case; anything else may overlap.
 */
export function exclusiveSetups(a: EditorSetup, b: EditorSetup): boolean {
  if (a.mode !== 'all' || b.mode !== 'all') return false;
  for (const ca of a.conditions) {
    const x = acceptedValues(ca);
    if (!x) continue;
    for (const cb of b.conditions) {
      const y = acceptedValues(cb);
      if (y && y.target === x.target && ![...x.values].some((v) => y.values.has(v))) return true;
    }
  }
  return false;
}

/**
 * What the person should be told and may ignore. Two marketing messages that can go within an hour (in one Setup, or in two
 * Setups that can both fit: the second may be left out); a retired stage or option; a path nobody has seen yet; and, as a
 * note beside a value, a plain run of digits in a condition on a URL value (amendment 3 to PADR-101: it is allowed for ids,
 * and a phone number typed this way is not recognised).
 */
export function warningsOf(doc: EditorDoc, ctx: WarningContext = {}): Warning[] {
  const out: Warning[] = [];
  const retired = ctx.retiredIds;
  // marketing messages
  const all = doc.setups.flatMap((s) => marketingSends(s).map((send) => ({ setup: s, send })));
  for (let j = 0; j < all.length; j += 1) {
    const later = all[j];
    if (!later) continue;
    const clash = all.slice(0, j).some((earlier) => {
      if (earlier.setup.id !== later.setup.id && exclusiveSetups(earlier.setup, later.setup)) return false;
      const a = earlier.send;
      const b = later.send;
      return a.base !== null && a.base === b.base && Math.abs(a.ms - b.ms) < MARKETING_CAP_MS;
    });
    if (clash)
      out.push({
        ...ref(later.setup.id, 'steps', later.send.rowId),
        code: 'marketing_within_hour',
        severity: 'warning',
      });
  }
  for (const s of doc.setups)
    if (onlyPlaceholder(s))
      out.push({ ...ref(s.id, 'steps', PLACEHOLDER_ID), code: 'no_steps_yet', severity: 'warning' });
  // a message to a lead or a customer after a wait: the record may have changed meanwhile (stage, owner, an answer already given)
  if (ctx.entity === 'inquiry' || ctx.entity === 'contact')
    for (const s of doc.setups) {
      let waited = false;
      for (const row of s.steps) {
        if (row.type === 'wait' || row.type === 'wait_anchor' || row.type === 'wait_event') waited = true;
        else if (row.type === 'condition') waited = false;
        else if (row.type === 'action' && row.action === 'send_message' && waited)
          out.push({ ...ref(s.id, 'steps', row.id), code: 'changed_while_waiting', severity: 'warning' });
      }
    }
  for (const s of doc.setups)
    for (const section of ['conditions', 'steps'] as const)
      for (const row of s[section]) {
        const at = ref(s.id, section, row.id);
        if (row.type === 'action') {
          const p = row.params;
          if (row.action === 'change_stage') {
            if (p.stage_id && retired?.has(p.stage_id))
              out.push({ ...at, code: 'retired_stage', severity: 'warning' });
            if (p.lost_reason_id && retired?.has(p.lost_reason_id))
              out.push({ ...at, code: 'retired_option', severity: 'warning' });
          }
          if (row.action === 'change_field') {
            if (p.from !== 'path' && p.value && retired?.has(p.value))
              out.push({ ...at, code: 'retired_option', severity: 'warning' });
          }
        } else if (row.type === 'condition' && (row.kind === 'field' || row.kind === 'fact')) {
          // a hint, never a block: a lead from a WhatsApp chat gets the ad values and the click only when someone links the chat
          if (ctx.trigger === ANSWER_START && AD_FACTS.test(row.target))
            out.push({ ...at, code: 'ad_values_on_new_lead', severity: 'note' });
          const field = ctx.fields?.find((f) => f.id === row.target);
          const operands = [...(row.value === undefined ? [] : [row.value]), ...(row.values ?? [])];
          if (retired && operands.some((v) => typeof v === 'string' && retired.has(v)))
            out.push({
              ...at,
              code: field?.options_from === 'inquiry_stages' ? 'retired_stage' : 'retired_option',
              severity: 'warning',
            });
        }
      }
  return out;
}

/* ---- what an automation uses (for "used by" warnings) ---- */

export interface Reference extends RowRef {
  /** `trigger` is the start's own field filter; the others are rows of a Setup */
  where: 'trigger' | 'condition' | 'step';
  /** what the id names: a stage, a reason, a Location, a person, a role, a tag, a field or a choice of a field */
  kind: 'stage' | 'lost_reason' | 'location' | 'person' | 'role' | 'tag' | 'field' | 'option';
  id: string;
}

/**
 * Every stage, option, person, role, tag, Location and field an automation names, in its steps, in its conditions AND in the
 * filter of its start: the "used by" warning when something is retired counts all three (a condition "is not Won" matters as
 * much as a step that moves a lead to Won). A choice value of a condition is an `option`, or a `stage` when its field's
 * choices are the stages (`fields` says so).
 */
export function referencesOf(doc: EditorDoc, fields: readonly ConditionFieldIn[] = []): Reference[] {
  const out: Reference[] = [];
  const filter = changedFieldOf(doc);
  if (filter !== null)
    out.push({ setupId: null, section: null, rowId: null, where: 'trigger', kind: 'field', id: filter });
  for (const s of doc.setups)
    for (const section of ['conditions', 'steps'] as const)
      for (const row of s[section]) {
        const where = section === 'steps' ? 'step' : 'condition';
        const add = (kind: Reference['kind'], id: string | undefined) => {
          if (id) out.push({ ...ref(s.id, section, row.id), where, kind, id });
        };
        if (row.type === 'action') {
          const p = row.params;
          if (row.action === 'change_stage') {
            add('stage', p.stage_id);
            add('lost_reason', p.lost_reason_id);
          } else if (row.action === 'change_location') add('location', p.location_id);
          else if (row.action === 'assign') {
            add('role', p.role_id);
            add('person', p.membership_id);
          } else if (row.action === 'tag_or_list') add('tag', p.tag_id);
          else if (row.action === 'change_field') {
            add('field', p.field);
            if (p.from !== 'path') add('option', p.value);
          }
        } else if (row.type === 'condition') {
          if (row.kind === 'contact_tag') add('tag', row.tag);
          else if (row.kind === 'field' || row.kind === 'fact') {
            add('field', row.target);
            const field = fields.find((f) => f.id === row.target);
            if (field?.type === 'choice' || field?.type === 'reference') {
              const kind = field.options_from === 'inquiry_stages' ? 'stage' : 'option';
              for (const v of [...(row.value === undefined ? [] : [row.value]), ...(row.values ?? [])])
                if (typeof v === 'string') add(kind, v);
            }
          }
        }
      }
  return out;
}
