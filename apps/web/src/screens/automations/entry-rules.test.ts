// How typed values are read (M16-08d). Only rules that lose or change a value: numbers, lists with commas, instants with a zone,
// lengths of time. Plain node.
import { describe, expect, it } from 'vitest';
import { formatList, lengthOf, parseList, parseNumber, parseWhole, sizeText, unitOf } from './entry-rules';

describe('numbers', () => {
  it('reads decimals and negatives, and refuses what is not a number', () => {
    expect(parseNumber('-2.5')).toBe(-2.5);
    expect(parseNumber('.5')).toBe(0.5);
    expect(parseNumber('3,5')).toBe(3.5);
    expect(parseNumber('1,000.5')).toBeNull();
    expect(parseNumber('1,000')).toBeNull();
    expect(parseNumber('-')).toBeNull();
    expect(parseNumber('1e3')).toBeNull();
    expect(parseNumber('')).toBeNull();
  });
  it('reads whole numbers inside a range', () => {
    expect(parseWhole('90', 0, 100)).toBe(90);
    expect(parseWhole('101', 0, 100)).toBeNull();
    expect(parseWhole('2.5', 0, 100)).toBeNull();
    expect(parseWhole('-1', 0, 100)).toBeNull();
  });
});

describe('lists with commas', () => {
  it('keeps a value with a comma whole and reads back what it wrote', () => {
    const values = ['New York', 'Smith, John', 'say "hi"', ' padded '];
    expect(parseList(formatList(values))).toEqual(values);
  });
  it('reads a plain line and drops empty pieces', () => {
    expect(parseList('New York, , Paris ,')).toEqual(['New York', 'Paris']);
    expect(parseList('"a, b", c')).toEqual(['a, b', 'c']);
  });
});

describe('lengths of time', () => {
  const MIN = 60_000;
  const MAX = 60 * 86_400_000;
  it('keeps number and unit as typed: 1 hour, then 2, is 2 hours', () => {
    expect(lengthOf('1', 'hours', MIN, MAX)).toEqual({ ok: true, ms: 3_600_000 });
    expect(lengthOf('', 'hours', MIN, MAX)).toEqual({ ok: false, reason: 'not_a_number' });
    expect(lengthOf('2', 'hours', MIN, MAX)).toEqual({ ok: true, ms: 7_200_000 });
  });
  it('says too short and too long instead of cutting the value', () => {
    expect(lengthOf('0', 'minutes', MIN, MAX)).toEqual({ ok: false, reason: 'too_short' });
    expect(lengthOf('61', 'days', MIN, MAX)).toEqual({ ok: false, reason: 'too_long' });
  });
  it('names the unit a stored length reads best in', () => {
    expect(unitOf(86_400_000)).toBe('days');
    expect(unitOf(5_400_000)).toBe('minutes');
    expect(sizeText(5_400_000, 'hours')).toBe('1.5');
  });
});
