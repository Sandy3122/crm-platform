// The checks and rules of Plan and limits, State, Close account, Restore or move and the plan editor (M17-08 to M17-10),
// before anything is sent. The server checks the same again and is the judge (the same functions as tools/ops); these
// only save a round trip, point at the field and keep a button out of sight when it could only be refused. Kept free of
// words and React so they can be tested on their own.
import type {
  CloseStanding,
  CloseStep,
  LimitBounds,
  LimitInfo,
  LimitValues,
  StateCommand,
  StateExtra,
} from '@ops/api/business-actions';
import { CLOSE_STEPS } from '@ops/api/business-actions';
import type { FieldProblem } from '@ops/api/client';
import type { BusinessState } from '@ops/lib/business-filters';
import { TICKET } from '@ops/lib/business-form';
import type { OpsRole } from '@ops/nav/menu';

export const PLAN_CODE = /^[a-z0-9_]{1,32}$/;
export const E164 = /^\+[1-9][0-9]{6,14}$/;
export const SHA256 = /^[0-9a-fA-F]{64}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const WHOLE = /^[0-9]{1,10}$/;
/** the longest single extension (MAX_EXTENSION_DAYS of the lifecycle commands) */
export const MAX_EXTENSION_DAYS = 365;

/**
 * The state each command starts from: LIFECYCLE_MATRIX of src/platform/tenancy/lifecycle.ts, the same table as
 * tools/ops/tenant-lifecycle.ts. Maintenance is a mode of an active business; a suspended one never enters it.
 */
export const STATE_FROM: Readonly<
  Record<StateCommand, { state: BusinessState; mode: 'normal' | 'maintenance' }>
> = {
  suspend: { state: 'active', mode: 'normal' },
  reactivate: { state: 'suspended', mode: 'normal' },
  extend: { state: 'suspended', mode: 'normal' },
  start_maintenance: { state: 'active', mode: 'normal' },
  end_maintenance: { state: 'active', mode: 'maintenance' },
};

/** The commands the matrix allows from this state and mode, in the panel's order. */
export function allowedCommands(state: BusinessState, mode: 'normal' | 'maintenance'): StateCommand[] {
  return (Object.keys(STATE_FROM) as StateCommand[]).filter(
    (c) => STATE_FROM[c].state === state && STATE_FROM[c].mode === mode,
  );
}

/** What a role may start from these panels: the owner only (the server's permission point stays the judge). */
export function ownerActionsFor(role: OpsRole | undefined): {
  plan: boolean;
  state: boolean;
  close: boolean;
  move: boolean;
  editPlans: boolean;
} {
  const owner = role === 'owner';
  return { plan: owner, state: owner, close: owner, move: owner, editPlans: owner };
}

/** The reason code and the ticket every action asks for. */
export function checkWhy(reason: string, ticket: string, out: FieldProblem[] = []): FieldProblem[] {
  if (!reason) out.push({ field: 'reason', code: 'required' });
  else if (!REASON.test(reason)) out.push({ field: 'reason', code: 'format' });
  if (!ticket.trim()) out.push({ field: 'ticket', code: 'required' });
  else if (!TICKET.test(ticket.trim())) out.push({ field: 'ticket', code: 'format' });
  return out;
}

const wholeOf = (raw: string): number | null => {
  const v = raw.trim();
  if (!WHOLE.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n <= 1_000_000_000 ? n : null;
};

/**
 * A business's overrides as typed (an empty box is no override). Only limits that may be overridden, whole numbers, and
 * inside the plan's bounds: set-plan's own rules (`not_overridable`, `override_out_of_bounds`), checked here first.
 */
export function checkOverrides(
  typed: Readonly<Record<string, string>>,
  limits: readonly LimitInfo[],
  bounds: LimitBounds,
): { overrides: LimitValues; problems: FieldProblem[] } {
  const overrides: LimitValues = {};
  const problems: FieldProblem[] = [];
  for (const info of limits) {
    const raw = (typed[info.name] ?? '').trim();
    if (raw === '') continue;
    if (!info.overridable) {
      problems.push({ field: info.name, code: 'not_overridable' });
      continue;
    }
    const n = wholeOf(raw);
    if (n === null) {
      problems.push({ field: info.name, code: 'not_whole_number' });
      continue;
    }
    const b = bounds[info.name];
    if (!b || n < b.min || n > b.max) {
      problems.push({ field: info.name, code: 'override_out_of_bounds' });
      continue;
    }
    overrides[info.name] = n;
  }
  return { overrides, problems };
}

export interface PlanDraftRow {
  value: string;
  min: string;
  max: string;
}

/** The editor's starting rows: a plan's values, or empty boxes for a new plan. */
export function draftOf(limits: readonly LimitInfo[], plan?: { limits: LimitValues; bounds: LimitBounds }) {
  const rows: Record<string, PlanDraftRow> = {};
  for (const { name } of limits) {
    const b = plan?.bounds[name];
    const v = plan?.limits[name];
    rows[name] = {
      value: v === undefined ? '' : String(v),
      min: b ? String(b.min) : '',
      max: b ? String(b.max) : '',
    };
  }
  return rows;
}

/**
 * The plan editor's rows: every limit named, whole numbers, and lowest <= value <= highest (the editor's own checks and the
 * database trigger's). Fields are `<limit>.value`, `<limit>.min` and `<limit>.max`; a new plan's code is `code`.
 */
export function checkPlanDraft(
  draft: {
    code: string;
    isNew: boolean;
    existing: readonly string[];
    rows: Readonly<Record<string, PlanDraftRow>>;
  },
  limits: readonly LimitInfo[],
): { limits: LimitValues; bounds: LimitBounds; problems: FieldProblem[] } {
  const problems: FieldProblem[] = [];
  if (draft.isNew) {
    const code = draft.code.trim();
    if (!code) problems.push({ field: 'code', code: 'required' });
    else if (!PLAN_CODE.test(code)) problems.push({ field: 'code', code: 'format' });
    else if (draft.existing.includes(code)) problems.push({ field: 'code', code: 'taken' });
  }
  const outLimits: LimitValues = {};
  const outBounds: LimitBounds = {};
  for (const { name, overridable } of limits) {
    const row = draft.rows[name] ?? { value: '', min: '', max: '' };
    if (!overridable) {
      // a plan-only limit (a rate) asks for its value only: no business may override it, so its range is kept as it was,
      // widened to hold the value (or the value alone for a new plan)
      if (row.value.trim() === '') {
        problems.push({ field: `${name}.value`, code: 'required' });
        continue;
      }
      const value = wholeOf(row.value);
      if (value === null) {
        problems.push({ field: `${name}.value`, code: 'not_whole_number' });
        continue;
      }
      const lo = wholeOf(row.min);
      const hi = wholeOf(row.max);
      outLimits[name] = value;
      outBounds[name] = {
        min: lo === null || (hi !== null && lo > hi) ? value : Math.min(lo, value),
        max: hi === null || (lo !== null && lo > hi) ? value : Math.max(hi, value),
        overridable: false,
      };
      continue;
    }
    const parts = { value: row.value, min: row.min, max: row.max };
    const nums: Partial<Record<keyof PlanDraftRow, number>> = {};
    for (const key of ['value', 'min', 'max'] as const) {
      if (parts[key].trim() === '') {
        problems.push({ field: `${name}.${key}`, code: 'required' });
        continue;
      }
      const n = wholeOf(parts[key]);
      if (n === null) problems.push({ field: `${name}.${key}`, code: 'not_whole_number' });
      else nums[key] = n;
    }
    const { value, min, max } = nums;
    if (value === undefined || min === undefined || max === undefined) continue;
    if (min > max) problems.push({ field: `${name}.max`, code: 'below_min' });
    else if (value < min || value > max)
      problems.push({ field: `${name}.value`, code: 'value_outside_bounds' });
    outLimits[name] = value;
    outBounds[name] = overridable ? { min, max } : { min, max, overridable: false };
  }
  return { limits: outLimits, bounds: outBounds, problems };
}

export type StepStatus = 'done' | 'next' | 'waiting' | 'later';

/**
 * Where each of the five Close account steps stands, from the server's standing (its `nextStep` decides which one is
 * open; the step functions decide again). Step 5 waits while the waiting period after the business's confirmation runs.
 */
export function closeSteps(s: CloseStanding): { step: CloseStep; status: StepStatus }[] {
  return CLOSE_STEPS.map((step, i) => {
    const n = i + 1;
    if (s.state === 'deleted') return { step, status: 'done' as const };
    if (s.nextStep === step) return { step, status: 'next' as const };
    if (s.step !== null && s.step >= n) return { step, status: 'done' as const };
    if (step === 'delete' && s.step === 4 && s.nextStep === null) return { step, status: 'waiting' as const };
    return { step, status: 'later' as const };
  });
}

/** What the step needs besides the reason and the ticket, checked before it is sent. */
export function checkCloseFields(
  step: CloseStep,
  f: { adminMembershipId: string; sha256: string; accepted: readonly string[] },
  notExported: readonly string[],
): FieldProblem[] {
  const out: FieldProblem[] = [];
  if (step === 'export') {
    if (!f.adminMembershipId.trim()) out.push({ field: 'adminMembershipId', code: 'required' });
    else if (!UUID.test(f.adminMembershipId.trim())) out.push({ field: 'adminMembershipId', code: 'format' });
  }
  if (step === 'confirm') {
    if (!f.sha256.trim()) out.push({ field: 'sha256', code: 'required' });
    else if (!SHA256.test(f.sha256.trim())) out.push({ field: 'sha256', code: 'format' });
  }
  if (step === 'delete' && notExported.some((c) => !f.accepted.includes(c)))
    out.push({ field: 'acceptNotExported', code: 'required' });
  return out;
}

/** The days of an extension: a whole number from 1 to 365. */
export function checkDays(raw: string): FieldProblem[] {
  const n = wholeOf(raw);
  if (raw.trim() === '') return [{ field: 'days', code: 'required' }];
  if (n === null || n < 1 || n > MAX_EXTENSION_DAYS) return [{ field: 'days', code: 'invalid' }];
  return [];
}

/** A clinic phone in international form (+ and 7 to 15 digits); empty clears it. */
export function checkPhone(raw: string): FieldProblem[] {
  const v = raw.replace(/[\s-]/g, '');
  if (v === '') return [];
  return E164.test(v) ? [] : [{ field: 'phone', code: 'format' }];
}

/**
 * A refusal of end maintenance that the owner may knowingly accept (the command's `--accept-*` choices): the answer's ids
 * go back named, so nothing is accepted that the owner was not shown. Any other refusal has no such choice.
 */
export function acceptanceFor(code: string, ids: readonly string[]): StateExtra | null {
  if (code === 'given_up_still_connected' && ids.length > 0) return { acceptLeftBehind: [...ids] };
  if (code === 'location_not_on_unite' && ids.length > 0) return { acceptNotOnUnite: [...ids] };
  if (code === 'entries_left_behind') return { acceptEntriesLeft: true };
  return null;
}
