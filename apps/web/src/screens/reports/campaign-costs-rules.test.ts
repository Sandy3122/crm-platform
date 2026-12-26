// M16-16 (web part): the sums and the dash of the campaign costs. Exact sums per currency, never one currency added to another;
// a dash (null) for a missing, hidden or zero count, never 0 or infinity.
import { describe, expect, it } from 'vitest';
import {
  type CostRow,
  changedSince,
  costOf,
  draftKey,
  merged,
  money,
  monthsOf,
  perCount,
  planSave,
  strayOptions,
  sumByCurrency,
  totals,
  unsavedElsewhere,
  withoutConflicts,
  withoutMonth,
} from './campaign-costs-rules';

const row = (
  optionId: string,
  currency: string,
  amountMinor: number,
  over: Partial<CostRow> = {},
): CostRow => ({
  id: `${optionId}-${currency}-${amountMinor}`,
  optionId,
  month: '2030-01-01',
  currency,
  amountMinor,
  version: 1,
  optionRetired: false,
  ...over,
});

describe('the sums of the campaign costs', () => {
  it('adds per currency exactly, never across currencies, and keeps sums above 2^53 exact', () => {
    const big = 100_000_000_000_000; // the largest amount one row may hold
    const rows = [
      row('a', 'AED', big),
      row('a', 'AED', big),
      row('b', 'AED', 1),
      row('a', 'INR', 250),
      row('b', 'AED', big),
    ];
    expect(sumByCurrency(rows)).toEqual([
      { currency: 'AED', minor: 300_000_000_000_001n },
      { currency: 'INR', minor: 250n },
    ]);
    // 100 months of the largest amount: far above 2^53, still exact to the last minor unit
    const many = Array.from({ length: 100 }, () => row('a', 'AED', big)).concat(row('a', 'AED', 7));
    expect(sumByCurrency(many)).toEqual([{ currency: 'AED', minor: 10_000_000_000_000_007n }]);
    expect(costOf(rows, 'b')).toEqual([{ currency: 'AED', minor: 100_000_000_000_001n }]);
    expect(costOf(rows, 'none')).toEqual([]);
  });

  it('a typed 0 is a cost of 0; nothing typed is no line at all', () => {
    expect(costOf([row('a', 'AED', 0)], 'a')).toEqual([{ currency: 'AED', minor: 0n }]);
    expect(costOf([], 'a')).toEqual([]);
  });

  it('formats a sum above 2^53 without losing a digit', () => {
    expect(money({ currency: 'AED', minor: 10_000_000_000_000_007n }, { formatLocale: 'en-AE' })).toMatch(
      /100,000,000,000,000\.07/,
    );
    expect(money({ currency: 'AED', minor: 12_345n }, { formatLocale: 'en-AE' })).toMatch(/123\.45/);
  });
});

describe('the cost per lead and the dash', () => {
  it('divides and rounds to the nearest minor unit', () => {
    expect(perCount({ currency: 'AED', minor: 1000n }, 3)).toEqual({ currency: 'AED', minor: 333n });
    expect(perCount({ currency: 'AED', minor: 1001n }, 2)).toEqual({ currency: 'AED', minor: 501n });
    expect(perCount({ currency: 'AED', minor: 0n }, 5)).toEqual({ currency: 'AED', minor: 0n });
  });

  it('is a dash for a count that is 0, missing or hidden, never 0 or infinity', () => {
    const m = { currency: 'INR', minor: 5000n };
    for (const count of [0, null, undefined, -1, 1.5, Number.NaN])
      expect(perCount(m, count), String(count)).toBeNull();
  });
});

describe('what else the screen needs', () => {
  it('keeps amounts of options the report no longer has, so they can be seen and removed', () => {
    expect(strayOptions([row('a', 'AED', 1), row('gone', 'AED', 2), row('gone', 'INR', 3)], ['a'])).toEqual([
      'gone',
    ]);
  });

  it('lists the months of the range, across a year end', () => {
    expect(monthsOf('2030-11-01', '2031-02-01')).toEqual([
      '2030-11-01',
      '2030-12-01',
      '2031-01-01',
      '2031-02-01',
    ]);
  });

  it('after a 412 names what the other person changed, added or removed since', () => {
    const before = [row('a', 'AED', 10), row('b', 'AED', 20)];
    const now = [row('a', 'AED', 15, { version: 2 }), row('c', 'AED', 5)];
    expect(changedSince(before, now).map((c) => [c.optionId, c.now?.amountMinor ?? null])).toEqual([
      ['a', 15],
      ['c', 5],
      ['b', null],
    ]);
    expect(changedSince(before, before)).toEqual([]);
  });
});

describe('the total row', () => {
  it('divides only the amounts of choices still offered; the cost column keeps every amount', () => {
    // the picture's case: Spring AED 1,000.01 (100 leads, 40 qualified), Old AED 90.00 (30, 0), a choice no longer offered AED 44.00
    const rows = [
      row('spring', 'AED', 50_000),
      row('spring', 'AED', 50_001),
      row('old', 'AED', 9_000),
      row('gone', 'AED', 4_400),
      row('spring', 'INR', 300_000),
    ];
    const offered = [
      { optionId: 'spring', leads: 100, qualified: 40 },
      { optionId: 'old', leads: 30, qualified: 0 },
      { optionId: 'quiet', leads: 0, qualified: 0 },
    ];
    const [aed, inr] = totals(rows, offered);
    expect(aed?.cost).toEqual({ currency: 'AED', minor: 113_401n });
    expect(aed?.perLead).toEqual({ currency: 'AED', minor: 838n }); // 1,090.01 / 130 = 8.38, not 8.72
    expect(aed?.perQualified).toEqual({ currency: 'AED', minor: 2725n }); // 1,090.01 / 40
    expect(inr?.perLead).toEqual({ currency: 'INR', minor: 3000n });
    // only a choice no longer offered carries a cost: a dash, never 0
    expect(totals([row('gone', 'AED', 4_400)], offered)[0]).toEqual({
      cost: { currency: 'AED', minor: 4_400n },
      perLead: null,
      perQualified: null,
    });
    // no stage marked as qualified: a dash for the qualified column
    expect(totals(rows, [{ optionId: 'spring', leads: 100, qualified: null }])[0]?.perQualified).toBeNull();
  });
});

describe('typing in the form', () => {
  const from = [
    row('a', 'AED', 1_000, { month: '2030-01-01', version: 3 }),
    row('b', 'AED', 500, { month: '2030-02-01' }),
  ];

  it('keeps each month apart: saving January sends only January and leaves February typed', () => {
    const drafts = {
      [draftKey('2030-01-01', 'AED', 'a')]: '12.50',
      [draftKey('2030-01-01', 'AED', 'c')]: '7',
      [draftKey('2030-02-01', 'AED', 'b')]: '',
    };
    expect(planSave(drafts, from, '2030-01-01', 'AED', ['a', 'b', 'c'])).toEqual({
      put: [
        { option_id: 'a', currency: 'AED', amount_minor: 1_250, version: 3 },
        { option_id: 'c', currency: 'AED', amount_minor: 700, version: null },
      ],
      gone: [],
      bad: null,
    });
    expect(unsavedElsewhere(drafts, from, '2030-01-01', 'AED')).toBe(true);
    const left = withoutMonth(drafts, '2030-01-01', 'AED');
    expect(left).toEqual({ [draftKey('2030-02-01', 'AED', 'b')]: '' });
    expect(planSave(left, from, '2030-02-01', 'AED', ['a', 'b']).gone.map((r) => r.optionId)).toEqual(['b']);
    // typing the amount that is already saved is no change
    expect(
      unsavedElsewhere({ [draftKey('2030-02-01', 'AED', 'b')]: '5.00' }, from, '2030-01-01', 'AED'),
    ).toBe(false);
  });

  it('names the box that is not an amount and sends nothing', () => {
    expect(
      planSave({ [draftKey('2030-01-01', 'AED', 'a')]: 'ten' }, from, '2030-01-01', 'AED', ['a']),
    ).toEqual({
      put: [],
      gone: [],
      bad: 'a',
    });
  });

  it('"Use theirs" drops only the boxes in conflict', () => {
    const drafts = { [draftKey('2030-01-01', 'AED', 'a')]: '9', [draftKey('2030-01-01', 'AED', 'c')]: '7' };
    expect(withoutConflicts(drafts, '2030-01-01', [{ optionId: 'a', currency: 'AED' }])).toEqual({
      [draftKey('2030-01-01', 'AED', 'c')]: '7',
    });
  });

  it('after a saved PUT its answer is the new starting point, so my own change is no conflict', () => {
    const written = [row('a', 'AED', 1_250, { month: '2030-01-01', version: 4 })];
    const after = merged(from, written);
    expect(after.find((r) => r.optionId === 'a')?.version).toBe(4);
    expect(after).toHaveLength(2);
    expect(changedSince(after, after.concat())).toEqual([]);
    expect(changedSince(from, after).map((c) => c.optionId)).toEqual(['a']); // what the old base would have said
  });
});
