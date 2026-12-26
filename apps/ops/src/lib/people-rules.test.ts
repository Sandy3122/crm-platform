import { describe, expect, it } from 'vitest';
import {
  activityQuery,
  badFilter,
  isExactAddress,
  isTicket,
  maskAddress,
  NO_FILTERS,
  normalTicket,
} from './people-rules';

describe('the exact address check', () => {
  it('takes a whole address in any case, with spaces around it', () => {
    expect(isExactAddress('  Front.Desk@Example.Test ')).toBe(true);
    expect(isExactAddress('a_b+c@sub.example.test')).toBe(true);
  });
  it('refuses a partial address, a domain alone, a wildcard or two @', () => {
    for (const v of [
      'front.desk',
      'front.desk@',
      '@example.test',
      '*@example.test',
      'fr%@example.test',
      'a@b',
      'a@@b.test',
      'a b@c.test',
      'a@b..test',
    ])
      expect(isExactAddress(v), v).toBe(false);
  });
});

describe('the ticket check', () => {
  it('takes OPS-1234 in any case and sends capitals', () => {
    expect(isTicket('ops-1234')).toBe(true);
    expect(normalTicket(' ops-1234 ')).toBe('OPS-1234');
    expect(isTicket('1234')).toBe(false);
    expect(isTicket('OPS 12')).toBe(false);
  });
});

describe('the activity filters', () => {
  it('builds the query from the filled filters only, with the page cursor', () => {
    expect(activityQuery(NO_FILTERS)).toBe('');
    expect(
      activityQuery(
        { ...NO_FILTERS, action: 'staff.read', from: '2026-12-01', to: '2026-12-26' },
        { cursor: 'abc', limit: 50 },
      ),
    ).toBe('?action=staff.read&from=2026-12-01&to=2026-12-26&cursor=abc&limit=50');
  });
  it('names the first bad filter: a business that is not an id, a range that ends before it starts', () => {
    expect(badFilter(NO_FILTERS)).toBeNull();
    expect(badFilter({ ...NO_FILTERS, businessId: 'Acme' })).toBe('businessId');
    expect(badFilter({ ...NO_FILTERS, action: 'DROP TABLE' })).toBe('action');
    expect(badFilter({ ...NO_FILTERS, from: '2026-12-26', to: '2026-12-01' })).toBe('to');
  });
});

describe('the masked echo of a typed address', () => {
  it('keeps the first letter and the domain only, and nothing for a partial address', () => {
    expect(maskAddress('  Front.Desk@People.Example ')).toBe('f\u2022\u2022\u2022@people.example');
    expect(maskAddress('front.desk')).toBe('');
  });
});
