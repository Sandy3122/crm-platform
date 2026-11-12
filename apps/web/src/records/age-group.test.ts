import { i18n } from '@lingui/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { ageGroupText, minorBadge } from './age-group';

beforeAll(() => {
  i18n.load('en', {});
  i18n.activate('en');
});

describe('ageGroupText', () => {
  it('says Minor with the age of the Location, or Adult', () => {
    expect(ageGroupText(true, 21)).toBe('Minor (under 21)');
    expect(ageGroupText(true, 18)).toBe('Minor (under 18)');
    expect(ageGroupText(false, 18)).toBe('Adult');
  });
  it('says Minor alone when the Location age is not known', () => {
    expect(ageGroupText(true, undefined)).toBe('Minor');
  });
  it('unknown next to a date of birth says Not known; with no date of birth it stays Not recorded', () => {
    expect(ageGroupText(null, undefined, true)).toBe('Not known');
    expect(ageGroupText(null, undefined, false)).toBeNull();
  });
  it('the header badge is for a minor only', () => {
    expect(minorBadge(true)).toEqual({ label: 'Minor', variant: 'warning' });
    expect(minorBadge(false)).toBeUndefined();
    expect(minorBadge(null)).toBeUndefined();
    expect(minorBadge(undefined)).toBeUndefined();
  });
  it('omitted stays omitted (no line) and unknown stays null (Not recorded), never adult', () => {
    expect(ageGroupText(undefined, 21)).toBeUndefined();
    expect(ageGroupText(null, 21)).toBeNull();
  });
});
