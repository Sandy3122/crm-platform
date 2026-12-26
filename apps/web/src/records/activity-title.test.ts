// Activity naming (M1-18b review): a task without a title is named by its type in words, never by the raw code.
import { describe, expect, it } from 'vitest';
import { activityTitle, noticeAdvice, noticeTitle, typeLabel } from './activity-title';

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
  it('a notice code as the title is said in words, never as the code', () => {
    const t1 = activityTitle({ title: 'automation.setups_not_started', type_code: 'admin_alert' });
    expect(t1).toMatch(/^An automation did not start one of its Setups/);
    expect(t1).not.toContain('automation.');
    const visits = activityTitle({ title: 'automation.new_visits_not_started', type_code: 'admin_alert' });
    expect(visits).toMatch(/^An automation did not run its other steps for bookings/);
    expect(noticeAdvice('automation.new_visits_not_started', 'admin_alert')).not.toContain('run history');
    // a code nobody wrote a sentence for is an honest "look here", not the code
    expect(noticeTitle('automation.some_new_code')).toBe('An automation needs your attention.');
    expect(noticeAdvice('automation.some_new_code', 'admin_alert')).toBe('Open Automations to see why.');
    // a title a person typed is theirs, also when it has a dot in it
    expect(noticeTitle('Call the customer')).toBeNull();
    expect(activityTitle({ title: 'e.g', type_code: 'call_back' })).toBe('e.g');
  });
});
