// M10-11 (milestone review HIGH-2): the Team role editor must keep every scope exactly as the API holds it. Before the
// fix a treating-doctor assignment was read as "Whole workspace" and saved back as tenant-wide, widening a Doctor's
// clinical access to every patient. Synthetic ids only.
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/errors';
import {
  followUpRows,
  NO_PLACE,
  newRow,
  placeOf,
  rolesProblem,
  rowsOf,
  TENANT,
  TREATING,
  toAssignments,
} from './team-rules';

const DOCTOR = '00000000-0000-4000-8000-000000000001';
const FRONT = '00000000-0000-4000-8000-000000000002';
const MARINA = '00000000-0000-4000-8000-000000000003';

const tenant = { role_id: FRONT, role_name: 'Front desk', scope_type: 'tenant' as const, location_id: null };
const location = {
  role_id: FRONT,
  role_name: 'Front desk',
  scope_type: 'location' as const,
  location_id: MARINA,
};
const treating = {
  role_id: DOCTOR,
  role_name: 'Doctor',
  scope_type: 'treating_doctor' as const,
  location_id: null,
};

describe('Team role editor rules (M10-11)', () => {
  it('a save without changes sends every scope back exactly as it was read', () => {
    const rows = rowsOf({ role_assignments: [tenant, location, treating] });
    expect(rows).not.toBeNull();
    expect(toAssignments(rows ?? [])).toEqual({
      body: [
        { role_id: FRONT, scope_type: 'tenant' },
        { role_id: FRONT, scope_type: 'location', location_id: MARINA },
        { role_id: DOCTOR, scope_type: 'treating_doctor' },
      ],
    });
  });

  it('a treating-doctor row is never read as the whole workspace', () => {
    const [row] = rowsOf({ role_assignments: [treating] }) ?? [];
    expect(row?.where).toBe('treating_doctor');
    expect(toAssignments(row ? [row] : [])).toEqual({
      body: [{ role_id: DOCTOR, scope_type: 'treating_doctor' }],
    });
  });

  it('one role whole-workspace and as treating doctor is not a duplicate; the same place twice is', () => {
    const rows = rowsOf({ role_assignments: [{ ...treating, scope_type: 'tenant' }, treating] }) ?? [];
    expect('body' in toAssignments(rows)).toBe(true);
    const twice = [...rows, { uid: 'new-1', role: DOCTOR, where: 'treating_doctor' }];
    expect(toAssignments(twice)).toEqual({ problem: 'twice' });
  });

  it('a scope it cannot read safely fails closed instead of guessing the whole workspace', () => {
    const odd = { ...tenant, scope_type: 'location' as const, location_id: null };
    expect(rowsOf({ role_assignments: [location, odd] })).toBeNull();
    const unknown = { ...tenant, scope_type: 'region' } as unknown as typeof tenant;
    expect(rowsOf({ role_assignments: [unknown] })).toBeNull();
  });

  it('the list and the editor name the place the same way, and never call an unknown scope the whole workspace', () => {
    expect(placeOf(tenant)).toEqual({ kind: 'tenant' });
    expect(placeOf(location)).toEqual({ kind: 'location', id: MARINA });
    expect(placeOf(treating)).toEqual({ kind: 'treating' });
    expect(placeOf({ ...tenant, scope_type: 'location', location_id: null })).toEqual({ kind: 'other' });
    expect(placeOf({ ...tenant, scope_type: 'region' } as unknown as typeof tenant)).toEqual({
      kind: 'other',
    });
  });
});

// M10-13b (owner decision Q2, 2026-12-21): a NEW role row has no place. The invite form and the role editor share one
// rule, so neither can save a row the admin did not place: "whole workspace" as a silent default would widen access
// (a Doctor given every patient instead of the patients they treat). CONTRACT, all exported from ./team-rules:
//   NO_PLACE = ''                       the `where` of a row the admin has not placed yet
//   newRow(uid): AssignmentRow          { uid, role: '', where: NO_PLACE }  (what "Add a role" appends)
//   toAssignments(rows)                 a row with a role but no place -> { problem: 'place', uid: <that row's uid> }
//                                       (checked per row in order: no role -> 'pick' first, then no place -> 'place')
// A missing place is never turned into a tenant, treating_doctor or location assignment.
describe('A new role row has no place, and no row without one is saved (M10-13b)', () => {
  const ROLE = DOCTOR;

  it('a new row has no place and no role', () => {
    expect(newRow('new-1')).toEqual({ uid: 'new-1', role: '', where: '' });
    expect(NO_PLACE).toBe('');
    expect(NO_PLACE).not.toBe(TENANT);
    expect(NO_PLACE).not.toBe(TREATING);
  });

  it('a row with a role but no place blocks the save and names that row', () => {
    const rows = [
      { uid: 'saved-0', role: FRONT, where: TENANT },
      { ...newRow('new-7'), role: ROLE },
    ];
    expect(toAssignments(rows)).toEqual({ problem: 'place', uid: 'new-7' });
  });

  it('a missing place is never sent as tenant-wide, treating-doctor or a Location', () => {
    for (const where of ['', NO_PLACE]) {
      const made = toAssignments([{ uid: 'new-1', role: ROLE, where }]);
      expect('body' in made).toBe(false);
      expect(JSON.stringify(made)).not.toContain('tenant');
      expect(JSON.stringify(made)).not.toContain('location_id');
    }
  });

  it('the same row with a place chosen saves: the rule refuses only the missing place', () => {
    for (const where of [TENANT, TREATING, MARINA]) {
      const made = toAssignments([{ uid: 'new-1', role: ROLE, where }]);
      expect('body' in made, `place ${where}`).toBe(true);
    }
    expect(toAssignments([{ uid: 'new-1', role: ROLE, where: TREATING }])).toEqual({
      body: [{ role_id: ROLE, scope_type: 'treating_doctor' }],
    });
  });

  it('one placed row does not hide an unplaced second row, and a row with no role is still asked for a role first', () => {
    const placed = { uid: 'new-1', role: FRONT, where: TENANT };
    expect(toAssignments([placed, { ...newRow('new-2'), role: ROLE }])).toEqual({
      problem: 'place',
      uid: 'new-2',
    });
    expect(toAssignments([newRow('new-3')])).toEqual({ problem: 'pick' });
  });

  it('rows read from a saved member always have a place, so an untouched save is not blocked', () => {
    const rows = rowsOf({ role_assignments: [tenant, location, treating] }) ?? [];
    expect(rows.every((r) => r.where !== NO_PLACE)).toBe(true);
    expect('body' in toAssignments(rows)).toBe(true);
  });
});

// M10-13b fix round 1 (isolation MEDIUM). After an invite whose roles save failed (network error or 412) the follow-up
// role editor must not offer the typed rows as if they were the member's roles: when the freshly read member already
// holds roles (an existing person, or another admin's save landed), the editor starts from those REAL roles and says so.
// CONTRACT, exported from ./team-rules:
//   followUpRows(memberRows: AssignmentRow[] | null, typedRows: AssignmentRow[])
//     -> { rows: AssignmentRow[] | null, notice: 'existing' | null }
//   memberRows is rowsOf(freshMember): null = a scope the screen cannot read (fail closed: rows null, notice 'existing').
//   non-empty memberRows -> { rows: memberRows, notice: 'existing' }; empty -> { rows: typedRows, notice: null }.
describe('the editor after an invite whose roles did not save (M10-13b)', () => {
  const real = [{ uid: 'saved-0', role: FRONT, where: MARINA }];
  const typed = [{ uid: 'new-1', role: DOCTOR, where: TENANT }];

  it('a member who already holds roles gets their real roles and the notice, never the typed rows', () => {
    expect(followUpRows(real, typed)).toEqual({ rows: real, notice: 'existing' });
  });

  it('a member with no roles gets the typed rows and no notice', () => {
    expect(followUpRows([], typed)).toEqual({ rows: typed, notice: null });
  });

  it('a member whose roles cannot be read is never given the typed rows (fail closed)', () => {
    expect(followUpRows(null, typed)).toEqual({ rows: null, notice: 'existing' });
  });
});

// M10-13b fix round 1 (UI LOW). A roles list that failed to load for any reason but 403 is not "you have no
// permission": CONTRACT rolesProblem(error: unknown): 'forbidden' | 'error' from ./team-rules; only an ApiError with
// status 403 is 'forbidden'; a 500, a 401-like or other status, a network TypeError or a non-error is 'error'.
describe('why the roles list did not load (M10-13b)', () => {
  const api = (status: number) => new ApiError({ status, code: status === 403 ? 'forbidden' : 'internal' });

  it('403 is no permission; 500, other statuses and network failures are a load error', () => {
    expect(rolesProblem(api(403))).toBe('forbidden');
    expect(rolesProblem(api(500))).toBe('error');
    expect(rolesProblem(api(404))).toBe('error');
    expect(rolesProblem(new TypeError('Failed to fetch'))).toBe('error');
    expect(rolesProblem(undefined)).toBe('error');
  });
});
