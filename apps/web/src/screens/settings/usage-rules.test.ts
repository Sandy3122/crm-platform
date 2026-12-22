import { describe, expect, it } from 'vitest';
import {
  countOver,
  meterBounds,
  meterState,
  nextPeriod,
  percentUsed,
  splitLimits,
  type UsageLimit,
  usedOf,
} from './usage-rules';

const NOW = Date.parse('2030-03-15T10:00:00.000Z');
const state = (used: number, limit: number, graceEndsAt?: string | null) =>
  meterState({ used, limit, graceEndsAt, now: NOW });

describe('meter state', () => {
  it('is ok below 80%, then 80, 95 and over at the thresholds', () => {
    expect(state(0, 2000)).toBe('ok');
    expect(state(1599, 2000)).toBe('ok');
    expect(state(1600, 2000)).toBe('at80');
    expect(state(1899, 2000)).toBe('at80');
    expect(state(1900, 2000)).toBe('at95');
    expect(state(1999, 2000)).toBe('at95');
    expect(state(2000, 2000)).toBe('over');
    expect(state(2600, 2000)).toBe('over');
  });

  it('stays over while the grace runs, and says grace_ended once its end has passed', () => {
    expect(state(2000, 2000, '2030-03-20T00:00:00.000Z')).toBe('over');
    expect(state(2000, 2000, '2030-03-15T10:00:00.000Z')).toBe('grace_ended');
    expect(state(2100, 2000, '2030-03-10T00:00:00.000Z')).toBe('grace_ended');
    expect(state(2100, 2000, null)).toBe('over');
    expect(state(2100, 2000, 'not a date')).toBe('over');
  });

  it('a grace date does not matter while the use is under the limit', () => {
    expect(state(100, 2000, '2030-03-01T00:00:00.000Z')).toBe('ok');
  });

  it('a cap that is exactly full is a warning; only more than the limit is over', () => {
    const cap = (used: number) => meterState({ used, limit: 3, now: NOW, kind: 'cap' });
    expect(cap(2)).toBe('ok');
    expect(cap(3)).toBe('at95');
    expect(cap(4)).toBe('over');
  });

  it('a limit of 0 means none included: no use is ok, any use is over', () => {
    expect(state(0, 0)).toBe('ok');
    expect(state(1, 0)).toBe('over');
    expect(percentUsed(5, 0)).toBeNull();
  });
});

describe('percent and bounds', () => {
  it('rounds down, so 99.9% is never 100%', () => {
    expect(percentUsed(1240, 2000)).toBe(62);
    expect(percentUsed(1999, 2000)).toBe(99);
    expect(percentUsed(2500, 2000)).toBe(125);
  });

  it('puts a count on 80% in the warning band, and only a reached limit in the last (red) band', () => {
    const at80 = meterBounds(1600, 2000);
    expect(at80.value).toBeGreaterThan(at80.low);
    expect(meterBounds(1599, 2000).value).toBeLessThanOrEqual(meterBounds(1599, 2000).low);
    expect(meterBounds(1900, 2000).value).toBeLessThanOrEqual(meterBounds(1900, 2000).high); // 95%: warning, not red
    expect(meterBounds(2000, 2000).value).toBeGreaterThan(meterBounds(2000, 2000).high);
    expect(meterBounds(3000, 2000).value).toBe(2000);
    expect(meterBounds(0, 0).max).toBe(1);
  });

  it('a cap that is exactly full stays in the warning band; one that is over fills the bar in the red band', () => {
    const full = meterBounds(3, 3, true);
    expect(full.value).toBeLessThanOrEqual(full.high);
    expect(full.value).toBeGreaterThan(full.low);
    const over = meterBounds(4, 3, true);
    expect(over.value).toBe(over.max);
    expect(over.value).toBeGreaterThan(over.high);
  });
});

describe('the month', () => {
  it('the allowance starts again on the first of the next month', () => {
    expect(nextPeriod('2030-03-01')).toBe('2030-04-01');
    expect(nextPeriod('2030-12-01')).toBe('2031-01-01');
  });
});

const lim = (over: Partial<UsageLimit>): UsageLimit => ({
  name: 'x',
  kind: 'allowance',
  plan_value: 10,
  override: null,
  effective: 10,
  ...over,
});

describe('which limits are shown and counted', () => {
  const limits = [
    lim({ name: 'automation_actions_month', used: 10 }),
    lim({ name: 'ai_requests_month', used: 1 }),
    lim({ name: 'locations', kind: 'cap', effective: 3, current: 4 }),
    lim({ name: 'webhook_endpoints', kind: 'cap', effective: 3, current: null }),
    lim({ name: 'ui_per_minute', kind: 'rate', effective: 600 }),
    lim({ name: 'staff', kind: 'cap', effective: 3, current: 3 }), // exactly full: not over
  ];

  it('splits allowances from caps and leaves rates off the screen', () => {
    const { allowances, caps } = splitLimits(limits);
    expect(allowances.map((l) => l.name)).toEqual(['automation_actions_month', 'ai_requests_month']);
    expect(caps.map((l) => l.name)).toEqual(['locations', 'webhook_endpoints', 'staff']);
  });

  it('a cap that is not counted has no number, so no meter', () => {
    expect(usedOf(limits[3] as UsageLimit)).toBeNull();
    expect(usedOf(limits[0] as UsageLimit)).toBe(10);
    expect(usedOf(lim({}))).toBe(0);
  });

  it('counts the limits that are over, and skips what is not counted', () => {
    expect(countOver(limits, NOW)).toBe(2); // the automation allowance and the locations cap (4 of 3); the full cap (3 of 3) is not
  });
});
