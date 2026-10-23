// Locale component without a database: packs, settings checks, phone numbers, hours across daylight saving.
import { describe, expect, it } from 'vitest';
import {
  expandHours,
  findPack,
  type LocalePack,
  LocaleValidationError,
  lastDigitsKey,
  normalizePhone,
  PACK_AE,
  PACK_IN,
  seedSettings,
  validateSettings,
  zonedToUtc,
} from '../src/platform/locale/index.ts';
import { PACK_TEST_NORTH, PACK_TEST_SOUTH } from './support/locale-packs.ts';

const iso = (d: Date) => d.toISOString();

describe('country packs', () => {
  for (const pack of [PACK_IN, PACK_AE] as LocalePack[]) {
    it(`${pack.countryCode}: every value has a source and a review status`, () => {
      for (const key of Object.keys(pack.defaults)) {
        const fact = pack.sources[key as keyof typeof pack.sources];
        expect(fact, key).toBeDefined();
        expect(fact.source.length, key).toBeGreaterThan(5);
        expect(['reviewed', 'draft', 'owner-confirm']).toContain(fact.status);
      }
    });

    it(`${pack.countryCode}: its defaults pass the same checks a tenant's edits pass`, () => {
      expect(() => seedSettings(pack)).not.toThrow();
    });

    it(`${pack.countryCode}: the legal value is marked for the owner's team`, () => {
      expect(pack.sources.ageOfMajority.status).toBe('owner-confirm');
    });

    it(`${pack.countryCode}: a seeded copy never changes the pack`, () => {
      const s = seedSettings(pack);
      s.holidays.push({ date: '05-05', name: 'Clinic day' });
      s.businessHours.length = 0;
      expect(pack.defaults.holidays.some((h) => h.name === 'Clinic day')).toBe(false);
      expect(pack.defaults.businessHours.length).toBeGreaterThan(0);
    });
  }

  it('finds the two shipped packs and nothing else; test packs are not registered', () => {
    expect(findPack('IN')).toBe(PACK_IN);
    expect(findPack('AE')).toBe(PACK_AE);
    expect(findPack('DE')).toBeUndefined();
    expect(findPack('US')).toBeUndefined();
    expect(findPack('AU')).toBeUndefined();
  });
});

describe('settings checks', () => {
  const good = () => seedSettings(PACK_AE);
  const problems = (change: Record<string, unknown>): string[] => {
    try {
      validateSettings({ ...good(), ...change });
      return [];
    } catch (e) {
      if (e instanceof LocaleValidationError) return e.errors.map((x) => `${x.field}:${x.code}`);
      throw e;
    }
  };

  it('accepts a tenant editing every value', () => {
    expect(
      problems({
        timeZone: 'Europe/London',
        phoneCountry: 'GB',
        currency: 'GBP',
        formatLocale: 'en-GB',
        emergencyNumber: '999',
        ageOfMajority: 18,
        whatsappStorageRegion: null,
        holidays: [
          { date: '2027-02-12', name: 'Clinic closed' },
          { date: '02-29', name: 'Leap day' },
        ],
        businessHours: [
          { day: 1, open: '08:00', close: '12:00' },
          { day: 1, open: '14:00', close: '18:00' },
        ],
      }),
    ).toEqual([]);
  });

  it('rejects values that would break later features', () => {
    expect(problems({ timeZone: 'Mars/Base' })).toEqual(['timeZone:invalid']);
    expect(problems({ currency: 'dirham' })).toEqual(['currency:invalid']);
    expect(problems({ phoneCountry: 'uae' })).toEqual(['phoneCountry:invalid']);
    expect(problems({ emergencyNumber: 'call us' })).toEqual(['emergencyNumber:invalid']);
    expect(problems({ ageOfMajority: 3 })).toEqual(['ageOfMajority:invalid']);
    expect(problems({ formatLocale: 'not a locale!' })).toEqual(['formatLocale:invalid']);
    expect(problems({ holidays: [{ date: '2026-02-30', name: 'x' }] })).toEqual(['holidays[0].date:invalid']);
    expect(problems({ businessHours: [{ day: 1, open: '18:00', close: '09:00' }] })).toEqual([
      'businessHours[0]:open_after_close',
    ]);
    expect(problems({ businessHours: [{ day: 8, open: '09:00', close: '10:00' }] })).toEqual([
      'businessHours[0].day:invalid',
    ]);
    expect(
      problems({
        businessHours: [
          { day: 2, open: '09:00', close: '13:00' },
          { day: 2, open: '12:00', close: '15:00' },
        ],
      }),
    ).toEqual(['businessHours.day2:overlap']);
  });

  it('rejects things that are not an object at all', () => {
    expect(() => validateSettings(null)).toThrow(LocaleValidationError);
    expect(() => validateSettings('x')).toThrow(LocaleValidationError);
  });
});

describe('phone numbers', () => {
  it('reads every local form of a UAE number as one E.164 number', () => {
    for (const raw of ['050 123 4567', '0501234567', '+971 50 123 4567', '00971501234567'])
      expect(normalizePhone(raw, 'AE')?.e164, raw).toBe('+971501234567');
  });

  it('reads Indian numbers, and a foreign number keeps its own country', () => {
    expect(normalizePhone('098765 43210', 'IN')?.e164).toBe('+919876543210');
    expect(normalizePhone('+91 98765 43210', 'IN')?.e164).toBe('+919876543210');
    expect(normalizePhone('+91 98765 43210', 'AE')?.e164).toBe('+919876543210');
  });

  it('refuses text that is not a valid number', () => {
    expect(normalizePhone('abc', 'AE')).toBeNull();
    expect(normalizePhone('123', 'AE')).toBeNull();
    expect(normalizePhone('0501234567', 'xx')).toBeNull();
  });

  it('gives reversed digits and a last-digits key from 6 digits', () => {
    expect(normalizePhone('0501234567', 'AE')?.reversedDigits).toBe('765432105179');
    expect(lastDigitsKey('23-4567')).toBe('765432');
    expect(lastDigitsKey('12345')).toBeNull();
    expect('765432105179'.startsWith(lastDigitsKey('234567') ?? 'x')).toBe(true);
  });
});

describe('hours on a local calendar date', () => {
  const day7 = (open: string, close: string) => [{ day: 7, open, close }];

  it('a plain day: Dubai has no daylight saving', () => {
    const s = seedSettings(PACK_AE);
    const [i] = expandHours('2026-10-23', s.businessHours, s.holidays, s.timeZone); // a Friday
    expect(i && [iso(i.start), iso(i.end)]).toEqual(['2026-10-23T05:00:00.000Z', '2026-10-23T14:00:00.000Z']);
  });

  it('is closed on a holiday of the tenant, and on a day with no hours', () => {
    const s = seedSettings(PACK_AE);
    expect(expandHours('2026-12-02', s.businessHours, s.holidays, s.timeZone)).toEqual([]);
    expect(expandHours('2026-10-25', s.businessHours, s.holidays, s.timeZone)).toEqual([]); // Sunday
    const own = [...s.holidays, { date: '2026-10-23', name: 'Clinic day' }];
    expect(expandHours('2026-10-23', s.businessHours, own, s.timeZone)).toEqual([]);
  });

  it('north zone: the day clocks go forward is one hour shorter, and the day they go back is longer', () => {
    const z = PACK_TEST_NORTH.defaults.timeZone;
    const [fwd] = expandHours('2026-03-08', day7('00:00', '04:00'), [], z);
    expect(fwd && [iso(fwd.start), iso(fwd.end)]).toEqual([
      '2026-03-08T05:00:00.000Z',
      '2026-03-08T08:00:00.000Z',
    ]);
    const [back] = expandHours('2026-11-01', day7('00:00', '04:00'), [], z);
    expect(back && [iso(back.start), iso(back.end)]).toEqual([
      '2026-11-01T04:00:00.000Z',
      '2026-11-01T09:00:00.000Z',
    ]);
  });

  it('south zone: the same, at the other times of year', () => {
    const z = PACK_TEST_SOUTH.defaults.timeZone;
    const [back] = expandHours('2026-04-05', day7('00:00', '06:00'), [], z);
    expect(back && [iso(back.start), iso(back.end)]).toEqual([
      '2026-04-04T13:00:00.000Z',
      '2026-04-04T20:00:00.000Z',
    ]);
    const [fwd] = expandHours('2026-10-04', day7('00:00', '06:00'), [], z);
    expect(fwd && [iso(fwd.start), iso(fwd.end)]).toEqual([
      '2026-10-03T14:00:00.000Z',
      '2026-10-03T19:00:00.000Z',
    ]);
  });

  it('the same wall-clock hours sit at different UTC times before and after the change', () => {
    const z = PACK_TEST_NORTH.defaults.timeZone;
    const mon = [{ day: 1, open: '09:00', close: '17:00' }];
    const [before] = expandHours('2026-03-02', mon, [], z); // winter time
    const [after] = expandHours('2026-03-09', mon, [], z); // summer time
    expect(before && iso(before.start)).toBe('2026-03-02T14:00:00.000Z');
    expect(after && iso(after.start)).toBe('2026-03-09T13:00:00.000Z');
  });

  it('a time that does not exist moves forward; a time that happens twice means the first', () => {
    const z = PACK_TEST_NORTH.defaults.timeZone;
    expect(iso(zonedToUtc(2026, 3, 8, 2, 30, z))).toBe('2026-03-08T07:30:00.000Z'); // 03:30 summer time
    expect(iso(zonedToUtc(2026, 11, 1, 1, 30, z))).toBe('2026-11-01T05:30:00.000Z'); // the first 01:30
  });

  it('the same two rules hold east of UTC (southern hemisphere), where the offset is positive', () => {
    const z = PACK_TEST_SOUTH.defaults.timeZone;
    // 2026-10-04 02:00 -> 03:00: 02:30 does not exist and means 03:30 summer time (16:30 UTC the day before)
    expect(iso(zonedToUtc(2026, 10, 4, 2, 30, z))).toBe('2026-10-03T16:30:00.000Z');
    // 2026-04-05 03:00 -> 02:00: 02:30 happens twice; the first is still summer time (15:30 UTC the day before)
    expect(iso(zonedToUtc(2026, 4, 5, 2, 30, z))).toBe('2026-04-04T15:30:00.000Z');
    // outside the change hours nothing moves
    expect(iso(zonedToUtc(2026, 4, 5, 4, 0, z))).toBe('2026-04-04T18:00:00.000Z');
  });
});
