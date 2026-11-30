import { describe, expect, it } from 'vitest';
import {
  checkRange,
  defaultRange,
  fromMonthInput,
  MAX_MONTHS,
  monthCount,
  monthOf,
  monthParts,
  rangeFromParams,
  toMonthInput,
} from './range';
import { groupByLocation, pickFunnelRow, pickSourceRow, stepCount } from './rows';

const params = (q: Record<string, string | undefined>) => ({
  get: (k: string): string | null => q[k] ?? null,
});

describe('the month range', () => {
  it('defaults to the last 6 months, the current one last, in UTC', () => {
    expect(defaultRange(new Date('2030-03-15T12:00:00Z'))).toEqual({ from: '2029-10-01', to: '2030-03-01' });
    expect(defaultRange(new Date('2030-12-31T23:59:59Z'))).toEqual({ from: '2030-07-01', to: '2030-12-01' });
    // 1 Jan 00:30 in UTC is still January even where the local day is 31 Dec
    expect(monthOf(new Date('2031-01-01T00:30:00Z'))).toBe('2031-01-01');
    expect(defaultRange(new Date('2031-01-01T00:30:00Z'))).toEqual({ from: '2030-08-01', to: '2031-01-01' });
  });

  it('counts months with both ends included, and allows at most 36', () => {
    expect(monthCount('2030-01-01', '2030-01-01')).toBe(1);
    expect(monthCount('2029-04-01', '2030-03-01')).toBe(12);
    expect(checkRange('2030-01-01', '2030-01-01')).toBeNull();
    expect(checkRange('2027-04-01', '2030-03-01')).toBeNull(); // exactly 36
    expect(monthCount('2027-04-01', '2030-03-01')).toBe(MAX_MONTHS);
    expect(checkRange('2027-03-01', '2030-03-01')).toBe('too_long'); // 37
    expect(checkRange('2030-03-01', '2030-02-01')).toBe('order');
    expect(checkRange('2030-03-02', '2030-04-01')).toBe('invalid');
    expect(checkRange('2030-13-01', '2030-04-01')).toBe('invalid');
    expect(checkRange('soon', '2030-04-01')).toBe('invalid');
  });

  it('takes the range from the address only when it is valid, else the default', () => {
    const now = new Date('2030-03-15T12:00:00Z');
    const dflt = { from: '2029-10-01', to: '2030-03-01' };
    expect(rangeFromParams(params({ from: '2030-01-01', to: '2030-02-01' }), now)).toEqual({
      from: '2030-01-01',
      to: '2030-02-01',
    });
    for (const bad of [
      {},
      { from: '2030-01-01' },
      { from: '2030-02-01', to: '2030-01-01' },
      { from: '2030-01-15', to: '2030-02-01' },
      { from: '2020-01-01', to: '2030-02-01' },
      { from: '<script>', to: 'x' },
      { from: '1999-01-01', to: '2030-02-01' },
    ]) {
      expect(rangeFromParams(params(bad), now)).toEqual(dflt);
    }
  });

  it('turns a month input value into the first of the month and back', () => {
    expect(fromMonthInput('2030-03')).toBe('2030-03-01');
    expect(fromMonthInput('2030-13')).toBeNull();
    expect(fromMonthInput('')).toBeNull();
    expect(fromMonthInput('March 2030')).toBeNull();
    expect(toMonthInput('2030-03-01')).toBe('2030-03');
    expect(toMonthInput('2030-03-02')).toBe('');
    expect(monthParts('2030-03-01')).toEqual({ year: 2030, month: 3 });
    expect(monthParts('2030-03')).toBeNull();
  });
});

describe('what a row carries', () => {
  it('copies the known fields and drops revenue and anything else', () => {
    const row = pickFunnelRow({
      period: '2030-03-01',
      location_id: 'loc-1',
      inquiries: 12,
      booked: 5,
      attended: 3,
      pending: true,
      revenue: { AED: 123456 },
      patient_name: 'nobody',
    });
    expect(row).toEqual({
      period: '2030-03-01',
      locationId: 'loc-1',
      inquiries: 12,
      booked: 5,
      attended: 3,
      pending: true,
    });
    expect(JSON.stringify(row)).not.toContain('123456');
  });

  it('treats a bad count as zero and a missing pending as false', () => {
    const row = pickFunnelRow({
      period: '2030-03-01',
      location_id: 'l',
      inquiries: -4,
      booked: 'x',
      attended: null,
    });
    expect(row).toMatchObject({ inquiries: 0, booked: 0, attended: 0, pending: false });
  });

  it('maps the step names of the cells endpoint', () => {
    const row = pickFunnelRow({
      period: '2030-03-01',
      location_id: 'l',
      inquiries: 7,
      booked: 2,
      attended: 1,
    });
    expect(stepCount(row, 'enquiries')).toBe(7);
    expect(stepCount(row, 'booked')).toBe(2);
    expect(stepCount(row, 'attended')).toBe(1);
  });

  it('keeps a null source as null and ignores revenue in the source rows', () => {
    const row = pickSourceRow({
      period: '2030-03-01',
      location_id: 'l',
      source_category: null,
      activity: { inquiries: 4, booked: 2, attended: 1, revenue: { AED: 9 } },
      captured: { inquiries: 3, booked: 1, attended: 1 },
      imported: { inquiries: 1, booked: 1, attended: 0 },
      cohort: { inquiries: 4, booked: 3, attended: 2 },
      maturity_months: 2,
      pending: false,
      revenue: { AED: 1 },
    });
    expect(row.source).toBeNull();
    expect(row.maturityMonths).toBe(2);
    expect(JSON.stringify(row)).not.toContain('revenue');
  });
});

describe('groups by Location', () => {
  const r = (locationId: string, period: string) => ({ locationId, period });
  const names: Record<string, string> = { a: 'Test Location Deira', b: 'Test Location Marina' };

  it('puts known Locations first by name, unknown ones last, months oldest first', () => {
    const groups = groupByLocation(
      [
        r('zz', '2030-02-01'),
        r('b', '2030-03-01'),
        r('a', '2030-03-01'),
        r('b', '2030-01-01'),
        r('yy', '2030-01-01'),
      ],
      (id) => names[id],
    );
    expect(groups.map((g) => g.name)).toEqual(['Test Location Deira', 'Test Location Marina', null, null]);
    expect(groups.map((g) => g.locationId)).toEqual(['a', 'b', 'yy', 'zz']);
    expect(groups[1]?.rows.map((x) => x.period)).toEqual(['2030-01-01', '2030-03-01']);
  });

  it('keeps the API order of rows of one month', () => {
    const rows = [
      { locationId: 'a', period: '2030-03-01', n: 1 },
      { locationId: 'a', period: '2030-03-01', n: 2 },
      { locationId: 'a', period: '2030-02-01', n: 3 },
    ];
    expect(groupByLocation(rows, (id) => names[id])[0]?.rows.map((x) => x.n)).toEqual([3, 1, 2]);
  });
});
