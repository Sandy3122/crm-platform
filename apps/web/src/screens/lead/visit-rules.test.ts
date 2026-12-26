import { describe, expect, it } from 'vitest';
import { hasUnnamedValue, otherValues, touchesToShow, usualValue } from './visit-rules';

const touch = (at: string, values: { name: string; label: string | null; value: string }[] = []) => ({
  at,
  page: '/landing',
  referrer: null,
  values,
});

describe('the lead page visit rules', () => {
  it('draws nothing when there was no visit', () => {
    expect(touchesToShow(null, null)).toEqual([]);
  });

  it('draws one visit once, and a returning visit as first and latest', () => {
    const a = touch('2026-12-01T10:00:00Z');
    const b = touch('2026-12-05T10:00:00Z');
    expect(touchesToShow(a, a).map((x) => x.kind)).toEqual(['only']);
    expect(touchesToShow(a, b).map((x) => x.kind)).toEqual(['first', 'latest']);
    expect(touchesToShow(null, b).map((x) => x.kind)).toEqual(['latest_only']);
  });

  it('keeps the five usual names apart from the other kept values', () => {
    const values = [
      { name: 'utm_source', label: null, value: 'newsletter' },
      { name: 'utm_medium', label: null, value: '' },
      { name: 'promo', label: 'Promotion', value: 'spring' },
    ];
    expect(usualValue(values, 'utm_source')).toBe('newsletter');
    expect(usualValue(values, 'utm_medium')).toBeUndefined();
    expect(otherValues(values).map((v) => v.name)).toEqual(['promo']);
  });

  it('points to the meaning page only when a kept value has no label', () => {
    const named = [{ name: 'promo', label: 'Promotion', value: 'spring' }];
    const bare = [{ name: 'ref', label: null, value: 'friend' }];
    expect(hasUnnamedValue(named)).toBe(false);
    expect(hasUnnamedValue([...named, ...bare])).toBe(true);
    // the five usual names are drawn on their own and never ask for a label
    expect(hasUnnamedValue([{ name: 'utm_source', label: null, value: 'x' }])).toBe(false);
  });
});
