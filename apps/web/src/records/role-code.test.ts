// M1-18c2: the role of a Company link is a short CODE (^[a-z][a-z0-9_.:-]{0,63}$), typed as words. Plain node.
import { describe, expect, it } from 'vitest';
import { roleCode } from './role-code';

describe('roleCode', () => {
  it('turns words into a code', () => {
    expect(roleCode('Billing contact')).toEqual({ ok: true, code: 'billing_contact' });
    expect(roleCode('  front   desk ')).toEqual({ ok: true, code: 'front_desk' });
    expect(roleCode('owner')).toEqual({ ok: true, code: 'owner' });
  });
  it('nothing typed is no role (the field is optional)', () => {
    expect(roleCode('')).toEqual({ ok: true, code: null });
    expect(roleCode('   ')).toEqual({ ok: true, code: null });
  });
  it('refuses what the API would: a leading digit, other characters, more than 64', () => {
    expect(roleCode('1st contact')).toEqual({ ok: false, reason: 'shape' });
    expect(roleCode('billing/contact')).toEqual({ ok: false, reason: 'shape' });
    expect(roleCode('a'.repeat(64))).toEqual({ ok: true, code: 'a'.repeat(64) });
    expect(roleCode('a'.repeat(65))).toEqual({ ok: false, reason: 'long' });
  });
  it('keeps the characters the pattern allows', () => {
    expect(roleCode('a.b:c-d')).toEqual({ ok: true, code: 'a.b:c-d' });
  });
});
