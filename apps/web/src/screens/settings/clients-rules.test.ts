import { describe, expect, it } from 'vitest';
import { keyState, personRoles, type Role } from './clients-rules';

const role = (name: string, over: Partial<Role> = {}): Role => ({
  id: name,
  name,
  permissions: [],
  member_count: 0,
  is_system: false,
  for_programs: false,
  client_allowed: false,
  ...over,
});

describe('the roles offered', () => {
  const all = [
    role('Doctor'),
    role('Reports', { client_allowed: true }),
    role('Partner program', { client_allowed: true, for_programs: true }),
  ];
  it('never offers the program role to a person, unless the person holds it already (so it can be taken off)', () => {
    expect(personRoles(all).map((r) => r.name)).toEqual(['Doctor', 'Reports']);
    expect(personRoles(all, ['Partner program']).map((r) => r.name)).toEqual([
      'Doctor',
      'Reports',
      'Partner program',
    ]);
  });
});

describe('the key state', () => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  const one = { public_key_thumbprint: 'a', previous_key_thumbprint: null, previous_key_expires_at: null };
  it('is one key, an overlap while the old key still works, and none without a key', () => {
    expect(keyState(one, now)).toBe('one');
    expect(keyState({ ...one, public_key_thumbprint: null }, now)).toBe('none');
    const old = { ...one, previous_key_thumbprint: 'b' };
    expect(keyState({ ...old, previous_key_expires_at: '2030-01-02T00:00:00Z' }, now)).toBe('overlap');
    expect(keyState({ ...old, previous_key_expires_at: '2029-12-31T00:00:00Z' }, now)).toBe('one');
  });
});
