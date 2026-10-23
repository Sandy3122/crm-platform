// Test-only packs in zones that change their clocks (India and the UAE do not). Never registered with findPack.
import type { LocalePack } from '../../src/platform/locale/index.ts';
import { PACK_IN } from '../../src/platform/locale/index.ts';

const testPack = (countryCode: string, timeZone: string): LocalePack => ({
  ...structuredClone(PACK_IN),
  countryCode,
  version: 'test',
  defaults: { ...structuredClone(PACK_IN.defaults), timeZone, phoneCountry: countryCode, holidays: [] },
});

/** Northern hemisphere: clocks go forward 2026-03-08 and back 2026-11-01. */
export const PACK_TEST_NORTH = testPack('US', 'America/New_York');
/** Southern hemisphere: clocks go back 2026-04-05 and forward 2026-10-04. */
export const PACK_TEST_SOUTH = testPack('AU', 'Australia/Sydney');
