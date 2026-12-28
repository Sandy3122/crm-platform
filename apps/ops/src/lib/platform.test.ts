// The Platform pages' input rules (M17-20, M17-21): what is refused before a request, and when a run is offered.
import { describe, expect, it } from 'vitest';
import {
  checkReason,
  isWholeAddress,
  parseSignupLimit,
  previewKey,
  reasonBody,
  switchAction,
  totalsOf,
} from './platform.ts';

describe('reason and ticket', () => {
  it('a reason is always needed; a ticket when the action says so, in the ABC-123 form', () => {
    expect(checkReason({ reason: '', ticket: '' }, false)).toEqual({ reason: 'required' });
    expect(checkReason({ reason: 'incident', ticket: '' }, false)).toEqual({});
    expect(checkReason({ reason: 'incident', ticket: '' }, true)).toEqual({ ticket: 'required' });
    expect(checkReason({ reason: 'incident', ticket: 'sup 12' }, false)).toEqual({ ticket: 'format' });
    expect(checkReason({ reason: 'incident', ticket: ' SUP-12 ' }, true)).toEqual({});
    expect(reasonBody({ reason: 'incident', ticket: ' ' })).toEqual({ reason: 'incident' });
    expect(reasonBody({ reason: 'incident', ticket: 'SUP-12' })).toEqual({
      reason: 'incident',
      ticket: 'SUP-12',
    });
  });
});

describe('the e-mail lookup takes one whole address', () => {
  it('refuses a part of an address', () => {
    for (const ok of ['someone@example.test', ' Someone@Example.Test '])
      expect(isWholeAddress(ok), ok).toBe(true);
    for (const bad of [
      'someone',
      '@example.test',
      'someone@',
      'someone@example',
      'a@b@example.test',
      'a b@example.test',
    ])
      expect(isWholeAddress(bad), bad).toBe(false);
  });
});

describe('page values', () => {
  it('the sign-up limit is a whole number from 0 to 100000', () => {
    expect(parseSignupLimit('0')).toBe(0);
    expect(parseSignupLimit(' 250 ')).toBe(250);
    expect(parseSignupLimit('100001')).toBeNull();
    expect(parseSignupLimit('-1')).toBeNull();
    expect(parseSignupLimit('2.5')).toBeNull();
  });

  it('a switch stopped for every business is not resumed from one business', () => {
    expect(switchAction('running')).toBe('stop');
    expect(switchAction('stopped_business')).toBe('resume');
    expect(switchAction('stopped_platform')).toBeNull();
    expect(switchAction('none')).toBeNull();
  });

  it('a run needs a preview of the same inputs; totals add the counts and the failures', () => {
    expect(previewKey('renew-feed', { businessId: 'a ' })).toBe(
      previewKey('renew-feed', { businessId: 'a' }),
    );
    expect(previewKey('renew-feed', { businessId: 'a' })).not.toBe(
      previewKey('renew-feed', { businessId: 'b' }),
    );
    expect(
      totalsOf([
        { businessId: 'x', created: 2, failed: false },
        { businessId: 'y', created: 1, failed: true },
      ]),
    ).toEqual({ businesses: 2, failed: 1, sums: { created: 3 } });
  });
});
