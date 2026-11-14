// The Calendar's pure rules (M2-10). Plain node: no DOM. Three zones on purpose: Europe/London changes its clocks
// (2030-03-31 forward, 2030-10-27 back), Asia/Dubai and Asia/Kolkata never do (and Kolkata has a half-hour offset).
import { describe, expect, it } from 'vitest';
import {
  addDays,
  assignLanes,
  axisRange,
  clockValue,
  closedBands,
  closureOn,
  commonStarts,
  DEFAULT_STEP,
  edgeScroll,
  FALLBACK_AXIS,
  isLocalDate,
  isoWeekday,
  localDateOf,
  movedStart,
  openRanges,
  parseClock,
  placeOnDay,
  rangeInstants,
  resolveTarget,
  SERVICE_COLOURS,
  sameZone,
  serviceColours,
  snapTo,
  startInstant,
  startOfLocalDay,
  toPercent,
  weekDays,
  weekStart,
} from './calendar-math';

const LONDON = 'Europe/London';
const DUBAI = 'Asia/Dubai';
const KOLKATA = 'Asia/Kolkata';

const booking = (id: string, starts_at: string, ends_at: string) => ({ id, starts_at, ends_at });

describe('calendar dates', () => {
  it('moves by calendar days across month and year ends', () => {
    expect(addDays('2030-12-31', 1)).toBe('2031-01-01');
    expect(addDays('2030-03-01', -1)).toBe('2030-02-28');
    expect(addDays('2032-02-28', 1)).toBe('2032-02-29');
  });

  it('knows the ISO weekday of a date, whatever the machine zone is', () => {
    expect(isoWeekday('2030-03-31')).toBe(7); // a Sunday
    expect(isoWeekday('2030-04-01')).toBe(1); // a Monday
    expect(isoWeekday('2030-03-30')).toBe(6);
  });

  it('a week runs Monday to Sunday', () => {
    expect(weekStart('2030-03-31')).toBe('2030-03-25');
    expect(weekStart('2030-03-25')).toBe('2030-03-25');
    expect(weekDays('2030-03-27')).toEqual([
      '2030-03-25',
      '2030-03-26',
      '2030-03-27',
      '2030-03-28',
      '2030-03-29',
      '2030-03-30',
      '2030-03-31',
    ]);
  });

  it('refuses a date that does not exist', () => {
    expect(isLocalDate('2030-02-30')).toBe(false);
    expect(isLocalDate('2030-2-3')).toBe(false);
    expect(isLocalDate('2030-02-28')).toBe(true);
  });

  it('reads clock text, "24:00" included', () => {
    expect(parseClock('09:30')).toBe(570);
    expect(parseClock('24:00')).toBe(1440);
    expect(parseClock('24:30')).toBeNull();
    expect(parseClock('9:75')).toBeNull();
    expect(parseClock('nine')).toBeNull();
  });
});

describe('the days of a Location, on its own clock', () => {
  it('a day in Dubai starts at 20:00 UTC the evening before', () => {
    expect(startOfLocalDay('2030-03-11', DUBAI)).toBe('2030-03-10T20:00:00.000Z');
  });

  it('a day in Kolkata starts 5.5 hours before UTC midnight', () => {
    expect(startOfLocalDay('2030-03-11', KOLKATA)).toBe('2030-03-10T18:30:00.000Z');
  });

  it('London: the day the clocks go forward is 23 hours, the day they go back is 25', () => {
    const forward = rangeInstants('2030-03-31', '2030-03-31', LONDON);
    expect(forward).toEqual({ from: '2030-03-31T00:00:00.000Z', to: '2030-03-31T23:00:00.000Z' });
    const back = rangeInstants('2030-10-27', '2030-10-27', LONDON);
    expect(back).toEqual({ from: '2030-10-26T23:00:00.000Z', to: '2030-10-28T00:00:00.000Z' });
    const hours = (r: { from: string; to: string }) => (Date.parse(r.to) - Date.parse(r.from)) / 3_600_000;
    expect(hours(forward as { from: string; to: string })).toBe(23);
    expect(hours(back as { from: string; to: string })).toBe(25);
  });

  it('a week across the change in London is bounded by local midnights, not by 7 x 24 hours', () => {
    const days = weekDays('2030-03-31');
    const range = rangeInstants(days[0] as string, days[6] as string, LONDON);
    // Monday 25 March starts at 00:00 GMT; the next Monday, 1 April, starts at 00:00 BST = 23:00 UTC on the 31st
    expect(range).toEqual({ from: '2030-03-25T00:00:00.000Z', to: '2030-03-31T23:00:00.000Z' });
  });

  it('week boundaries follow the Location: the same instant is two different days in two zones', () => {
    // Sunday 2030-03-31 22:30 UTC is already Monday 1 April in Dubai (02:30) and Kolkata (04:00), still Sunday in London (23:30 BST)
    const at = '2030-03-31T22:30:00.000Z';
    expect(localDateOf(at, LONDON)).toBe('2030-03-31');
    expect(localDateOf(at, DUBAI)).toBe('2030-04-01');
    expect(localDateOf(at, KOLKATA)).toBe('2030-04-01');
    expect(weekStart(localDateOf(at, LONDON))).toBe('2030-03-25');
    expect(weekStart(localDateOf(at, DUBAI))).toBe('2030-04-01');
  });

  it('an unreadable date has no bounds', () => {
    expect(startOfLocalDay('2030-13-40', DUBAI)).toBeNull();
    expect(rangeInstants('nope', '2030-03-11', DUBAI)).toBeNull();
  });
});

describe('lanes for overlapping bookings', () => {
  const it1 = (id: string, startMin: number, endMin: number) => ({ id, startMin, endMin });
  const lanesOf = (rows: ReturnType<typeof it1>[]) => Object.fromEntries(assignLanes(rows));

  it('one booking alone takes the whole width', () => {
    expect(lanesOf([it1('a', 540, 600)])).toEqual({ a: { lane: 0, lanes: 1 } });
  });

  it('bookings that only touch do not share', () => {
    expect(lanesOf([it1('a', 540, 600), it1('b', 600, 660)])).toEqual({
      a: { lane: 0, lanes: 1 },
      b: { lane: 0, lanes: 1 },
    });
  });

  it('two overlapping bookings sit side by side', () => {
    expect(lanesOf([it1('a', 540, 600), it1('b', 570, 630)])).toEqual({
      a: { lane: 0, lanes: 2 },
      b: { lane: 1, lanes: 2 },
    });
  });

  it('a chain shares the widest lane count, and a free lane is reused', () => {
    // a 9:00-10:30, b 9:30-10:00, c 10:00-11:00: c fits under b's lane; all three are one group of 2 lanes
    const out = lanesOf([it1('a', 540, 630), it1('b', 570, 600), it1('c', 600, 660)]);
    expect(out).toEqual({
      a: { lane: 0, lanes: 2 },
      b: { lane: 1, lanes: 2 },
      c: { lane: 1, lanes: 2 },
    });
  });

  it('three at once need three lanes, and a later booking starts a new group', () => {
    const out = lanesOf([it1('a', 540, 600), it1('b', 540, 600), it1('c', 540, 600), it1('d', 700, 760)]);
    expect(out.a).toEqual({ lane: 0, lanes: 3 });
    expect(out.b).toEqual({ lane: 1, lanes: 3 });
    expect(out.c).toEqual({ lane: 2, lanes: 3 });
    expect(out.d).toEqual({ lane: 0, lanes: 1 });
  });

  it('does not depend on the order the bookings arrive in', () => {
    const rows = [it1('c', 600, 660), it1('a', 540, 630), it1('b', 570, 600)];
    expect(lanesOf(rows)).toEqual(lanesOf([...rows].reverse()));
  });
});

describe('placing bookings on a day', () => {
  it('Dubai: 10:00 to 10:30 local sits at minute 600 to 630', () => {
    const [p] = placeOnDay(
      [booking('a', '2030-03-11T06:00:00.000Z', '2030-03-11T06:30:00.000Z')],
      '2030-03-11',
      DUBAI,
    );
    expect(p).toMatchObject({
      startMin: 600,
      endMin: 630,
      lane: 0,
      lanes: 1,
      clippedStart: false,
      clippedEnd: false,
    });
  });

  it('Kolkata: half-hour offset, 10:00 UTC is 15:30 local', () => {
    const [p] = placeOnDay(
      [booking('a', '2030-03-11T10:00:00.000Z', '2030-03-11T10:45:00.000Z')],
      '2030-03-11',
      KOLKATA,
    );
    expect(p).toMatchObject({ startMin: 930, endMin: 975 });
  });

  it('London, the day the clocks go forward: a 10:00 local booking is on the 10:00 row (09:00 UTC)', () => {
    const [p] = placeOnDay(
      [booking('a', '2030-03-31T09:00:00.000Z', '2030-03-31T09:30:00.000Z')],
      '2030-03-31',
      LONDON,
    );
    expect(p).toMatchObject({ startMin: 600, endMin: 630 });
    // the Monday before, the same wall time is the same instant: 10:00 GMT
    const [q] = placeOnDay(
      [booking('b', '2030-03-25T10:00:00.000Z', '2030-03-25T10:30:00.000Z')],
      '2030-03-25',
      LONDON,
    );
    expect(q).toMatchObject({ startMin: 600, endMin: 630 });
  });

  it('London, the day the clocks go back: 10:00 local is 10:00 GMT, and the repeated hour stays on its row', () => {
    const [p] = placeOnDay(
      [booking('a', '2030-10-27T10:00:00.000Z', '2030-10-27T11:00:00.000Z')],
      '2030-10-27',
      LONDON,
    );
    expect(p).toMatchObject({ startMin: 600, endMin: 660 });
    // 00:30 UTC is 01:30 BST (first pass of the repeated hour); 01:30 UTC is 01:30 GMT (second pass)
    const rows = placeOnDay(
      [
        booking('first', '2030-10-27T00:30:00.000Z', '2030-10-27T00:45:00.000Z'),
        booking('second', '2030-10-27T01:30:00.000Z', '2030-10-27T01:45:00.000Z'),
      ],
      '2030-10-27',
      LONDON,
    );
    expect(rows.map((r) => [r.startMin, r.endMin])).toEqual([
      [90, 105],
      [90, 105],
    ]);
  });

  it("a booking belongs to the day on the Location's clock, not the UTC day", () => {
    // 21:00 UTC on 10 March is 01:00 on 11 March in Dubai
    const b = booking('a', '2030-03-10T21:00:00.000Z', '2030-03-10T21:30:00.000Z');
    expect(placeOnDay([b], '2030-03-10', DUBAI)).toEqual([]);
    expect(placeOnDay([b], '2030-03-11', DUBAI)[0]).toMatchObject({ startMin: 60, endMin: 90 });
  });

  it('clips a booking that crosses midnight and marks both sides', () => {
    // 23:30 to 00:30 local in Dubai
    const b = booking('a', '2030-03-11T19:30:00.000Z', '2030-03-11T20:30:00.000Z');
    expect(placeOnDay([b], '2030-03-11', DUBAI)[0]).toMatchObject({
      startMin: 1410,
      endMin: 1440,
      clippedStart: false,
      clippedEnd: true,
    });
    expect(placeOnDay([b], '2030-03-12', DUBAI)[0]).toMatchObject({
      startMin: 0,
      endMin: 30,
      clippedStart: true,
      clippedEnd: false,
    });
  });

  it('a booking that ends exactly at midnight is whole on its day and absent from the next', () => {
    const b = booking('a', '2030-03-11T19:00:00.000Z', '2030-03-11T20:00:00.000Z'); // 23:00 to 24:00 Dubai
    expect(placeOnDay([b], '2030-03-11', DUBAI)[0]).toMatchObject({
      startMin: 1380,
      endMin: 1440,
      clippedEnd: false,
    });
    expect(placeOnDay([b], '2030-03-12', DUBAI)).toEqual([]);
  });

  it('keeps a zero-length booking visible', () => {
    const [p] = placeOnDay(
      [booking('a', '2030-03-11T06:00:00.000Z', '2030-03-11T06:00:00.000Z')],
      '2030-03-11',
      DUBAI,
    );
    expect(p?.endMin).toBe(601);
  });

  it('skips a booking whose time cannot be read, without breaking the others', () => {
    const rows = placeOnDay(
      [
        booking('bad', 'not a time', 'not a time'),
        booking('ok', '2030-03-11T06:00:00.000Z', '2030-03-11T07:00:00.000Z'),
      ],
      '2030-03-11',
      DUBAI,
    );
    expect(rows.map((r) => r.item.id)).toEqual(['ok']);
  });

  it('gives overlapping bookings of one day lanes', () => {
    const rows = placeOnDay(
      [
        booking('a', '2030-03-11T06:00:00.000Z', '2030-03-11T07:00:00.000Z'),
        booking('b', '2030-03-11T06:30:00.000Z', '2030-03-11T07:30:00.000Z'),
      ],
      '2030-03-11',
      DUBAI,
    );
    expect(rows.map((r) => [r.item.id, r.lane, r.lanes])).toEqual([
      ['a', 0, 2],
      ['b', 1, 2],
    ]);
  });
});

describe('the time axis', () => {
  it('opening hours become merged minute ranges for the weekday', () => {
    const hours = [
      { weekday: 1, from: '14:00', to: '18:00' },
      { weekday: 1, from: '09:00', to: '13:00' },
      { weekday: 1, from: '13:00', to: '14:00' },
      { weekday: 2, from: '10:00', to: '12:00' },
    ];
    expect(openRanges('2030-04-01', hours)).toEqual([{ from: 540, to: 1080 }]); // a Monday
    expect(openRanges('2030-04-03', hours)).toEqual([]); // a Wednesday: not open
  });

  it('the axis covers the opening hours of the visible days in whole hours', () => {
    expect(axisRange([[{ from: 570, to: 1050 }], [{ from: 480, to: 1020 }]], [])).toEqual({
      from: 480,
      to: 1080,
    });
  });

  it('with no opening hours at all it uses the fallback range', () => {
    expect(axisRange([[], []], [])).toEqual(FALLBACK_AXIS);
  });

  it('grows to show a booking outside the opening hours (never hides it)', () => {
    const axis = axisRange(
      [[{ from: 540, to: 1020 }]],
      [
        { startMin: 450, endMin: 500 },
        { startMin: 1100, endMin: 1190 },
      ],
    );
    expect(axis).toEqual({ from: 420, to: 1200 });
  });

  it('never goes beyond the day', () => {
    expect(axisRange([], [{ startMin: 0, endMin: 1440 }])).toEqual({ from: 0, to: 1440 });
  });

  it('turns minutes into percentages of the axis and clips to it', () => {
    const axis = { from: 480, to: 1080 };
    expect(toPercent(540, 600, axis)).toEqual({ start: 10, size: 10 });
    expect(toPercent(400, 500, axis)).toEqual({ start: 0, size: (20 / 600) * 100 });
  });

  it('the shaded bands are what is not open', () => {
    const axis = { from: 480, to: 1080 };
    expect(
      closedBands(
        [
          { from: 540, to: 780 },
          { from: 840, to: 1020 },
        ],
        axis,
      ),
    ).toEqual([
      { from: 480, to: 540 },
      { from: 780, to: 840 },
      { from: 1020, to: 1080 },
    ]);
    expect(closedBands([], axis)).toEqual([axis]);
  });

  it('finds the closure that covers a date, both ends included', () => {
    const closures = [{ first_day: '2030-03-10', last_day: '2030-03-12', category: 'holiday' }];
    expect(closureOn('2030-03-09', closures)).toBeUndefined();
    expect(closureOn('2030-03-10', closures)?.category).toBe('holiday');
    expect(closureOn('2030-03-12', closures)?.category).toBe('holiday');
    expect(closureOn('2030-03-13', closures)).toBeUndefined();
  });
});

describe('colour by service', () => {
  const ids = (n: number) =>
    Array.from({ length: n }, (_, i) => `01900000-0000-7000-8000-a${String(i + 1).padStart(11, '0')}`);

  it('gives up to eight services eight different colours', () => {
    const colours = serviceColours(ids(8));
    expect(new Set(colours.values()).size).toBe(8);
    for (const c of colours.values()) {
      expect(c).toBeGreaterThanOrEqual(0);
      expect(c).toBeLessThan(SERVICE_COLOURS);
    }
  });

  it('follows the sorted order of the ids, whatever order they arrive in', () => {
    const list = ids(5);
    expect(serviceColours([...list].reverse())).toEqual(serviceColours(list));
    expect(serviceColours(list).get(list[0] as string)).toBe(0);
    expect(serviceColours(list).get(list[4] as string)).toBe(4);
  });

  it('wraps after eight and ignores a repeated id', () => {
    const list = ids(10);
    const colours = serviceColours([...list, list[0] as string]);
    expect(colours.size).toBe(10);
    expect(colours.get(list[8] as string)).toBe(0);
    expect(colours.get(list[9] as string)).toBe(1);
  });
});

describe('zones', () => {
  it('knows two names of one clock', () => {
    expect(sameZone('Asia/Calcutta', 'Asia/Kolkata')).toBe(true);
    expect(sameZone('Asia/Dubai', 'Asia/Kolkata')).toBe(false);
    expect(sameZone('Asia/Dubai', 'Not/AZone')).toBe(false);
  });
});

describe('moving a booking: snapping and clock values (M2-11)', () => {
  it('snaps to the slot step, half way rounds up', () => {
    expect(snapTo(547, 15)).toBe(540);
    expect(snapTo(548, 15)).toBe(555);
    expect(snapTo(7, 5)).toBe(5);
    expect(snapTo(547, 0)).toBe(547); // a step that makes no sense changes nothing
    expect(DEFAULT_STEP).toBe(15);
  });
  it('writes minutes as the HH:MM a time field uses', () => {
    expect(clockValue(0)).toBe('00:00');
    expect(clockValue(545)).toBe('09:05');
    expect(clockValue(1439)).toBe('23:59');
  });
  it('turns a local day and time into the instant, on the Location clock, and says no to a skipped hour', () => {
    expect(startInstant('2030-03-11', 9 * 60, DUBAI)).toBe('2030-03-11T05:00:00.000Z');
    expect(startInstant('2030-03-11', 9 * 60 + 30, KOLKATA)).toBe('2030-03-11T04:00:00.000Z');
    expect(startInstant('2030-03-31', 60 + 30, LONDON)).toBeNull(); // 01:30 does not exist on 31 March 2030 in London
    expect(startInstant('2030-03-31', 2 * 60, LONDON)).toBe('2030-03-31T01:00:00.000Z');
  });
});

describe('movedStart: the pointer and the column to a snapped start', () => {
  // an axis of 09:00 to 18:00 (540 minutes) drawn 540 px tall from y 100: one pixel is one minute
  const base = {
    columnTop: 100,
    columnHeight: 540,
    grabMin: 0,
    durationMin: 30,
    axis: { from: 540, to: 1080 },
    step: 15,
  };
  it('maps the pointer to the minute and snaps it to the step', () => {
    expect(movedStart({ ...base, pointerY: 100 })).toBe(540);
    expect(movedStart({ ...base, pointerY: 100 + 62 })).toBe(600); // 10:02 -> 10:00
    expect(movedStart({ ...base, pointerY: 100 + 68 })).toBe(615); // 10:08 -> 10:15
  });
  it('keeps the grab point: grabbing the block 20 minutes down puts its top 20 minutes higher', () => {
    expect(movedStart({ ...base, grabMin: 20, pointerY: 100 + 80 })).toBe(600);
  });
  it('keeps the whole block on the grid, above and below', () => {
    expect(movedStart({ ...base, pointerY: 100 - 300 })).toBe(540);
    expect(movedStart({ ...base, pointerY: 100 + 900 })).toBe(1050); // 17:30, so a 30-minute block ends at 18:00
    expect(movedStart({ ...base, pointerY: 100 + 900, durationMin: 40 })).toBe(1035); // the last on-step start that fits
  });
  it('follows the column box, so a scrolled grid or a taller row changes nothing else', () => {
    // the same moment of the day, with the column drawn twice as tall and scrolled up by 300 px
    expect(movedStart({ ...base, columnTop: -200, columnHeight: 1080, pointerY: -200 + 2 * 60 })).toBe(600);
  });
  it('a column with no height or no axis answers the start of the axis', () => {
    expect(movedStart({ ...base, columnHeight: 0, pointerY: 300 })).toBe(540);
  });
});

describe('resolveTarget: where a drop lands (hit-test keys, no x-maths, so right-to-left is the same)', () => {
  const p = { sourceKey: 'res-1', sourceDate: '2030-03-11', startMin: 600, durationMin: 30 };
  it('day view: only the booking own column; another resource or nothing is no target', () => {
    expect(resolveTarget({ ...p, view: 'day', hitKey: 'res-1' })).toEqual({
      columnKey: 'res-1',
      date: '2030-03-11',
      startMin: 600,
      endMin: 630,
    });
    expect(resolveTarget({ ...p, view: 'day', hitKey: 'res-2' })).toBeNull();
    expect(resolveTarget({ ...p, view: 'day', hitKey: 'other' })).toBeNull();
    expect(resolveTarget({ ...p, view: 'day', hitKey: null })).toBeNull();
  });
  it('week view: any day of the week, taken from the column key', () => {
    expect(resolveTarget({ ...p, sourceKey: '2030-03-11', view: 'week', hitKey: '2030-03-14' })?.date).toBe(
      '2030-03-14',
    );
    expect(resolveTarget({ ...p, sourceKey: '2030-03-11', view: 'week', hitKey: 'res-2' })).toBeNull();
    expect(resolveTarget({ ...p, sourceKey: '2030-03-11', view: 'week', hitKey: null })).toBeNull();
  });
});

describe('edgeScroll: auto-scroll near the edges of the grid', () => {
  const rect = { left: 0, right: 1000, top: 100, bottom: 600 };
  const o = { edge: 40, max: 20, topInset: 44 };
  it('is still in the middle', () => {
    expect(edgeScroll({ x: 500, y: 350 }, rect, o)).toEqual({ dx: 0, dy: 0 });
  });
  it('scrolls down faster the nearer the bottom edge, up at the top (below the sticky header)', () => {
    expect(edgeScroll({ x: 500, y: 580 }, rect, o).dy).toBe(10);
    expect(edgeScroll({ x: 500, y: 640 }, rect, o).dy).toBe(20);
    expect(edgeScroll({ x: 500, y: 150 }, rect, o).dy).toBeLessThan(0);
    expect(edgeScroll({ x: 500, y: 200 }, rect, o).dy).toBe(0);
  });
  it('scrolls sideways at the left and right edges', () => {
    expect(edgeScroll({ x: 5, y: 350 }, rect, o).dx).toBeLessThan(0);
    expect(edgeScroll({ x: 995, y: 350 }, rect, o).dx).toBeGreaterThan(0);
  });
});

describe('commonStarts: the free starts for the Move dialog', () => {
  const at = (resource_id: string, hhmm: string) => ({
    resource_id,
    starts_at: `2030-03-11T${hhmm}:00.000Z`,
  });
  // Dubai is UTC+4: 05:00Z is 09:00
  const slots = [
    at('a', '05:00'),
    at('a', '05:15'),
    at('a', '05:30'),
    at('b', '05:15'),
    at('b', '05:30'),
    at('b', '05:45'),
  ];
  it('one resource: its own starts, on the Location clock, sorted', () => {
    expect(commonStarts(slots, ['a'], '2030-03-11', DUBAI)).toEqual(['09:00', '09:15', '09:30']);
  });
  it('several resources: only the starts free for all of them', () => {
    expect(commonStarts(slots, ['a', 'b'], '2030-03-11', DUBAI)).toEqual(['09:15', '09:30']);
    expect(commonStarts(slots, ['a', 'c'], '2030-03-11', DUBAI)).toEqual([]);
  });
  it('only the chosen local day (a slot after local midnight is another day)', () => {
    expect(commonStarts([at('a', '21:00')], ['a'], '2030-03-11', DUBAI)).toEqual([]); // 01:00 on the 12th
    expect(commonStarts([at('a', '21:00')], ['a'], '2030-03-12', DUBAI)).toEqual(['01:00']);
  });
  it('no resource named: every start of any resource, once', () => {
    expect(commonStarts(slots, [], '2030-03-11', DUBAI)).toEqual(['09:00', '09:15', '09:30', '09:45']);
  });
});
