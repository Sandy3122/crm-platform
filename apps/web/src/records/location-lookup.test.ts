import { describe, expect, it } from 'vitest';
import { buildLocationLookup, type LocationInfo } from './location-lookup';

const loc = (id: string, name: string, time_zone: string): LocationInfo => ({
  id,
  name,
  country_code: 'AE',
  time_zone,
  phone_country: 'AE',
});
const DUBAI = loc('l-1', 'Test Location Marina', 'Asia/Dubai');
const MUMBAI = loc('l-2', 'Test Location Bandra', 'Asia/Kolkata');

describe('buildLocationLookup', () => {
  const lookup = buildLocationLookup([DUBAI, MUMBAI]);

  it('uses the record Location zone', () => {
    expect(lookup.zoneFor('l-2')).toBe('Asia/Kolkata');
  });
  it('falls back to the first Location zone for no Location or an unknown one', () => {
    expect(lookup.zoneFor(null)).toBe('Asia/Dubai');
    expect(lookup.zoneFor(undefined)).toBe('Asia/Dubai');
    expect(lookup.zoneFor('l-unknown')).toBe('Asia/Dubai');
  });
  it('falls back to UTC with no Locations (for example the list was refused)', () => {
    expect(buildLocationLookup([]).zoneFor('l-1')).toBe('UTC');
  });
  it('names a Location, and returns nothing for an unknown one', () => {
    expect(lookup.nameOf('l-1')).toBe('Test Location Marina');
    expect(lookup.nameOf('l-unknown')).toBeUndefined();
    expect(lookup.nameOf(null)).toBeUndefined();
  });
});

describe('placeFor and ageOfMajorityFor (M1-19)', () => {
  const uae = { ...DUBAI, format_locale: 'en-AE', currency: 'AED', age_of_majority: 21 };
  const india = {
    ...MUMBAI,
    country_code: 'IN',
    format_locale: 'en-IN',
    currency: 'INR',
    age_of_majority: 18,
  };
  const lookup = buildLocationLookup([uae, india]);

  it('a place carries the zone and the regional format of the record Location', () => {
    expect(lookup.placeFor('l-2')).toEqual({ timeZone: 'Asia/Kolkata', formatLocale: 'en-IN' });
    expect(lookup.placeFor('l-1')).toEqual({ timeZone: 'Asia/Dubai', formatLocale: 'en-AE' });
  });
  it('no Location, or an unknown one, takes the first Location (the same fallback as the zone)', () => {
    expect(lookup.placeFor(null)).toEqual({ timeZone: 'Asia/Dubai', formatLocale: 'en-AE' });
    expect(lookup.placeFor('l-unknown')).toEqual({ timeZone: 'Asia/Dubai', formatLocale: 'en-AE' });
  });
  it('a known Location with no format tag keeps the language format, not another Location’s', () => {
    const plain = { ...MUMBAI, id: 'l-3' }; // no format_locale of its own
    const mixed = buildLocationLookup([india, plain]);
    expect(mixed.placeFor('l-3')).toEqual({ timeZone: 'Asia/Kolkata', formatLocale: null });
    expect(mixed.placeFor('l-unknown').formatLocale).toBe('en-IN'); // unknown: the first Location, like the zone
  });
  it('with no Locations the place is UTC and the language format', () => {
    expect(buildLocationLookup([]).placeFor('l-1')).toEqual({ timeZone: 'UTC', formatLocale: null });
  });
  it('the age of majority is that of the record Location, and unknown when there is none', () => {
    expect(lookup.ageOfMajorityFor('l-1')).toBe(21);
    expect(lookup.ageOfMajorityFor('l-2')).toBe(18);
    expect(lookup.ageOfMajorityFor(null)).toBeUndefined();
    expect(lookup.ageOfMajorityFor('l-unknown')).toBeUndefined();
    expect(buildLocationLookup([DUBAI]).ageOfMajorityFor('l-1')).toBeUndefined();
  });
});
