// The one place that reads the steps of a stored automation definition (M16-08a1, PADR-051, PADR-101). Every other
// file goes through the functions below; test/workflow-steps-reader.test.ts looks for a read anywhere else.
//
// Two forms are stored, and both stay readable for good (a stored definition is never rewritten):
//   - the old form `{ steps: [...] }`, read as ONE Setup { id: 'setup_1', title: '', mode: 'none', conditions: [] } whose
//     steps are the stored steps, unchanged and in the same order. `{ steps: [] }` (the placeholder of a new draft) is one
//     Setup without steps;
//   - the new form `{ setups: [{ id, title, mode, conditions, steps }] }`: up to 10 Setups, each with a mode (`all`, `any`,
//     or `none`: no conditions, always runs), its conditions and its steps.
// M16-08a2 (PADR-101 amendment 2): the engine runs a definition Setup by Setup, one run per Setup, named by the Setup's
// id (`setupOfRun`, `setupAfter`), and judges a Setup's conditions once as it starts (`judgeSetup`). Publishing more than
// one Setup, or conditions on a Setup, stays refused (`assertSetupsPublishable`) until the builder screen is in place
// (M16-08d, B4). M16-08d B1: a draft of Setups is saved, read and checked over HTTP; the gate stays where it is.
//
// A Setup's title is text the business typed: it never goes into a log, an audit row, a metric, the run history or an
// error text. Nothing in this file writes one anywhere.
//
// This file imports nothing from the automation module, so every part of it (engine, publish checks, conditions, export,
// reminders) can use it without an import cycle; the step types come in as a type parameter.
import { sql } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';

export type SetupMode = 'all' | 'any' | 'none';
const MODES: readonly string[] = ['all', 'any', 'none'];

/** A stored step as this file needs to know it; engine.ts passes its full `Step` type as `S`. */
export interface StoredStep {
  type: string;
  id?: string;
}

export interface Setup<S = StoredStep> {
  id: string;
  /** what the business calls it (at most 80 characters): never logged, audited or written to the run history */
  title: string;
  mode: SetupMode;
  /** condition steps, judged when the Setup starts (M16-08a2) */
  conditions: S[];
  steps: S[];
}

/** One step with where it stands: which Setup, in its conditions or its steps, and at which place. */
export interface PlacedStep<S = StoredStep> {
  setupIndex: number;
  where: 'condition' | 'step';
  index: number;
  step: S;
}

/**
 * In SQL, on `platform.workflow`: whether the stored draft is made of Setups (M16-08d). A draft save without the editor's
 * version may not replace such a draft (lifecycle.ts); this file is the one that reads the form of a stored definition.
 */
export const draftHasSetupsSql = () => sql<boolean>`(draft_definition -> 'setups') is not null`;

/** The limits of the new form. The old form keeps its own (`MAX_STEPS` in engine.ts, 20 steps). */
export const SETUP_LIMITS = {
  setups: 10,
  stepsPerSetup: 20,
  stepsInAll: 50,
  conditionsPerSetup: 20,
  titleChars: 80,
} as const;

/** The id the one Setup of an old-form definition is read with. */
export const OLD_FORM_SETUP_ID = 'setup_1';

const TOP_KEYS: readonly string[] = ['steps', 'setups', 'syncGraceMs', 'emits', 'triggerFilter'];
const SETUP_KEYS: readonly string[] = ['id', 'title', 'mode', 'conditions', 'steps'];
const ID = /^[a-z][a-z0-9_.]{0,63}$/;
/** a title must not carry control characters (a line break, a tab, a NUL) */
const CONTROL = /\p{Cc}/u;

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** A Setup as it must be to be read at all (the format check below judges the rest). */
const readableSetup = (s: unknown): boolean =>
  isRecord(s) &&
  typeof s.id === 'string' &&
  typeof s.title === 'string' &&
  typeof s.mode === 'string' &&
  Array.isArray(s.conditions) &&
  Array.isArray(s.steps);

/**
 * The Setups of a stored definition: the old form as one Setup, the new form as stored. A definition that cannot be read
 * (not an object, both forms or neither, a list that is not one, a Setup without its parts) gives an empty list and
 * never throws: a reader then sees "nothing to do" or refuses, each by its own rule.
 */
export function setupsOf<S = StoredStep>(definition: unknown): Setup<S>[] {
  if (!isRecord(definition)) return [];
  const old = definition.steps;
  const setups = definition.setups;
  if ((old === undefined) === (setups === undefined)) return [];
  if (old !== undefined) {
    if (!Array.isArray(old)) return [];
    return [{ id: OLD_FORM_SETUP_ID, title: '', mode: 'none', conditions: [], steps: old as S[] }];
  }
  if (!Array.isArray(setups) || !setups.every(readableSetup)) return [];
  return setups as Setup<S>[];
}

/** Every step of every Setup, its conditions first, with where it stands. Empty when the definition cannot be read. */
export function placedStepsOf<S = StoredStep>(definition: unknown): PlacedStep<S>[] {
  const out: PlacedStep<S>[] = [];
  setupsOf<S>(definition).forEach((setup, setupIndex) => {
    setup.conditions.forEach((step, index) => {
      out.push({ setupIndex, where: 'condition', index, step });
    });
    setup.steps.forEach((step, index) => {
      out.push({ setupIndex, where: 'step', index, step });
    });
  });
  return out;
}

/** Every step and condition of every Setup, in order: for the checks that judge each one alike (rights, fields, tags). */
export const allStepsOf = <S = StoredStep>(definition: unknown): S[] =>
  placedStepsOf<S>(definition).map((p) => p.step);

/** How many steps the definition has in all (conditions of a Setup not counted): the audit's `steps`. */
export const stepCountOf = (definition: unknown): number =>
  placedStepsOf(definition).filter((p) => p.where === 'step').length;

/** True when the definition can only run Setup by Setup: more than one Setup, or conditions on a Setup (M16-08a2). */
export function needsSetups(definition: unknown): boolean {
  const setups = setupsOf(definition);
  return setups.length > 1 || setups.some((s) => s.conditions.length > 0);
}

/**
 * The steps of a definition that is one Setup without conditions, for the readers that cannot do several Setups before
 * M16-08a2 (the executor, the reminders, the restore of reminders, the standard messages). Null when the definition
 * cannot be read or needs Setups: such a reader must never quietly take "the first Setup".
 */
export function stepsOfOnlySetup<S = StoredStep>(definition: unknown): S[] | null {
  const setups = setupsOf<S>(definition);
  if (setups.length !== 1 || needsSetups(definition)) return null;
  return (setups[0] as Setup<S>).steps;
}

/**
 * The Setup a run belongs to (M16-08a2): its id, or the first Setup when the run has none (a run made before migration
 * 000084, when every automation was one Setup). Null when the definition cannot be read or has no Setup of that id (a
 * re-publish removed it): such a run takes no step.
 */
export function setupOfRun<S = StoredStep>(definition: unknown, setupId: string | null): Setup<S> | null {
  const setups = setupsOf<S>(definition);
  if (setupId === null) return setups[0] ?? null;
  return setups.find((s) => s.id === setupId) ?? null;
}

/** The Setup after this one (null: the first Setup), or null when it is the last or cannot be found. */
export function setupAfter<S = StoredStep>(definition: unknown, setupId: string | null): Setup<S> | null {
  const setups = setupsOf<S>(definition);
  const at = setupId === null ? 0 : setups.findIndex((s) => s.id === setupId);
  if (at < 0) return null;
  return setups[at + 1] ?? null;
}

/** The verdict of one condition, as conditions.ts gives it. */
export type ConditionVerdict = 'true' | 'false' | { blocked: string };

/**
 * Whether a Setup runs, from the verdicts of ALL its conditions (each one is judged): one that cannot be read blocks the
 * Setup with its own code, also with `any`; else `all` needs every one true, `any` one true, `none` always runs.
 */
export function judgeSetup(
  mode: SetupMode,
  verdicts: readonly ConditionVerdict[],
): 'match' | 'no_match' | { blocked: string } {
  const blocked = verdicts.find((v): v is { blocked: string } => typeof v === 'object');
  if (blocked) return { blocked: blocked.blocked };
  if (mode === 'none') return 'match';
  if (mode === 'all')
    return verdicts.length > 0 && verdicts.every((v) => v === 'true') ? 'match' : 'no_match';
  return verdicts.some((v) => v === 'true') ? 'match' : 'no_match';
}

/** As `stepsOfOnlySetup`, and it throws loudly where that answers null. */
export function singleSetupSteps<S = StoredStep>(definition: unknown): S[] {
  const steps = stepsOfOnlySetup<S>(definition);
  if (steps === null)
    throw new Error(setupsOf(definition).length === 0 ? 'definition_unreadable' : 'definition_needs_setups');
  return steps;
}

/**
 * A stored definition that cannot be read at all (`setupsOf` gives no Setup) is refused, never judged as "no steps":
 * every check that walks the steps would pass on nothing. Resume calls it before any other check. `{ steps: [] }` is
 * one Setup without steps and passes here, as it always did.
 */
export function assertDefinitionReadable(definition: unknown): void {
  if (setupsOf(definition).length === 0)
    throw new ProblemError('bad_request', { errors: [{ field: 'definition', code: 'invalid' }] });
}

/**
 * The publish gate. Until M16-08d B4 it also refused more than one Setup, or a Setup with conditions (400 `setups`
 * `not_yet`); the engine runs them now (M16-08a2: Setup 1 starts on the event and each run hands on to the next Setup once),
 * so only a definition that cannot be read is refused. Called LAST on every way to publish or resume, after rights, params,
 * fields, anchors, tags and the loop check, so a definition that is also wrong in another way is told that first.
 */
export function assertSetupsPublishable(definition: unknown): void {
  assertDefinitionReadable(definition);
}

/** Where a format error stands (M16-08d): the Setup by its id and the row (a condition or step) by its id, when known. */
export interface FormatError {
  field: string;
  code: string;
  /** the Setup the error is about, by its id; null when it is about the definition as a whole or the id is unusable */
  setupId: string | null;
  /** the condition or step the error is about, by its id; null when it is about the Setup or the whole */
  rowId: string | null;
}

/**
 * The format of a definition, before each step is judged on its own (engine.ts `validateDefinition`): which keys, which
 * form, the limits, the modes and the ids. Null when it holds, else the first error (`field`, `code`, and where it
 * stands, for the builder's check: `setupId`, `rowId`). The old form keeps the answers it always gave (`definition` /
 * `unknown_field`, `steps` / `required`, `steps` / `too_many`); its step ids are judged with each step, as before. No
 * error carries a title or any other value of the definition.
 */
export function definitionFormatError(
  definition: Record<string, unknown>,
  oldFormMaxSteps: number,
): FormatError | null {
  const err = (field: string, code: string, setupId: string | null = null, rowId: string | null = null) => ({
    field,
    code,
    setupId,
    rowId,
  });
  if (Object.keys(definition).some((k) => !TOP_KEYS.includes(k))) return err('definition', 'unknown_field');
  const old = definition.steps;
  const setups = definition.setups;
  if (old !== undefined && setups !== undefined) return err('definition', 'invalid');
  if (setups === undefined) {
    if (!Array.isArray(old) || old.length === 0) return err('steps', 'required');
    if (old.length > oldFormMaxSteps) return err('steps', 'too_many');
    return null;
  }
  if (!Array.isArray(setups)) return err('setups', 'invalid');
  if (setups.length === 0) return err('setups', 'required');
  if (setups.length > SETUP_LIMITS.setups) return err('setups', 'too_many');
  const ids = new Set<string>();
  const once = (id: unknown): boolean => {
    if (typeof id !== 'string') return true; // its shape is judged with the step
    if (ids.has(id)) return false;
    ids.add(id);
    return true;
  };
  const rowOf = (x: unknown): string | null => (isRecord(x) && typeof x.id === 'string' ? x.id : null);
  let inAll = 0;
  for (const s of setups) {
    if (!isRecord(s)) return err('setups', 'invalid');
    if (Object.keys(s).some((k) => !SETUP_KEYS.includes(k))) return err('setups', 'unknown_field', rowOf(s));
    if (typeof s.id !== 'string' || !ID.test(s.id)) return err('setups.id', 'invalid');
    const at = s.id;
    if (!once(s.id)) return err('setups.id', 'duplicate', at);
    if (
      typeof s.title !== 'string' ||
      Array.from(s.title).length > SETUP_LIMITS.titleChars ||
      CONTROL.test(s.title)
    )
      return err('setups.title', 'invalid', at);
    if (typeof s.mode !== 'string' || !MODES.includes(s.mode)) return err('setups.mode', 'invalid', at);
    if (!Array.isArray(s.conditions)) return err('setups.conditions', 'invalid', at);
    if (s.conditions.length > SETUP_LIMITS.conditionsPerSetup)
      return err('setups.conditions', 'too_many', at);
    if (s.mode === 'none' && s.conditions.length > 0) return err('setups.mode', 'no_conditions_allowed', at);
    if (s.mode !== 'none' && s.conditions.length === 0) return err('setups.mode', 'condition_required', at);
    for (const c of s.conditions) {
      if (!isRecord(c) || c.type !== 'condition')
        return err('setups.conditions', 'not_a_condition', at, rowOf(c));
      if (!once(c.id)) return err('setups.conditions', 'duplicate', at, rowOf(c));
    }
    if (!Array.isArray(s.steps) || s.steps.length === 0) return err('setups.steps', 'required', at);
    if (s.steps.length > SETUP_LIMITS.stepsPerSetup) return err('setups.steps', 'too_many', at);
    inAll += s.steps.length;
    if (inAll > SETUP_LIMITS.stepsInAll) return err('setups.steps', 'too_many_in_all', at);
    for (const step of s.steps) {
      // a step that is not an object cannot be judged at all (over HTTP since M16-08d: never a server error)
      if (!isRecord(step)) return err('setups.steps', 'invalid', at);
      if (!once(step.id)) return err('steps.id', 'invalid', at, rowOf(step));
    }
  }
  return null;
}
