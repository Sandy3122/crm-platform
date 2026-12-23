import { describe, expect, it } from 'vitest';
import { checkKey, clientRoles, keyState, personRoles, type Role } from './clients-rules';

const ec = { kty: 'EC', crv: 'P-256', x: 'aaaa', y: 'bbbb' };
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

describe('the pasted key', () => {
  it('accepts one public key', () => {
    expect(checkKey(JSON.stringify(ec))).toEqual({ ok: true, jwk: ec });
  });
  it.each(['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'])('refuses a key with the private member %s', (m) => {
    expect(checkKey(JSON.stringify({ ...ec, [m]: 'x' }))).toEqual({ ok: false, why: 'private' });
  });
  it('refuses empty text, text that is not one key, a list of keys and a key type it does not know', () => {
    expect(checkKey('  ')).toEqual({ ok: false, why: 'empty' });
    expect(checkKey('not json')).toEqual({ ok: false, why: 'json' });
    expect(checkKey('[1]')).toEqual({ ok: false, why: 'json' });
    expect(checkKey(JSON.stringify({ keys: [ec] }))).toEqual({ ok: false, why: 'list' });
    expect(checkKey(JSON.stringify({ kty: 'oct' }))).toEqual({ ok: false, why: 'type' });
  });
});

describe('the roles offered', () => {
  const all = [
    role('Doctor'),
    role('Reports', { client_allowed: true }),
    role('Partner program', { client_allowed: true, for_programs: true }),
  ];
  it('offers a client only the roles the API accepts, the program role first', () => {
    expect(clientRoles(all).map((r) => r.name)).toEqual(['Partner program', 'Reports']);
  });
  it('never offers the program role to a person', () => {
    expect(personRoles(all).map((r) => r.name)).toEqual(['Doctor', 'Reports']);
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
