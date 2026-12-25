import { describe, expect, it } from 'vitest';
import {
  check,
  emptyValues,
  mergeReloaded,
  moved,
  patchOf,
  patternProblem,
  type Values,
} from './meaning-rules';

describe('moving a row', () => {
  const ids = ['a', 'b', 'c'];
  it('swaps with the neighbour and leaves the others where they are', () => {
    expect(moved(ids, 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(moved(ids, 'b', 1)).toEqual(['a', 'c', 'b']);
  });
  it('cannot move past an end, or move a row that is not there', () => {
    expect(moved(ids, 'a', -1)).toBeNull();
    expect(moved(ids, 'c', 1)).toBeNull();
    expect(moved(ids, 'z', 1)).toBeNull();
  });
  it('does not change the list it was given', () => {
    moved(ids, 'a', 1);
    expect(ids).toEqual(['a', 'b', 'c']);
  });
});

describe('the text of a pattern', () => {
  it('needs something, and at most 500 characters', () => {
    expect(patternProblem('   ')).toBe('required');
    expect(patternProblem('gimplant')).toBeNull();
    expect(patternProblem('x'.repeat(500))).toBeNull();
    expect(patternProblem('x'.repeat(501))).toBe('long');
  });
});

describe('a meaning', () => {
  const full: Values = {
    ...emptyValues('map'),
    urlName: 'utm_campaign',
    pattern: 'gimplant',
    fieldId: 'f1',
    optionId: 'o1',
  };
  it('needs a URL value, a text, a field and then an option', () => {
    expect(check('map', emptyValues('map'))).toEqual({
      url_name: 'required',
      pattern: 'required',
      field_id: 'required',
    });
    expect(check('map', { ...full, optionId: '' })).toEqual({ option_id: 'required' });
    expect(check('map', full)).toEqual({});
  });
  it('sends only what changed, and nothing when nothing did', () => {
    expect(patchOf('map', full, full)).toBeNull();
    expect(patchOf('map', { ...full, pattern: ' spring ', caseSensitive: true }, full)).toEqual({
      pattern: 'spring',
      case_sensitive: true,
    });
    expect(patchOf('map', { ...full, fieldId: 'f2', optionId: 'o9' }, full)).toEqual({
      field_id: 'f2',
      option_id: 'o9',
    });
  });
});

describe('a source rule', () => {
  const rule: Values = {
    ...emptyValues('rule'),
    urlName: 'utm_source',
    pattern: 'google',
    category: 'google_ads',
  };
  it('needs a text unless it only asks whether the value is there, and a source', () => {
    expect(check('rule', { ...rule, pattern: '' })).toEqual({ pattern: 'required' });
    expect(check('rule', { ...rule, match: 'present', pattern: '' })).toEqual({});
    expect(check('rule', emptyValues('rule'))).toEqual({
      url_name: 'required',
      pattern: 'required',
      category: 'required',
    });
  });
  it('lets a click id be asked only whether it is there', () => {
    expect(check('rule', { ...rule, urlName: 'gclid' }, true)).toEqual({ match: 'present_only' });
    expect(check('rule', { ...rule, urlName: 'gclid', match: 'present' }, true)).toEqual({});
  });
  it('sends a null pattern exactly when the match is "is there"', () => {
    expect(patchOf('rule', rule, rule)).toBeNull();
    expect(patchOf('rule', { ...rule, match: 'present' }, rule)).toEqual({ match: 'present', pattern: null });
    const present = { ...rule, match: 'present' as const, pattern: '' };
    expect(patchOf('rule', { ...present, pattern: 'left over' }, present)).toBeNull();
    expect(patchOf('rule', rule, present)).toEqual({ match: 'exact', pattern: 'google' });
    expect(patchOf('rule', { ...rule, category: 'website' }, rule)).toEqual({ category: 'website' });
  });
});

describe('after a 412 and Reload', () => {
  const base: Values = {
    ...emptyValues('map'),
    urlName: 'utm_campaign',
    pattern: 'old',
    fieldId: 'f1',
    optionId: 'o1',
  };
  it('keeps what was typed and takes the newest value for what was not touched', () => {
    const latest = { ...base, optionId: 'o2', caseSensitive: true };
    const typed = { ...base, pattern: 'typed' };
    expect(mergeReloaded(typed, base, latest)).toEqual({ ...latest, pattern: 'typed' });
    // so the next save holds only what the person typed
    expect(patchOf('map', mergeReloaded(typed, base, latest), latest)).toEqual({ pattern: 'typed' });
  });
  it('keeps a changed field together with its cleared option, not the newest option of the old field', () => {
    const latest = { ...base, optionId: 'o2' };
    const typed = { ...base, fieldId: 'f9', optionId: '' };
    expect(mergeReloaded(typed, base, latest)).toMatchObject({ fieldId: 'f9', optionId: '' });
  });
  it('takes the option with the field when the colleague changed the field and this person did not', () => {
    const latest = { ...base, fieldId: 'f2', optionId: 'o7' };
    // this person picked another option of the OLD field: it does not fit the new field
    const typed = { ...base, optionId: 'o2' };
    expect(mergeReloaded(typed, base, latest)).toMatchObject({ fieldId: 'f2', optionId: 'o7' });
  });
  it('treats spaces around the text as no change', () => {
    expect(mergeReloaded({ ...base, pattern: ' old ' }, base, { ...base, pattern: 'newer' }).pattern).toBe(
      'newer',
    );
  });
});
