// The time zone picker's matching and validation (M15-S3). Plain node: no DOM. The renamed zone the country pack sends
// (Asia/Kolkata) must be valid and one choice with the name the browser lists (Asia/Calcutta), and the words people type
// must find it.
import { describe, expect, it } from 'vitest';
import { bestMatch, createZoneIndex, findZones, isValidTimeZone } from './time-zones';

const index = createZoneIndex('en', new Date('2026-12-30T12:00:00Z'));
const first = (typed: string, country?: string) => findZones(index, typed, country)[0]?.city;

describe('time zone validation', () => {
  it('accepts a zone the browser can use, listed or not, and refuses the rest', () => {
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('Asia/Calcutta')).toBe(true);
    expect(isValidTimeZone('Asia/Dubai')).toBe(true);
    expect(isValidTimeZone('Mars/Base')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });
});

describe('time zone choices', () => {
  it('treats a renamed zone as one choice, whichever name is held', () => {
    expect(index.optionFor('Asia/Kolkata')).toBe(index.optionFor('Asia/Calcutta'));
    expect(index.options.filter((o) => o.city === 'Kolkata')).toHaveLength(1);
    expect(index.optionFor('Asia/Kolkata')?.label).toContain('Kolkata, India');
  });

  it('finds a zone by city, country, old name, zone id and offset', () => {
    for (const typed of ['kolkata', 'india', 'calcutta', 'asia/kol', 'GMT+5:30']) {
      expect(findZones(index, typed).map((o) => o.city)).toContain('Kolkata');
    }
    expect(first('dubai')).toBe('Dubai');
    expect(findZones(index, 'GMT+5').length).toBeGreaterThan(1);
    expect(findZones(index, 'no such place')).toEqual([]);
  });

  it('finds an option by its own text, as it is shown', () => {
    for (const o of index.options) expect(findZones(index, o.label)).toContain(o);
    expect(findZones(index, 'UTC+5:30').map((o) => o.city)).toContain('Kolkata');
  });

  it('sends the modern name', () => {
    expect(index.optionFor('Asia/Calcutta')?.value).toBe('Asia/Kolkata');
  });

  it('settles half-typed text only when it can mean one zone', () => {
    expect(bestMatch(index, 'kolk')?.city).toBe('Kolkata');
    expect(bestMatch(index, 'india')?.city).toBe('Kolkata');
    expect(bestMatch(index, 'united states')).toBeNull();
    expect(bestMatch(index, 'xyz')).toBeNull();
  });

  it('lists the chosen country first when nothing is typed', () => {
    expect(first('', 'IN')).toBe('Kolkata');
    expect(first('', 'AE')).toBe('Dubai');
  });
});
