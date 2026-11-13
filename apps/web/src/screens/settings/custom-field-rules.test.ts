import { describe, expect, it } from 'vitest';
import { checkFieldKey, checkOptions, optionLines, suggestFieldKey } from './custom-field-rules';

describe('custom field form rules', () => {
  it('accepts the API key pattern (up to 40) and nothing else', () => {
    expect(checkFieldKey('allergy_note')).toBeNull();
    expect(checkFieldKey('')).toBe('required');
    expect(checkFieldKey('Allergy')).toBe('pattern');
    expect(checkFieldKey('1st')).toBe('pattern');
    expect(checkFieldKey('a'.repeat(41))).toBe('pattern');
    expect(checkFieldKey('a'.repeat(40))).toBeNull();
  });

  it('suggests a code from a label, starting with a letter, at most 40', () => {
    expect(suggestFieldKey('  Preferred   language ')).toBe('preferred_language');
    expect(suggestFieldKey('Café #1')).toBe('cafe_1');
    expect(suggestFieldKey('2nd visit')).toBe('n_2nd_visit');
    expect(suggestFieldKey('x'.repeat(60)).length).toBe(40);
    expect(suggestFieldKey('???')).toBe('');
  });

  it('reads choices one per line and checks them', () => {
    expect(optionLines(' Yes \n\n No\r\n')).toEqual(['Yes', 'No']);
    expect(checkOptions([], [], true)).toBe('none');
    expect(checkOptions(['A', 'a'])).toBe('twice');
    expect(checkOptions(['B'], ['b'])).toBe('twice');
    expect(checkOptions(['x'.repeat(121)])).toBe('tooLong');
    expect(checkOptions(Array.from({ length: 101 }, (_, i) => `o${i}`))).toBe('tooMany');
    expect(checkOptions(['A', 'B'], ['C'])).toBeNull();
  });
});
