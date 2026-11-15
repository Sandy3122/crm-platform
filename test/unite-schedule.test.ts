// M3-19: when a Unite connection is synced (continuous, at set times, or only on request). Pure tests, no database.
// Synthetic data only.
import { describe, expect, it } from 'vitest';
import {
  isoWeekday,
  longestGapMs,
  MANUAL_PARK_MS,
  nextDueUnder,
  nextScheduledRun,
  normaliseSchedule,
  parseZonedTime,
  SCHEDULE_ALERT_GRACE_MS,
  type SyncSchedule,
  silenceLimitMs,
} from '../src/platform/unite/index.ts';

const HOUR = 3_600_000;
const DAYS_ALL = [1, 2, 3, 4, 5, 6, 7];
const iso = (d: Date | null) => d?.toISOString() ?? null;

describe('what an administrator may send', () => {
  it('continuous and manual need nothing else, and drop any times and days sent with them', () => {
    for (const mode of ['continuous', 'manual']) {
      const r = normaliseSchedule({ mode, times: ['08:00'], days: [1] });
      expect(r).toEqual({ ok: true, schedule: { mode, times: [], days: DAYS_ALL } });
    }
  });

  it('scheduled: times are sorted and unique, days default to every day', () => {
    expect(normaliseSchedule({ mode: 'scheduled', times: ['18:30', '08:00', '08:00'] })).toEqual({
      ok: true,
      schedule: { mode: 'scheduled', times: ['08:00', '18:30'], days: DAYS_ALL },
    });
    expect(normaliseSchedule({ mode: 'scheduled', times: ['08:00'], days: [5, 1, 1] })).toEqual({
      ok: true,
      schedule: { mode: 'scheduled', times: ['08:00'], days: [1, 5] },
    });
  });

  it('refusals carry a field and a stable code, never a sentence', () => {
    const refuse = (input: Parameters<typeof normaliseSchedule>[0]) => {
      const r = normaliseSchedule(input);
      return r.ok ? null : r.refusal;
    };
    expect(refuse({ mode: 'weekly' })).toEqual({ field: 'mode', code: 'invalid' });
    expect(refuse({ mode: 'scheduled' })).toEqual({ field: 'times', code: 'required' });
    expect(refuse({ mode: 'scheduled', times: [] })).toEqual({ field: 'times', code: 'required' });
    expect(refuse({ mode: 'scheduled', times: ['24:00'] })).toEqual({ field: 'times', code: 'invalid' });
    expect(refuse({ mode: 'scheduled', times: ['8:00'] })).toEqual({ field: 'times', code: 'invalid' });
    expect(refuse({ mode: 'scheduled', times: ['08:60'] })).toEqual({ field: 'times', code: 'invalid' });
    expect(refuse({ mode: 'scheduled', times: [800] })).toEqual({ field: 'times', code: 'invalid' });
    expect(
      refuse({
        mode: 'scheduled',
        times: ['01:00', '02:00', '03:00', '04:00', '05:00', '06:00', '07:00', '08:00', '09:00'],
      }),
    ).toEqual({ field: 'times', code: 'too_many' });
    expect(refuse({ mode: 'scheduled', times: ['08:00'], days: [] })).toEqual({
      field: 'days',
      code: 'required',
    });
    expect(refuse({ mode: 'scheduled', times: ['08:00'], days: [0] })).toEqual({
      field: 'days',
      code: 'invalid',
    });
    expect(refuse({ mode: 'scheduled', times: ['08:00'], days: [8] })).toEqual({
      field: 'days',
      code: 'invalid',
    });
    expect(refuse({ mode: 'scheduled', times: ['08:00'], days: [1.5] })).toEqual({
      field: 'days',
      code: 'invalid',
    });
  });
});

describe("the next planned run, in the Location's own time zone", () => {
  it('isoWeekday: Monday is 1 and Sunday is 7', () => {
    expect(isoWeekday('2026-11-16')).toBe(1);
    expect(isoWeekday('2026-11-14')).toBe(6);
    expect(isoWeekday('2026-11-15')).toBe(7);
  });

  it('Dubai (UTC+4): the next time of the same day, then the next day', () => {
    const times = ['08:00', '18:30'];
    // Saturday 2026-11-14 05:00 UTC = 09:00 in Dubai: the 18:30 run is next (14:30 UTC)
    expect(iso(nextScheduledRun(new Date('2026-11-14T05:00:00Z'), 'Asia/Dubai', times, DAYS_ALL))).toBe(
      '2026-11-14T14:30:00.000Z',
    );
    // after the last time of the day: tomorrow's first (Sunday 08:00 Dubai = 04:00 UTC)
    expect(iso(nextScheduledRun(new Date('2026-11-14T15:00:00Z'), 'Asia/Dubai', times, DAYS_ALL))).toBe(
      '2026-11-15T04:00:00.000Z',
    );
  });

  it('strictly after: a moment exactly at a planned time moves to the next one', () => {
    expect(
      iso(nextScheduledRun(new Date('2026-11-14T04:00:00Z'), 'Asia/Dubai', ['08:00', '18:30'], DAYS_ALL)),
    ).toBe('2026-11-14T14:30:00.000Z');
  });

  it('weekdays only: a Saturday afternoon waits for Monday', () => {
    expect(
      iso(nextScheduledRun(new Date('2026-11-14T08:00:00Z'), 'Asia/Dubai', ['08:00'], [1, 2, 3, 4, 5])),
    ).toBe('2026-11-16T04:00:00.000Z');
  });

  it('India (UTC+5:30): the same wall-clock time is a different instant', () => {
    expect(iso(nextScheduledRun(new Date('2026-11-14T00:00:00Z'), 'Asia/Kolkata', ['08:00'], DAYS_ALL))).toBe(
      '2026-11-14T02:30:00.000Z',
    );
  });

  it('daylight saving: 09:00 in London is 09:00 on the wall in winter and summer', () => {
    // 2026-03-28 is the day before the clocks go forward (UTC+0 then UTC+1)
    expect(
      iso(nextScheduledRun(new Date('2026-03-28T10:00:00Z'), 'Europe/London', ['09:00'], DAYS_ALL)),
    ).toBe('2026-03-29T08:00:00.000Z');
    expect(
      iso(nextScheduledRun(new Date('2026-03-27T10:00:00Z'), 'Europe/London', ['09:00'], DAYS_ALL)),
    ).toBe('2026-03-28T09:00:00.000Z');
  });

  it('a local time that does not exist (the skipped hour) is skipped: the next real run is the next day, at its exact instant', () => {
    // 2026-03-29 01:30 does not exist in London (01:00 jumps to 02:00): the run of that day is skipped,
    // and the next one is 2026-03-30 01:30 BST = 00:30 UTC
    expect(
      iso(nextScheduledRun(new Date('2026-03-28T22:00:00Z'), 'Europe/London', ['01:30'], DAYS_ALL)),
    ).toBe('2026-03-30T00:30:00.000Z');
    // New York, 2026-03-08: 02:00 jumps to 03:00. 02:30 does not exist; 03:30 EDT (UTC-4) = 07:30 UTC
    expect(
      iso(nextScheduledRun(new Date('2026-03-08T00:00:00Z'), 'America/New_York', ['03:30'], DAYS_ALL)),
    ).toBe('2026-03-08T07:30:00.000Z');
    expect(
      iso(nextScheduledRun(new Date('2026-03-08T00:00:00Z'), 'America/New_York', ['02:30'], DAYS_ALL)),
    ).toBe(
      '2026-03-09T06:30:00.000Z', // the 8th is skipped; the 9th 02:30 EDT = 06:30 UTC
    );
  });

  it('a local time that happens twice (the clocks go back) runs once, at the first of the two', () => {
    // New York, 2026-11-01: 01:30 happens in EDT (05:30 UTC) and again in EST (06:30 UTC): the first
    expect(
      iso(nextScheduledRun(new Date('2026-11-01T00:00:00Z'), 'America/New_York', ['01:30'], DAYS_ALL)),
    ).toBe('2026-11-01T05:30:00.000Z');
    // and the run after it is the next day, in EST (UTC-5)
    expect(
      iso(nextScheduledRun(new Date('2026-11-01T05:30:00Z'), 'America/New_York', ['01:30'], DAYS_ALL)),
    ).toBe('2026-11-02T06:30:00.000Z');
  });

  it('no time or no day: no run', () => {
    expect(nextScheduledRun(new Date('2026-11-14T08:00:00Z'), 'Asia/Dubai', [], DAYS_ALL)).toBeNull();
    expect(nextScheduledRun(new Date('2026-11-14T08:00:00Z'), 'Asia/Dubai', ['08:00'], [])).toBeNull();
  });
});

describe('the longest planned silence', () => {
  it('every day: a day; weekdays only: the weekend; wraps from Sunday to Monday', () => {
    expect(longestGapMs(['08:00'], DAYS_ALL)).toBe(24 * HOUR);
    expect(longestGapMs(['08:00'], [1, 2, 3, 4, 5])).toBe(72 * HOUR); // Friday 08:00 to Monday 08:00
    expect(longestGapMs(['08:00'], [3])).toBe(7 * 24 * HOUR); // one run a week
    expect(longestGapMs(['08:00', '18:00'], DAYS_ALL)).toBe(14 * HOUR); // 18:00 to 08:00 next morning
  });

  it('no run: no limit', () => {
    expect(longestGapMs([], DAYS_ALL)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('the alert after a silence', () => {
  const continuous: SyncSchedule = { mode: 'continuous', times: [], days: [...DAYS_ALL] };
  it('continuous: the usual 30 minutes; manual: never; scheduled: the longest gap plus 30 minutes', () => {
    expect(silenceLimitMs(continuous, 30 * 60_000)).toBe(30 * 60_000);
    expect(silenceLimitMs({ mode: 'manual', times: [], days: DAYS_ALL }, 30 * 60_000)).toBeNull();
    expect(silenceLimitMs({ mode: 'scheduled', times: ['08:00'], days: [1, 2, 3, 4, 5] }, 30 * 60_000)).toBe(
      72 * HOUR + SCHEDULE_ALERT_GRACE_MS,
    );
  });
});

describe('when a window is next due after it ran', () => {
  const at = new Date('2026-11-14T05:00:00Z'); // 09:00 in Dubai
  it('continuous keeps the fixed interval of the window kind', () => {
    const next = nextDueUnder(
      { mode: 'continuous', times: [], days: DAYS_ALL },
      'near',
      at,
      'loc-1',
      'Asia/Dubai',
    );
    expect(next.getTime() - at.getTime()).toBeGreaterThanOrEqual(5 * 60_000); // near: every 5 minutes (plus jitter)
    expect(next.getTime() - at.getTime()).toBeLessThan(6 * 60_000);
  });

  it('scheduled: every kind of window waits for the next planned time', () => {
    for (const kind of ['near', 'recent', 'far', 'nightly', 'sweep'] as const)
      expect(
        iso(
          nextDueUnder(
            { mode: 'scheduled', times: ['18:30'], days: DAYS_ALL },
            kind,
            at,
            'loc-1',
            'Asia/Dubai',
          ),
        ),
      ).toBe('2026-11-14T14:30:00.000Z');
  });

  it('manual: parked far ahead; only "Sync now" or a change of mode brings it forward', () => {
    const next = nextDueUnder(
      { mode: 'manual', times: [], days: DAYS_ALL },
      'near',
      at,
      'loc-1',
      'Asia/Dubai',
    );
    expect(next.getTime() - at.getTime()).toBe(MANUAL_PARK_MS);
  });
});

describe('parseZonedTime: the wall clock of a zone as an instant (also used for appointment times)', () => {
  const at = (raw: string, zone: string) => iso(parseZonedTime(raw, zone));
  it('zones without daylight saving', () => {
    expect(at('2026-06-02 09:00', 'Asia/Dubai')).toBe('2026-06-02T05:00:00.000Z');
    expect(at('2026-06-02 09:00', 'Asia/Kolkata')).toBe('2026-06-02T03:30:00.000Z');
    expect(at('2026-06-02 09:00', 'UTC')).toBe('2026-06-02T09:00:00.000Z');
  });
  it('winter and summer in a zone with daylight saving', () => {
    expect(at('2026-01-15 09:00', 'Europe/London')).toBe('2026-01-15T09:00:00.000Z');
    expect(at('2026-07-15 09:00', 'Europe/London')).toBe('2026-07-15T08:00:00.000Z');
    expect(at('2026-01-15 09:00', 'America/New_York')).toBe('2026-01-15T14:00:00.000Z');
    expect(at('2026-07-15 09:00', 'America/New_York')).toBe('2026-07-15T13:00:00.000Z');
  });
  it('the days the clocks change: real times are right, the skipped hour is null, the repeated hour is the first', () => {
    expect(at('2026-03-08 03:30', 'America/New_York')).toBe('2026-03-08T07:30:00.000Z');
    expect(at('2026-03-08 01:59', 'America/New_York')).toBe('2026-03-08T06:59:00.000Z');
    expect(at('2026-03-08 02:30', 'America/New_York')).toBeNull();
    expect(at('2026-03-29 01:30', 'Europe/London')).toBeNull();
    expect(at('2026-03-29 02:30', 'Europe/London')).toBe('2026-03-29T01:30:00.000Z');
    expect(at('2026-11-01 01:30', 'America/New_York')).toBe('2026-11-01T05:30:00.000Z');
    expect(at('2026-11-01 02:30', 'America/New_York')).toBe('2026-11-01T07:30:00.000Z');
  });
  it('anything that is not a date and a time is null', () => {
    expect(at('', 'Asia/Dubai')).toBeNull();
    expect(at('NOT-A-DATE', 'Asia/Dubai')).toBeNull();
    expect(at('2026-06-02', 'Asia/Dubai')).toBeNull();
    expect(at('02-06-2026 09:00', 'Asia/Dubai')).toBeNull();
  });
});
