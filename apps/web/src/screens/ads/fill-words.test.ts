import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/errors';
import {
  countHeadline,
  fieldLine,
  fillButton,
  notOfferedWords,
  startRefusal,
  waitingCount,
  willNot,
} from './fill-words';

describe('fill words', () => {
  it('says the count with the business\'s own record word, and "at least" when the check stopped early', () => {
    expect(countHeadline(1, true)).toBe('1 lead would get a value.');
    expect(countHeadline(2400, true)).toBe('2,400 leads would get values.');
    expect(countHeadline(2400, false)).toBe('At least 2,400 leads would get values.');
    expect(waitingCount(1)).toBe('1 lead');
  });
  it('says what will not change: set values, the source, held leads, messages', () => {
    const lines = willNot().join(' ');
    for (const part of [
      'already has a value is never changed',
      'source',
      'retention hold',
      'No message is sent',
    ])
      expect(lines).toContain(part);
  });
  it('keeps a field that is gone as a count, never as a code or an id', () => {
    expect(fieldLine('Product', 3)).toContain('Product');
    expect(fieldLine(null, 3)).toBe('A field that is no longer available: 3');
  });
  it('names the right in plain words, and tells a stale count apart', () => {
    expect(notOfferedWords()).toContain('every location');
    expect(startRefusal(new ApiError({ status: 409, code: 'preview_stale' }))).toContain('Count again');
    expect(startRefusal(new ApiError({ status: 403, code: 'forbidden' }))).toBeNull();
    expect(startRefusal(new ApiError({ status: 500, code: 'x' }))).toBeNull();
  });
  it('shows the running state on the button', () => {
    expect(fillButton(true)).toContain('Filling');
    expect(fillButton(false)).toBe('Fill older leads');
  });
});
