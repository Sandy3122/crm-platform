// Date, time and money helpers (M1-18b). Plain node: no DOM, relative imports only. The zone is always passed in
// (the Location's IANA zone); the browser's own zone is never used silently.
import { i18n } from '@lingui/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { formatDate, formatDateOnly, formatDateTime, formatMoney, safeZone } from './format';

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
