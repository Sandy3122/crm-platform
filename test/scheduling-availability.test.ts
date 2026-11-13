// Availability (M2-04, PADR-061): the pure computation of free slots. No database, no clock reads.
// Synthetic data only. Recurring hours are local wall-clock rules expanded with the Location's IANA zone.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AvailabilityInput,
  computeAvailability,
} from '../src/modules/scheduling/availability/compute.ts';
import { PACK_AE } from '../src/platform/locale/index.ts';
import { PACK_TEST_NORTH, PACK_TEST_SOUTH } from './support/locale-packs.ts';

const ALL_WEEK = [1, 2, 3, 4, 5, 6, 7];
const hours = (opensAt: string, closesAt: string, days = ALL_WEEK) =>
  days.map((weekday) => ({ weekday, opensAt, closesAt }));
const work = (startsAt: string, endsAt: string, days = ALL_WEEK) =>
  days.map((weekday) => ({ weekday, startsAt, endsAt }));

/** A one-resource clinic in Dubai, open 09:00-17:00 every day, 30-minute service on a 30-minute grid. */
function base(over: Partial<AvailabilityInput> = {}): AvailabilityInput {
  return {
    zone: 'Asia/Dubai',
    holidays: [],
    range: { firstDay: '2026-11-16', lastDay: '2026-11-16' },
    now: '2026-11-15T00:00:00.000Z',
    rules: { slotGranularityMin: 30, minNoticeMin: 0, maxDaysAhead: 90 },
    locationOpeningHours: hours('09:00', '17:00'),
    locationClosures: [],
    resources: [{ id: 'res-a', workingHours: work('09:00', '17:00'), breaks: [], timeOff: [] }],
    occupied: [],
    service: { durationMin: 30, bufferBeforeMin: 0, bufferAfterMin: 0, groupCapacity: 1 },
    ...over,
  };
}

const starts = (input: AvailabilityInput) => computeAvailability(input).slots.map((s) => s.start);

/** The local wall-clock time "HH:MM" of an instant in a zone (test helper, Intl only). */
function localTime(iso: string, zone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .format(new Date(iso))
    .replace(/ /g, '');
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('availability: UAE (Asia/Dubai, no daylight saving)', () => {
  it('09:00-17:00 local is 05:00Z-13:00Z, 16 half-hour slots, service duration only', () => {
    const { slots, truncated } = computeAvailability(base());
    expect(truncated).toBe(false);
    expect(slots).toHaveLength(16);
    expect(slots[0]).toEqual({
      resourceId: 'res-a',
      start: '2026-11-16T05:00:00.000Z',
      end: '2026-11-16T05:30:00.000Z',
    });
    expect(slots.at(-1)).toEqual({
      resourceId: 'res-a',
      start: '2026-11-16T12:30:00.000Z',
      end: '2026-11-16T13:00:00.000Z',
    });
  });

  it('the offset stays +04:00 in winter and summer', () => {
    const winter = starts(
      base({ range: { firstDay: '2026-01-12', lastDay: '2026-01-12' }, now: '2026-01-01T00:00:00Z' }),
    );
    const summer = starts(
      base({ range: { firstDay: '2026-07-13', lastDay: '2026-07-13' }, now: '2026-07-01T00:00:00Z' }),
    );
    expect(winter[0]).toBe('2026-01-12T05:00:00.000Z');
    expect(summer[0]).toBe('2026-07-13T05:00:00.000Z');
  });

  it('public holidays from the UAE locale pack close the day (2 Dec), the day before stays open', () => {
    const input = base({
      holidays: PACK_AE.defaults.holidays,
      range: { firstDay: '2026-12-01', lastDay: '2026-12-02' },
      now: '2026-11-30T00:00:00Z',
    });
    const s = starts(input);
    expect(s.length).toBe(16);
    expect(s.every((x) => x.startsWith('2026-12-01'))).toBe(true);
  });
});

describe('availability: the same weekly hours across daylight-saving changes', () => {
  const weekdays = [1, 2, 3, 4, 5];
  const dst = (zone: string, day: string, now: string): AvailabilityInput =>
    base({
      zone,
      range: { firstDay: day, lastDay: day },
      now,
      rules: { slotGranularityMin: 30, maxDaysAhead: 365 },
      locationOpeningHours: hours('09:00', '17:00', weekdays),
      resources: [{ id: 'res-a', workingHours: work('09:00', '17:00', weekdays), breaks: [], timeOff: [] }],
    });

  const cases: Array<[string, string, string, string, string]> = [
    // zone, day before the change, its first slot (UTC), day after the change, its first slot (UTC)
    ['Europe/London', '2026-03-27', '2026-03-27T09:00:00.000Z', '2026-03-30', '2026-03-30T08:00:00.000Z'],
    ['Europe/London', '2026-10-23', '2026-10-23T08:00:00.000Z', '2026-10-26', '2026-10-26T09:00:00.000Z'],
    [
      PACK_TEST_NORTH.defaults.timeZone,
      '2026-03-06',
      '2026-03-06T14:00:00.000Z',
      '2026-03-09',
      '2026-03-09T13:00:00.000Z',
    ],
    [
      PACK_TEST_NORTH.defaults.timeZone,
      '2026-10-30',
      '2026-10-30T13:00:00.000Z',
      '2026-11-02',
      '2026-11-02T14:00:00.000Z',
    ],
    [
      PACK_TEST_SOUTH.defaults.timeZone,
      '2026-04-03',
      '2026-04-02T22:00:00.000Z',
      '2026-04-06',
      '2026-04-05T23:00:00.000Z',
    ],
    [
      PACK_TEST_SOUTH.defaults.timeZone,
      '2026-10-02',
      '2026-10-01T23:00:00.000Z',
      '2026-10-05',
      '2026-10-04T22:00:00.000Z',
    ],
  ];

  for (const [zone, before, beforeFirst, after, afterFirst] of cases) {
    it(`${zone} ${before} -> ${after}: local 09:00-17:00 both days, UTC moves by one hour`, () => {
      const a = computeAvailability(dst(zone, before, '2026-01-01T00:00:00Z')).slots;
      const b = computeAvailability(dst(zone, after, '2026-01-01T00:00:00Z')).slots;
      expect(a[0]?.start).toBe(beforeFirst);
      expect(b[0]?.start).toBe(afterFirst);
      for (const day of [a, b]) {
        expect(day).toHaveLength(16);
        expect(localTime(day[0]?.start ?? '', zone)).toBe('09:00');
        expect(localTime(day.at(-1)?.end ?? '', zone)).toBe('17:00');
      }
      const shift = Math.abs(
        Date.parse(afterFirst) - Date.parse(after) - (Date.parse(beforeFirst) - Date.parse(before)),
      );
      expect(shift).toBe(3_600_000);
    });
  }

  const nyDay = (day: string, opensAt: string, closesAt: string): AvailabilityInput =>
    base({
      zone: 'America/New_York',
      range: { firstDay: day, lastDay: day },
      now: '2026-01-01T00:00:00Z',
      rules: { slotGranularityMin: 15, maxDaysAhead: 365 },
      locationOpeningHours: hours(opensAt, closesAt),
      resources: [{ id: 'res-a', workingHours: work(opensAt, closesAt), breaks: [], timeOff: [] }],
      service: { durationMin: 15, bufferBeforeMin: 0, bufferAfterMin: 0, groupCapacity: 1 },
    });

  it('hours spanning the spring-forward gap (New York 2026-03-08, 01:00-04:00): no slot inside the gap', () => {
    const s = starts(nyDay('2026-03-08', '01:00', '04:00'));
    // Two real hours: 01:00-02:00 EST and 03:00-04:00 EDT.
    expect(s).toHaveLength(8);
    const labels = s.map((x) => localTime(x, 'America/New_York'));
    expect(labels.some((l) => l.startsWith('02:'))).toBe(false);
    expect(labels).toEqual(['01:00', '01:15', '01:30', '01:45', '03:00', '03:15', '03:30', '03:45']);
  });

  it('a 23-hour day (spring forward) open 00:00-24:00 gives 23 h / 15 min = 92 slots', () => {
    const s = computeAvailability(nyDay('2026-03-08', '00:00', '24:00')).slots;
    expect(s).toHaveLength(92);
    expect(s.at(-1)?.end).toBe('2026-03-09T04:00:00.000Z');
  });

  it('a 25-hour day (fall back) open 00:00-24:00 gives 25 h / 15 min = 100 slots, the repeated hour twice', () => {
    const s = computeAvailability(nyDay('2026-11-01', '00:00', '24:00')).slots;
    expect(s).toHaveLength(100);
    expect(s[0]?.start).toBe('2026-11-01T04:00:00.000Z');
    expect(s.at(-1)?.end).toBe('2026-11-02T05:00:00.000Z');
    expect(new Set(s.map((x) => x.start)).size).toBe(100);
    const ones = s.filter((x) => localTime(x.start, 'America/New_York') === '01:00');
    expect(ones.map((x) => x.start)).toEqual(['2026-11-01T05:00:00.000Z', '2026-11-01T06:00:00.000Z']);
  });

  it('a rule that starts inside the repeated hour uses its first occurrence', () => {
    const s = starts(nyDay('2026-11-01', '01:30', '03:00'));
    expect(s[0]).toBe('2026-11-01T05:30:00.000Z'); // 01:30 EDT, the first 01:30
    expect(s).toHaveLength(10); // 01:30 EDT -> 03:00 EST is 2.5 real hours
  });
});

describe('availability: closed days, time off, breaks', () => {
  it('a Location closure (inclusive range) removes the days', () => {
    const s = starts(
      base({
        range: { firstDay: '2026-11-16', lastDay: '2026-11-19' },
        locationClosures: [{ firstDay: '2026-11-17', lastDay: '2026-11-18' }],
      }),
    );
    expect(new Set(s.map((x) => x.slice(0, 10)))).toEqual(new Set(['2026-11-16', '2026-11-19']));
  });

  it('time off removes the resource days only', () => {
    const input = base({
      range: { firstDay: '2026-11-16', lastDay: '2026-11-17' },
      resources: [
        {
          id: 'res-a',
          workingHours: work('09:00', '17:00'),
          breaks: [],
          timeOff: [{ firstDay: '2026-11-17', lastDay: '2026-11-17' }],
        },
        { id: 'res-b', workingHours: work('09:00', '17:00'), breaks: [], timeOff: [] },
      ],
    });
    const slots = computeAvailability(input).slots;
    expect(slots.filter((x) => x.resourceId === 'res-a' && x.start.startsWith('2026-11-17'))).toHaveLength(0);
    expect(slots.filter((x) => x.resourceId === 'res-a' && x.start.startsWith('2026-11-16'))).toHaveLength(
      16,
    );
    expect(slots.filter((x) => x.resourceId === 'res-b')).toHaveLength(32);
  });

  it('no slot overlaps a break; slots touching the break stay', () => {
    const s = starts(
      base({
        resources: [
          { id: 'res-a', workingHours: work('09:00', '17:00'), breaks: work('13:00', '14:00'), timeOff: [] },
        ],
      }),
    );
    expect(s).toHaveLength(14);
    expect(s).toContain('2026-11-16T08:30:00.000Z'); // 12:30-13:00 local
    expect(s).toContain('2026-11-16T10:00:00.000Z'); // 14:00 local
    expect(s).not.toContain('2026-11-16T09:00:00.000Z');
    expect(s).not.toContain('2026-11-16T09:30:00.000Z');
  });

  it('slots are inside BOTH the Location hours and the working hours', () => {
    const s = starts(
      base({ resources: [{ id: 'res-a', workingHours: work('12:00', '20:00'), breaks: [], timeOff: [] }] }),
    );
    expect(s[0]).toBe('2026-11-16T08:00:00.000Z'); // 12:00 local
    expect(s.at(-1)).toBe('2026-11-16T12:30:00.000Z'); // last start 16:30 local, Location closes at 17:00
  });

  it('a resource with no working hours at this Location gets no slots', () => {
    const input = base({
      resources: [
        { id: 'res-none', workingHours: [], breaks: [], timeOff: [] },
        { id: 'res-a', workingHours: work('09:00', '17:00'), breaks: [], timeOff: [] },
      ],
    });
    const slots = computeAvailability(input).slots;
    expect(slots.filter((x) => x.resourceId === 'res-none')).toHaveLength(0);
    expect(slots).toHaveLength(16);
  });
});

describe('availability: occupancy and buffers', () => {
  const occupied = [
    { resourceId: 'res-a', start: '2026-11-16T06:00:00.000Z', end: '2026-11-16T07:00:00.000Z' },
  ];

  it('an occupied interval blocks overlapping slots; adjacent slots stay', () => {
    const s = starts(base({ occupied }));
    expect(s).toContain('2026-11-16T05:30:00.000Z'); // ends 06:00Z, touches
    expect(s).not.toContain('2026-11-16T06:00:00.000Z');
    expect(s).not.toContain('2026-11-16T06:30:00.000Z');
    expect(s).toContain('2026-11-16T07:00:00.000Z'); // starts at the end, touches
    expect(s).toHaveLength(14);
  });

  it('occupancy of another resource does not block this one', () => {
    const s = starts(
      base({ occupied: [{ ...occupied[0], resourceId: 'res-other' } as (typeof occupied)[0]] }),
    );
    expect(s).toHaveLength(16);
  });

  it('buffers before and after are kept free around the service, but not shown in the slot', () => {
    const input = base({
      occupied,
      rules: { slotGranularityMin: 15 },
      service: { durationMin: 30, bufferBeforeMin: 15, bufferAfterMin: 15, groupCapacity: 1 },
    });
    const slots = computeAvailability(input).slots;
    const s = slots.map((x) => x.start);
    expect(s).toContain('2026-11-16T05:15:00.000Z'); // service ends 05:45, buffer after ends 06:00
    expect(s).not.toContain('2026-11-16T05:30:00.000Z'); // buffer after would reach 06:15
    expect(s).not.toContain('2026-11-16T07:00:00.000Z'); // buffer before would start 06:45
    expect(s).toContain('2026-11-16T07:15:00.000Z');
    const first = slots.find((x) => x.start === '2026-11-16T05:15:00.000Z');
    expect(first?.end).toBe('2026-11-16T05:45:00.000Z');
  });

  it('occupied instants may be Date objects', () => {
    const s = starts(
      base({
        occupied: [
          {
            resourceId: 'res-a',
            start: new Date('2026-11-16T06:00:00Z'),
            end: new Date('2026-11-16T07:00:00Z'),
          },
        ],
      }),
    );
    expect(s).toHaveLength(14);
  });
});

describe('availability: booking rules', () => {
  it('minimum notice: no start before now + notice', () => {
    const s = starts(
      base({ now: '2026-11-16T05:10:00Z', rules: { slotGranularityMin: 30, minNoticeMin: 60 } }),
    );
    expect(s[0]).toBe('2026-11-16T06:30:00.000Z');
  });

  it('maximum days ahead: no start after now + days', () => {
    const s = starts(
      base({
        now: '2026-11-16T00:00:00Z',
        range: { firstDay: '2026-11-16', lastDay: '2026-11-18' },
        rules: { slotGranularityMin: 30, maxDaysAhead: 1 },
      }),
    );
    expect(s.every((x) => x.startsWith('2026-11-16'))).toBe(true);
    expect(s).toHaveLength(16);
  });

  it('defaults: 15-minute grid, no notice, 90 days ahead', () => {
    const s = starts(base({ rules: undefined }));
    expect(s).toHaveLength(31); // 09:00 ... 16:30 every 15 minutes
    const far = starts(base({ rules: undefined, range: { firstDay: '2027-02-16', lastDay: '2027-02-16' } }));
    expect(far).toHaveLength(0); // more than 90 days after now
  });

  it('granularity 15 vs 30', () => {
    expect(starts(base({ rules: { slotGranularityMin: 15 } }))).toHaveLength(31);
    expect(starts(base({ rules: { slotGranularityMin: 30 } }))).toHaveLength(16);
  });

  it('the grid starts at the Location opening on the local clock', () => {
    const s = starts(base({ locationOpeningHours: hours('09:10', '17:00') }));
    expect(localTime(s[0] ?? '', 'Asia/Dubai')).toBe('09:10');
    expect(localTime(s[1] ?? '', 'Asia/Dubai')).toBe('09:40');
  });

  it('maxSlots caps the page and says so', () => {
    const capped = computeAvailability(base({ maxSlots: 5 }));
    expect(capped.slots).toHaveLength(5);
    expect(capped.truncated).toBe(true);
    expect(capped.slots[0]?.start).toBe('2026-11-16T05:00:00.000Z');
    const exact = computeAvailability(base({ maxSlots: 16 }));
    expect(exact.truncated).toBe(false);
  });

  it('several resources: sorted by start, then resource id', () => {
    const slots = computeAvailability(
      base({
        resources: [
          { id: 'res-b', workingHours: work('09:00', '17:00'), breaks: [], timeOff: [] },
          { id: 'res-a', workingHours: work('09:00', '17:00'), breaks: [], timeOff: [] },
        ],
      }),
    ).slots;
    expect(slots.slice(0, 2).map((x) => x.resourceId)).toEqual(['res-a', 'res-b']);
    const keys = slots.map((x) => `${x.start}|${x.resourceId}`);
    expect(keys).toEqual([...keys].sort());
  });

  it('rejects malformed input', () => {
    expect(() => computeAvailability(base({ locationOpeningHours: hours('9am', '17:00') }))).toThrow();
    expect(() => computeAvailability(base({ rules: { slotGranularityMin: 0 } }))).toThrow();
    expect(() =>
      computeAvailability(base({ range: { firstDay: '2026-11-17', lastDay: '2026-11-16' } })),
    ).toThrow();
  });
});

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !(o instanceof Date)) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

describe('availability: purity', () => {
  it('same input twice gives the same output, and the input is not changed', () => {
    const input = base({
      occupied: [{ resourceId: 'res-a', start: '2026-11-16T06:00:00.000Z', end: '2026-11-16T07:00:00.000Z' }],
      range: { firstDay: '2026-11-16', lastDay: '2026-11-20' },
    });
    const copy = structuredClone(input);
    deepFreeze(input);
    const a = computeAvailability(input);
    const b = computeAvailability(input);
    expect(a).toEqual(b);
    expect(input).toEqual(copy);
  });

  it('never reads the clock: Date.now and new Date() throw, the result is the same', () => {
    const expected = computeAvailability(base());
    const RealDate = Date;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('Date.now called');
    });
    class NoClockDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) throw new Error('new Date() called');
        super(...(args as [string]));
      }
    }
    vi.stubGlobal('Date', NoClockDate);
    expect(computeAvailability(base())).toEqual(expected);
  });

  it('the result does not depend on the system time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2001-01-01T00:00:00Z'));
    const a = computeAvailability(base());
    vi.setSystemTime(new Date('2040-06-01T12:00:00Z'));
    const b = computeAvailability(base());
    expect(a).toEqual(b);
    expect(a.slots).toHaveLength(16);
  });
});
