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
