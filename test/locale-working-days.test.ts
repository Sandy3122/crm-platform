// M6-10: due dates in working days (PADR-065; PADR-061 for the zone). A working day has business hours and is not a
// holiday. The hours are set explicitly in each case, never read from a country pack's defaults.
import { describe, expect, it } from 'vitest';
import { addWorkingDays } from '../src/platform/locale/index.ts';

const weekdays = (days: number[]) => days.map((day) => ({ day, open: '09:00', close: '18:00' }));
const MON_TO_FRI = weekdays([1, 2, 3, 4, 5]);
const SUN_TO_THU = weekdays([7, 1, 2, 3, 4]);
const iso = (d: Date | null) => d?.toISOString();

describe('addWorkingDays', () => {
  it('a Friday plus one working day is the Monday, at the same local time', () => {
    // Fri 2026-12-04 15:00 in Dubai (UTC+4) = 11:00Z; the Monday 2026-12-07 15:00 local = 11:00Z
    const from = new Date('2026-12-04T11:00:00Z');
    expect(iso(addWorkingDays(from, 1, MON_TO_FRI, [], 'Asia/Dubai'))).toBe('2026-12-07T11:00:00.000Z');
  });

  it('a holiday on the Monday pushes it to the Tuesday (a yearly and a one-year holiday both count)', () => {
    const from = new Date('2026-12-04T11:00:00Z');
    expect(
      iso(addWorkingDays(from, 1, MON_TO_FRI, [{ date: '2026-12-07', name: 'one-off' }], 'Asia/Dubai')),
    ).toBe('2026-12-08T11:00:00.000Z');
    expect(iso(addWorkingDays(from, 1, MON_TO_FRI, [{ date: '12-07', name: 'yearly' }], 'Asia/Dubai'))).toBe(
      '2026-12-08T11:00:00.000Z',
    );
  });

  it('a Location open Sunday to Thursday: a Thursday plus one working day is the Sunday', () => {
    const from = new Date('2026-12-03T08:00:00Z'); // Thursday 12:00 local
    expect(iso(addWorkingDays(from, 1, SUN_TO_THU, [], 'Asia/Dubai'))).toBe('2026-12-06T08:00:00.000Z');
    // while the same instant on a Monday-to-Friday calendar is the Friday
    expect(iso(addWorkingDays(from, 1, MON_TO_FRI, [], 'Asia/Dubai'))).toBe('2026-12-04T08:00:00.000Z');
  });

  it('five working days over a weekend and a holiday', () => {
    const from = new Date('2026-12-01T06:00:00Z'); // Tuesday
    // Wed, Thu, Fri, (weekend), Mon is a holiday, Tue, Wed -> the fifth is the Wednesday 12-09
    expect(iso(addWorkingDays(from, 5, MON_TO_FRI, [{ date: '2026-12-07', name: 'x' }], 'Asia/Dubai'))).toBe(
      '2026-12-09T06:00:00.000Z',
    );
  });

  it('keeps the wall clock across a daylight-saving change (New York, spring forward 2026-03-08)', () => {
    // Fri 2026-03-06 15:00 EST (UTC-5) = 20:00Z; Mon 2026-03-09 15:00 is EDT (UTC-4) = 19:00Z
    const from = new Date('2026-03-06T20:00:00Z');
    expect(iso(addWorkingDays(from, 1, MON_TO_FRI, [], 'America/New_York'))).toBe('2026-03-09T19:00:00.000Z');
  });

  it('uses the Location zone for "today": late on a Thursday UTC is already Friday in Sydney', () => {
    // Thu 2026-12-03 23:30Z = Fri 2026-12-04 10:30 in Sydney (UTC+11); +1 working day = Mon 2026-12-07 10:30 local
    const from = new Date('2026-12-03T23:30:00Z');
    expect(iso(addWorkingDays(from, 1, MON_TO_FRI, [], 'Australia/Sydney'))).toBe('2026-12-06T23:30:00.000Z');
  });

  it('zero days is the same instant; a calendar with no working day gives null, never a guess', () => {
    const from = new Date('2026-12-04T11:00:00Z');
    expect(addWorkingDays(from, 0, MON_TO_FRI, [], 'Asia/Dubai')).toBe(from);
    expect(addWorkingDays(from, 1, [], [], 'Asia/Dubai')).toBeNull();
  });

  it('refuses a negative or fractional number of days', () => {
    const from = new Date('2026-12-04T11:00:00Z');
    expect(() => addWorkingDays(from, -1, MON_TO_FRI, [], 'Asia/Dubai')).toThrow();
    expect(() => addWorkingDays(from, 1.5, MON_TO_FRI, [], 'Asia/Dubai')).toThrow();
  });
});
