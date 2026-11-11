// Activity naming (M1-18b review): a task without a title is named by its type in words, never by the raw code.
import { describe, expect, it } from 'vitest';
import { activityTitle, typeLabel } from './activity-title';

describe('activityTitle', () => {
  it('uses the title when there is one', () => {
    expect(activityTitle({ title: 'Test activity 1', type_code: 'call_back' })).toBe('Test activity 1');
  });
  it('a null or empty title falls back to the type in words', () => {
    expect(activityTitle({ title: null, type_code: 'call_back' })).toBe('Call back');
    expect(activityTitle({ title: '', type_code: 'send_quote' })).toBe('Send quote');
  });
  it('typeLabel never shows underscores', () => {
    expect(typeLabel({ type_code: 'follow_up_call' })).toBe('Follow up call');
  });
});
