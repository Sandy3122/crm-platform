import { describe, expect, it } from 'vitest';
import { activeFirst, checkKey, checkLabel, etagOfVersion, suggestKey } from './choice-rules';

describe('choice rules (Settings managed lists)', () => {
  it('accepts the API key pattern and refuses everything else', () => {
    expect(checkKey('first_visit')).toBeNull();
    expect(checkKey('a')).toBeNull();
    expect(checkKey('')).toBe('required');
    expect(checkKey('Booked')).toBe('pattern');
    expect(checkKey('1st')).toBe('pattern');
    expect(checkKey('first visit')).toBe('pattern');
    expect(checkKey('a'.repeat(65))).toBe('pattern');
    expect(checkKey('a'.repeat(64))).toBeNull();
  });

  it('checks the label length on the trimmed text', () => {
    expect(checkLabel('  ')).toBe('required');
    expect(checkLabel('Booked')).toBeNull();
    expect(checkLabel('x'.repeat(100))).toBeNull();
    expect(checkLabel('x'.repeat(101))).toBe('tooLong');
  });

  it('suggests a valid key from a label', () => {
    expect(suggestKey('Consultation booked')).toBe('consultation_booked');
    expect(suggestKey('  Café – première visite! ')).toBe('cafe_premiere_visite');
    expect(suggestKey('2nd call')).toBe('n_2nd_call');
    expect(suggestKey('!!!')).toBe('');
    for (const label of ['Consultation booked', '2nd call', 'x'.repeat(200)]) {
      expect(checkKey(suggestKey(label))).toBeNull();
    }
  });

  it('lists active items first and keeps the API order inside each group', () => {
    const rows = [
      { id: '1', retired_at: '2026-01-01T00:00:00Z' },
      { id: '2', retired_at: null },
      { id: '3', retired_at: null },
      { id: '4', retired_at: '2026-02-01T00:00:00Z' },
    ];
    expect(activeFirst(rows).map((r) => r.id)).toEqual(['2', '3', '1', '4']);
  });

  it('quotes a version as a strong ETag', () => {
    expect(etagOfVersion(7)).toBe('"7"');
  });
});
