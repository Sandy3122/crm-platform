// M12-15: the sums of the API usage screen.
import { describe, expect, it } from 'vitest';
import {
  deprecatedDays,
  errorsByCode,
  isClientId,
  isWindow,
  orderClients,
  totalsOf,
} from './api-usage-rules';

const day = (
  d: string,
  requests: number,
  deprecated: number,
  errors: [string, number][] = [],
  replays = 0,
) => ({
  day: d,
  requests,
  idempotency_replays: replays,
  deprecated_calls: deprecated,
  errors: errors.map(([code, count]) => ({ code, count })),
});

const days = [
  day(
    '2026-12-23',
    100,
    2,
    [
      ['rate_limited', 3],
      ['forbidden', 1],
    ],
    4,
  ),
  day('2026-12-22', 50, 0, [['forbidden', 4]]),
  day('2026-12-21', 10, 5),
];

describe('the usage of one client', () => {
  it('adds up calls, repeats, retiring calls and failed calls over the days', () => {
    expect(totalsOf(days)).toEqual({ requests: 160, replays: 4, deprecated: 7, errors: 8 });
    expect(totalsOf([])).toEqual({ requests: 0, replays: 0, deprecated: 0, errors: 0 });
  });

  it('lists error codes by how often, then by code, so the order is steady', () => {
    expect(errorsByCode(days)).toEqual([
      { code: 'forbidden', count: 5 },
      { code: 'rate_limited', count: 3 },
    ]);
  });

  it('names the days that used a retiring part, newest first as the API sends them', () => {
    expect(deprecatedDays(days).map((d) => d.day)).toEqual(['2026-12-23', '2026-12-21']);
    expect(deprecatedDays([day('2026-12-20', 1, 0)])).toEqual([]);
  });

  it('shows active clients first, then by name', () => {
    const clients: Parameters<typeof orderClients>[0] = [
      { status: 'disabled', name: 'A', created_at: '2026-01-01' },
      { status: 'active', name: 'Z', created_at: '2026-01-01' },
      { status: 'active', name: 'B', created_at: '2026-01-01' },
    ];
    expect(orderClients(clients).map((c) => c.name)).toEqual(['B', 'Z', 'A']);
  });

  it('an id or a period in the address that is not valid is ignored', () => {
    expect(isClientId('0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee')).toBe(true);
    expect(isClientId('../x')).toBe(false);
    expect(isWindow(30)).toBe(true);
    expect(isWindow(31)).toBe(false);
  });
});
