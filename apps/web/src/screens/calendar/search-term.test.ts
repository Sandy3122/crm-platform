// M3-01: what typed text becomes in the Contact search. Plain node: no browser, no request.
import { describe, expect, it } from 'vitest';
import { classify } from './search-term';

describe('classify', () => {
  it('nothing, or only spaces, is empty', () => {
    expect(classify('')).toEqual({ kind: 'empty' });
    expect(classify('   ')).toEqual({ kind: 'empty' });
  });

  it('one character of a name is too short; two are a name search', () => {
    expect(classify('a')).toEqual({ kind: 'short', of: 'name' });
    expect(classify(' a ')).toEqual({ kind: 'short', of: 'name' });
    expect(classify('Te')).toEqual({ kind: 'term', term: { kind: 'name', value: 'Te' } });
  });

  it('a letter makes it a name, even with digits, and spaces are folded', () => {
    expect(classify('  Test   Contact 7 ')).toEqual({
      kind: 'term',
      term: { kind: 'name', value: 'Test Contact 7' },
    });
    expect(classify('Zoë')).toEqual({ kind: 'term', term: { kind: 'name', value: 'Zoë' } });
    expect(classify('محمد')).toEqual({ kind: 'term', term: { kind: 'name', value: 'محمد' } });
  });

  it('digits are a phone search from 6 digits; spaces, dashes and brackets do not count', () => {
    expect(classify('12345')).toEqual({ kind: 'short', of: 'phone' });
    expect(classify('+971 5')).toEqual({ kind: 'short', of: 'phone' });
    expect(classify('123456')).toEqual({ kind: 'term', term: { kind: 'phone', value: '123456' } });
    expect(classify('(555) 010-0199')).toEqual({
      kind: 'term',
      term: { kind: 'phone', value: '5550100199' },
    });
  });

  it('a leading + is kept; a very long run is cut to its trailing digits (no +, the API matches the tail)', () => {
    expect(classify('+971 50 555 0100')).toEqual({
      kind: 'term',
      term: { kind: 'phone', value: '+971505550100' },
    });
    const long = classify(`+${'1234567890'.repeat(3)}`);
    expect(long).toEqual({ kind: 'term', term: { kind: 'phone', value: '12345678901234567890' } });
  });

  it('text with no letter and no digit is too short for a phone', () => {
    expect(classify('+ - ()')).toEqual({ kind: 'short', of: 'phone' });
  });
});
