// The panel's own rules (M17-08 to M17-10): which state commands it offers, the overrides and plan editor checks, and
// the order of the Close account steps. The server stays the judge; these keep the panel from offering what it would refuse.
import type { CloseStanding, LimitInfo } from '@ops/api/business-actions';
import { describe, expect, it } from 'vitest';
import {
  acceptanceFor,
  allowedCommands,
  checkCloseFields,
  checkDays,
  checkOverrides,
  checkPhone,
  checkPlanDraft,
  closeSteps,
  draftOf,
  ownerActionsFor,
} from './business-actions.ts';

const LIMITS: LimitInfo[] = [
  { name: 'staff', kind: 'cap', overridable: true },
  { name: 'locations', kind: 'cap', overridable: true },
  { name: 'ui_per_minute', kind: 'rate', overridable: false },
];
const BOUNDS = {
  staff: { min: 1, max: 50 },
  locations: { min: 1, max: 5 },
  ui_per_minute: { min: 60, max: 600, overridable: false as const },
};

describe('state commands follow the lifecycle matrix', () => {
  it('active and normal: suspend or start maintenance', () => {
    expect(allowedCommands('active', 'normal')).toEqual(['suspend', 'start_maintenance']);
  });
  it('suspended: reactivate or extend, never maintenance', () => {
    expect(allowedCommands('suspended', 'normal')).toEqual(['reactivate', 'extend']);
  });
  it('maintenance: end it only (a business in maintenance is never suspended)', () => {
    expect(allowedCommands('active', 'maintenance')).toEqual(['end_maintenance']);
  });
  it('being set up, closing or closed: nothing', () => {
    for (const s of ['provisioning', 'offboarding', 'deleted'] as const)
      expect(allowedCommands(s, 'normal')).toEqual([]);
  });
  it('only the owner gets the action buttons', () => {
    expect(Object.values(ownerActionsFor('owner')).every(Boolean)).toBe(true);
    expect(Object.values(ownerActionsFor('support')).some(Boolean)).toBe(false);
    expect(Object.values(ownerActionsFor('billing')).some(Boolean)).toBe(false);
  });
});

describe('overrides stay inside the plan bounds', () => {
  it('empty boxes are no override; good values pass', () => {
    expect(checkOverrides({ staff: '12', locations: '' }, LIMITS, BOUNDS)).toEqual({
      overrides: { staff: 12 },
      problems: [],
    });
  });
  it('out of bounds, not whole, and a rate limit are refused by field', () => {
    const r = checkOverrides({ staff: '51', locations: '2.5', ui_per_minute: '100' }, LIMITS, BOUNDS);
    expect(r.problems).toEqual([
      { field: 'staff', code: 'override_out_of_bounds' },
      { field: 'locations', code: 'not_whole_number' },
      { field: 'ui_per_minute', code: 'not_overridable' },
    ]);
    expect(r.overrides).toEqual({});
  });
});

describe('plan editor rows', () => {
  const plan = { limits: { staff: 10, locations: 2, ui_per_minute: 120 }, bounds: BOUNDS };
  it('a plan read back unchanged passes, rate limits stay not overridable', () => {
    const r = checkPlanDraft(
      { code: 'plan1', isNew: false, existing: ['plan1'], rows: draftOf(LIMITS, plan) },
      LIMITS,
    );
    expect(r.problems).toEqual([]);
    expect(r.bounds.ui_per_minute).toEqual({ min: 60, max: 600, overridable: false });
  });
  it('value outside its bounds, lowest above highest, empty and taken code are refused', () => {
    const rows = draftOf(LIMITS, plan);
    rows.staff = { value: '60', min: '1', max: '50' };
    rows.locations = { value: '2', min: '6', max: '5' };
    rows.ui_per_minute = { value: '', min: '60', max: '600' };
    const r = checkPlanDraft({ code: 'plan1', isNew: true, existing: ['plan1'], rows }, LIMITS);
    expect(r.problems).toEqual([
      { field: 'code', code: 'taken' },
      { field: 'staff.value', code: 'value_outside_bounds' },
      { field: 'locations.max', code: 'below_min' },
      { field: 'ui_per_minute.value', code: 'required' },
    ]);
  });
  it('a new plan code must be lower-case letters, digits or underscores', () => {
    const r = checkPlanDraft(
      { code: 'Plan 3', isNew: true, existing: [], rows: draftOf(LIMITS, plan) },
      LIMITS,
    );
    expect(r.problems).toEqual([{ field: 'code', code: 'format' }]);
  });
});

const standing = (over: Partial<CloseStanding>): CloseStanding => ({
  state: 'active',
  mode: 'normal',
  step: null,
  nextStep: 'request',
  exportId: null,
  receiptConfirmed: false,
  waitUntil: null,
  deletedAt: null,
  movedTo: null,
  moveSource: null,
  moveLoaded: false,
  notExported: [],
  ...over,
});

describe('close account steps go in order', () => {
  it('nothing started: request is the only open step', () => {
    expect(closeSteps(standing({})).map((s) => s.status)).toEqual([
      'next',
      'later',
      'later',
      'later',
      'later',
    ]);
  });
  it('after the export: confirm is next, earlier steps done', () => {
    expect(
      closeSteps(standing({ state: 'offboarding', step: 3, nextStep: 'confirm' })).map((s) => s.status),
    ).toEqual(['done', 'done', 'done', 'next', 'later']);
  });
  it('confirmed but the waiting period runs: delete waits', () => {
    expect(closeSteps(standing({ state: 'offboarding', step: 4, nextStep: null })).at(-1)?.status).toBe(
      'waiting',
    );
  });
  it('closed: every step done', () => {
    expect(
      closeSteps(standing({ state: 'deleted', step: 5, nextStep: null })).every((s) => s.status === 'done'),
    ).toBe(true);
  });
  it('confirm needs the SHA-256 the business admin sent; delete needs every gap ticked', () => {
    expect(checkCloseFields('confirm', { adminMembershipId: '', sha256: 'abc', accepted: [] }, [])).toEqual([
      { field: 'sha256', code: 'format' },
    ]);
    expect(
      checkCloseFields('confirm', { adminMembershipId: '', sha256: 'a'.repeat(64), accepted: [] }, []),
    ).toEqual([]);
    expect(
      checkCloseFields('delete', { adminMembershipId: '', sha256: '', accepted: ['files'] }, [
        'files',
        'messages',
      ]),
    ).toEqual([{ field: 'acceptNotExported', code: 'required' }]);
  });
});

describe('small field checks', () => {
  it('days of an extension are 1 to 365', () => {
    expect(checkDays('30')).toEqual([]);
    expect(checkDays('0')).toEqual([{ field: 'days', code: 'invalid' }]);
    expect(checkDays('366')).toEqual([{ field: 'days', code: 'invalid' }]);
  });
  it('a clinic phone is international; empty clears it', () => {
    expect(checkPhone('+971 4 555 0100')).toEqual([]);
    expect(checkPhone('')).toEqual([]);
    expect(checkPhone('045550100')).toEqual([{ field: 'phone', code: 'format' }]);
  });
  it('only the three acceptable refusals offer a choice, with the ids they named', () => {
    expect(acceptanceFor('given_up_still_connected', ['x'])).toEqual({ acceptLeftBehind: ['x'] });
    expect(acceptanceFor('entries_left_behind', [])).toEqual({ acceptEntriesLeft: true });
    expect(acceptanceFor('illegal_transition', ['x'])).toBeNull();
  });
});
