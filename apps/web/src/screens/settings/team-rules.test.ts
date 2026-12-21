// M10-11 (milestone review HIGH-2): the Team role editor must keep every scope exactly as the API holds it. Before the
// fix a treating-doctor assignment was read as "Whole workspace" and saved back as tenant-wide, widening a Doctor's
// clinical access to every patient. Synthetic ids only.
import { describe, expect, it } from 'vitest';
import { placeOf, rowsOf, toAssignments } from './team-rules';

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
