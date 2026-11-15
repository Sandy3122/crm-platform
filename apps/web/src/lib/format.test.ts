// Date, time and money helpers (M1-18b). Plain node: no DOM, relative imports only. The zone is always passed in
// (the Location's IANA zone); the browser's own zone is never used silently.
import { i18n } from '@lingui/core';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  currencyDigits,
  formatDate,
  formatDateOnly,
  formatDateTime,
  formatMoney,
  instantToZonedInput,
  listWords,
  localeFor,
  moneyInputValue,
  parseMoneyInput,
  safeZone,
  weekdayName,
  zoneCity,
  zonedInputToInstant,
  zoneLabel,
  zoneOffset,
} from './format';

beforeAll(() => {
  i18n.load('en', {});
  i18n.activate('en');
});

// 2030-03-10 21:30 UTC: already the 11th in Dubai (UTC+4) and Kolkata (UTC+5:30), but the next day differs at 19:00.
const LATE = '2030-03-10T21:30:00.000Z';
const BOUNDARY = '2030-03-10T19:00:00.000Z'; // 23:00 on the 10th in Dubai, 00:30 on the 11th in Kolkata

describe('formatDate / formatDateTime use the zone that is passed', () => {
  it('shows the same instant on different days in Dubai and Kolkata (day boundary)', () => {
    expect(formatDate(BOUNDARY, 'Asia/Dubai')).toBe('Mar 10, 2030');
    expect(formatDate(BOUNDARY, 'Asia/Kolkata')).toBe('Mar 11, 2030');
  });

  it('shows the clock time of the zone', () => {
    expect(formatDateTime(LATE, 'Asia/Dubai')).toContain('01:30');
    expect(formatDateTime(LATE, 'Asia/Kolkata')).toContain('03:00');
  });

  it('an invalid zone falls back to UTC instead of throwing', () => {
    expect(safeZone('Not/AZone')).toBe('UTC');
    expect(safeZone('Asia/Dubai')).toBe('Asia/Dubai');
    expect(formatDate(BOUNDARY, 'Not/AZone')).toBe('Mar 10, 2030');
    expect(formatDateTime(LATE, 'Not/AZone')).toContain('21:30');
  });

  it('an unreadable instant gives an empty string, never "Invalid Date"', () => {
    expect(formatDate('not a date', 'UTC')).toBe('');
    expect(formatDateTime('', 'UTC')).toBe('');
  });
});

describe('formatDateTime names the zone when it is not the viewer zone (DESIGN_SYSTEM.md section 7)', () => {
  it('a Dubai Location seen from Kolkata: the time carries the zone name', () => {
    expect(formatDateTime(LATE, 'Asia/Dubai', 'Asia/Kolkata')).toMatch(/01:30 GMT\+4$/);
  });
  it('a Kolkata Location seen from Dubai: the time carries the zone name', () => {
    expect(formatDateTime(LATE, 'Asia/Kolkata', 'Asia/Dubai')).toMatch(/03:00 GMT\+5:30$/);
  });
  it('the same zone as the viewer: no suffix', () => {
    expect(formatDateTime(LATE, 'Asia/Dubai', 'Asia/Dubai')).toMatch(/01:30$/);
    expect(formatDateTime(LATE, 'Asia/Kolkata', 'Asia/Kolkata')).toMatch(/03:00$/);
  });
  it('two names of one zone (Kolkata and Calcutta) count as the same zone', () => {
    expect(formatDateTime(LATE, 'Asia/Kolkata', 'Asia/Calcutta')).toMatch(/03:00$/);
    expect(formatDateTime(LATE, 'Asia/Calcutta', 'Asia/Kolkata')).toMatch(/03:00$/);
  });
  it('no or a bad Location zone falls back to UTC and says UTC to a viewer elsewhere', () => {
    expect(formatDateTime(LATE, null, 'Asia/Kolkata')).toMatch(/21:30 UTC$/);
    expect(formatDateTime(LATE, 'Not/AZone', 'Asia/Kolkata')).toMatch(/21:30 UTC$/);
  });
  it('a viewer already in UTC sees the UTC fallback without a suffix', () => {
    expect(formatDateTime(LATE, undefined, 'UTC')).toMatch(/21:30$/);
  });
  it('the viewer zone defaults to the browser zone', () => {
    const own = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(formatDateTime(LATE, own)).toMatch(/\d\d:\d\d$/);
  });
});

describe('formatDateOnly (a date of birth has no time zone)', () => {
  it('never shifts the day, whatever the machine or Location zone', () => {
    expect(formatDateOnly('1990-01-01')).toBe('Jan 1, 1990');
    expect(formatDateOnly('1990-12-31')).toBe('Dec 31, 1990');
  });
  it('rejects anything but YYYY-MM-DD', () => {
    expect(formatDateOnly('1990-01-01T00:00:00Z')).toBe('');
    expect(formatDateOnly('1990-13-45')).toBe('');
  });
});

describe('formatMoney uses the currency minor-unit exponent', () => {
  it('2 decimals: AED and INR', () => {
    expect(formatMoney(123456, 'AED')).toMatch(/1,234\.56/);
    expect(formatMoney(123456, 'INR')).toMatch(/1,234\.56/);
  });
  it('0 decimals: JPY', () => {
    expect(formatMoney(5000, 'JPY')).toMatch(/5,000(?!\.)/);
    expect(formatMoney(5000, 'JPY')).not.toContain('.');
  });
  it('3 decimals: KWD', () => {
    expect(formatMoney(1234567, 'KWD')).toMatch(/1,234\.567/);
  });
  it('names the currency in the text', () => {
    expect(formatMoney(100, 'AED')).toMatch(/AED|د\.إ/);
  });
  it('an unknown currency code still gives a readable amount (2 decimals, the code beside it)', () => {
    expect(formatMoney(100, 'ZZZ')).toContain('ZZZ');
  });
});

describe('currencyDigits', () => {
  it('is the currency exponent: AED 2, JPY 0, KWD 3', () => {
    expect(currencyDigits('AED')).toBe(2);
    expect(currencyDigits('JPY')).toBe(0);
    expect(currencyDigits('KWD')).toBe(3);
  });
  it('an unknown code is 2, as formatMoney shows it', () => {
    expect(currencyDigits('ZZZ')).toBe(2);
  });
});

describe('parseMoneyInput: what a person types becomes whole minor units, by string, never by multiplying a float', () => {
  const ok = (text: string, currency: string) => {
    const r = parseMoneyInput(text, currency);
    return r.ok ? r.minor : r;
  };
  it('converts with the currency exponent', () => {
    expect(ok('2500', 'AED')).toBe(250000);
    expect(ok('2,500.50', 'AED')).toBe(250050);
    expect(ok('2500.5', 'AED')).toBe(250050);
    expect(ok('5000', 'JPY')).toBe(5000);
    expect(ok('1.234', 'KWD')).toBe(1234);
    expect(ok('0', 'AED')).toBe(0);
    expect(ok(' 12.00 ', 'AED')).toBe(1200);
  });
  it('is exact where a float is not (1.15 and 0.07 times 100 are off in floating point)', () => {
    expect(ok('1.15', 'AED')).toBe(115);
    expect(ok('0.07', 'AED')).toBe(7);
    expect(ok('4.35', 'AED')).toBe(435);
    expect(ok('9007199254740.99', 'AED')).toBe(900719925474099);
  });
  it('refuses more decimals than the currency has, instead of rounding', () => {
    expect(ok('1.234', 'AED')).toEqual({ ok: false, reason: 'decimals' });
    expect(ok('1.5', 'JPY')).toEqual({ ok: false, reason: 'decimals' });
  });
  it('refuses empty, negative, words and a number the API cannot hold', () => {
    expect(ok('', 'AED')).toEqual({ ok: false, reason: 'empty' });
    expect(ok('   ', 'AED')).toEqual({ ok: false, reason: 'empty' });
    expect(ok('-5', 'AED')).toEqual({ ok: false, reason: 'negative' });
    expect(ok('abc', 'AED')).toEqual({ ok: false, reason: 'format' });
    expect(ok('1.2.3', 'AED')).toEqual({ ok: false, reason: 'format' });
    expect(ok('1e5', 'AED')).toEqual({ ok: false, reason: 'format' });
    expect(ok('90071992547409.92', 'AED')).toEqual({ ok: false, reason: 'too_big' });
  });
  it('reads Arabic-Indic digits', () => {
    expect(ok('٢٥٠٠', 'AED')).toBe(250000);
  });
});

describe('moneyInputValue: minor units back into a field, without grouping', () => {
  it('uses the currency decimals', () => {
    expect(moneyInputValue(250050, 'AED')).toBe('2500.50');
    expect(moneyInputValue(5000, 'JPY')).toBe('5000');
    expect(moneyInputValue(1234, 'KWD')).toBe('1.234');
  });
  it('round-trips through parseMoneyInput', () => {
    for (const [minor, cur] of [
      [0, 'AED'],
      [7, 'AED'],
      [115, 'AED'],
      [999999999, 'INR'],
      [1234, 'KWD'],
    ] as const) {
      const r = parseMoneyInput(moneyInputValue(minor, cur), cur);
      expect(r.ok && r.minor).toBe(minor);
    }
  });
});

describe('zonedInputToInstant / instantToZonedInput: a clock time typed in the Location zone', () => {
  it('Dubai (UTC+4, no daylight saving)', () => {
    expect(zonedInputToInstant('2030-03-11T10:30', 'Asia/Dubai')).toBe('2030-03-11T06:30:00.000Z');
    expect(instantToZonedInput('2030-03-11T06:30:00.000Z', 'Asia/Dubai')).toBe('2030-03-11T10:30');
  });
  it('Kolkata (UTC+5:30)', () => {
    expect(zonedInputToInstant('2030-03-11T10:30', 'Asia/Kolkata')).toBe('2030-03-11T05:00:00.000Z');
  });
  it('a zone with daylight saving: winter and summer offsets differ (Europe/London)', () => {
    expect(zonedInputToInstant('2030-01-15T09:00', 'Europe/London')).toBe('2030-01-15T09:00:00.000Z');
    expect(zonedInputToInstant('2030-07-15T09:00', 'Europe/London')).toBe('2030-07-15T08:00:00.000Z');
  });
  it('right after a change of clocks the offset is the new one (New York, 2030-03-10 is the day clocks go forward)', () => {
    expect(zonedInputToInstant('2030-03-10T12:00', 'America/New_York')).toBe('2030-03-10T16:00:00.000Z');
    expect(zonedInputToInstant('2030-03-09T12:00', 'America/New_York')).toBe('2030-03-09T17:00:00.000Z');
  });
  it('round-trips and drops the seconds on the way out', () => {
    const local = '2030-07-15T09:45';
    const iso = zonedInputToInstant(local, 'Europe/London') ?? '';
    expect(instantToZonedInput(iso, 'Europe/London')).toBe(local);
    expect(instantToZonedInput('2030-03-11T06:30:45.000Z', 'Asia/Dubai')).toBe('2030-03-11T10:30');
  });
  it('nothing typed, or something unreadable, is null', () => {
    expect(zonedInputToInstant('', 'Asia/Dubai')).toBeNull();
    expect(zonedInputToInstant('tomorrow', 'Asia/Dubai')).toBeNull();
    expect(instantToZonedInput('nope', 'Asia/Dubai')).toBe('');
  });
});

describe('zoneLabel: whose clock a time field is on, in words', () => {
  it('names the zone in the active language, not its id', () => {
    expect(zoneLabel('Asia/Dubai')).toMatch(/Gulf/);
    expect(zoneLabel('Asia/Kolkata')).toMatch(/India/);
  });
  it('a bad zone reads as UTC, never throws', () => {
    expect(zoneLabel('Not/AZone')).toMatch(/UTC|Universal/);
    expect(zoneLabel(null)).toMatch(/UTC|Universal/);
  });
});

describe('a Location gives the region of the formats, not the language (M1-19)', () => {
  const dubai = { timeZone: 'Asia/Dubai', formatLocale: 'en-AE' };
  const kolkata = { timeZone: 'Asia/Kolkata', formatLocale: 'en-IN' };

  it('English in India and the UAE writes the day first; a bare zone keeps the language format', () => {
    expect(formatDate(LATE, kolkata)).toBe('11 Mar 2030');
    expect(formatDate(LATE, dubai)).toBe('11 Mar 2030');
    expect(formatDate(LATE, 'Asia/Kolkata')).toBe('Mar 11, 2030'); // the string form is unchanged
  });

  it('the zone of a place still decides the day', () => {
    expect(formatDate(BOUNDARY, dubai)).toBe('10 Mar 2030');
    expect(formatDate(BOUNDARY, kolkata)).toBe('11 Mar 2030');
  });

  it('date and time: 24-hour clock in the place zone', () => {
    expect(formatDateTime(BOUNDARY, kolkata, 'Asia/Kolkata')).toMatch(/^11 Mar 2030.*00:30$/);
    expect(formatDateTime(BOUNDARY, dubai, 'Asia/Dubai')).toMatch(/^10 Mar 2030.*23:00$/);
  });

  it('a time seen from another zone carries a GMT offset, never an ambiguous letters code (IST, GST)', () => {
    expect(formatDateTime(BOUNDARY, kolkata, 'Asia/Dubai')).toMatch(/00:30 GMT\+5:30$/);
    expect(formatDateTime(BOUNDARY, dubai, 'Asia/Kolkata')).toMatch(/23:00 GMT\+4$/);
    expect(formatDateTime(BOUNDARY, kolkata, 'Asia/Dubai')).not.toMatch(/IST|GST/);
  });

  it('a date of birth keeps its day and takes the place format', () => {
    expect(formatDateOnly('2006-03-01', kolkata)).toBe('1 Mar 2006');
    expect(formatDateOnly('2006-03-01')).toBe('Mar 1, 2006');
  });

  it('rupees group in lakhs in India, and the same amount in dirhams groups in thousands', () => {
    expect(formatMoney(12_000_000, 'INR', kolkata)).toMatch(/1,20,000\.00/);
    expect(formatMoney(12_000_000, 'AED', dubai)).toMatch(/120,000\.00/);
  });

  it('the language is kept: Arabic with a UAE place reads as ar-AE, never English', () => {
    i18n.load('ar', {});
    i18n.activate('ar');
    try {
      expect(localeFor(dubai)).toBe('ar-AE');
      expect(localeFor(kolkata)).toBe('ar-IN');
    } finally {
      i18n.activate('en');
    }
  });

  it('a missing or unreadable format tag changes nothing', () => {
    expect(localeFor(undefined)).toBe('en');
    expect(localeFor({ timeZone: 'Asia/Dubai' })).toBe('en');
    expect(localeFor({ formatLocale: 'not a tag' })).toBe('en');
    expect(localeFor({ formatLocale: 'en' })).toBe('en'); // no region to take
  });
});

describe('weekday names, lists and zone names for a settings line', () => {
  it('names an ISO weekday, Monday first', () => {
    expect(weekdayName(1)).toBe('Monday');
    expect(weekdayName(7, 'short')).toBe('Sun');
  });
  it('joins a list in words', () => {
    expect(listWords(['08:00', '18:30'])).toBe('08:00 and 18:30');
    expect(listWords(['a', 'b', 'c'])).toBe('a, b, and c');
  });
  it('names the place and the offset of a zone', () => {
    expect(zoneCity('Asia/Dubai')).toBe('Dubai');
    expect(zoneCity('America/Los_Angeles')).toBe('Los Angeles');
    expect(zoneCity('Not/AZone')).toBe('UTC');
    expect(zoneOffset('Asia/Dubai', new Date('2030-03-10T12:00:00Z'))).toBe('GMT+4');
    expect(zoneOffset('Asia/Kolkata', new Date('2030-03-10T12:00:00Z'))).toBe('GMT+5:30');
  });
});
