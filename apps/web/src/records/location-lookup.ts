// The pure part of the Locations lookup (lookups.ts): an id-to-Location map and the time zone a screen uses for a
// record's Location. Relative imports only, so it runs in plain node (location-lookup.test.ts).

import type { Place } from '../lib/format';

export interface LocationInfo {
  id: string;
  name: string;
  country_code: string;
  time_zone: string;
  phone_country: string;
  /** the Location's own values (null when it has none): BCP 47 format tag, ISO 4217 currency, age of majority */
  format_locale?: string | null;
  currency?: string | null;
  age_of_majority?: number | null;
}

export interface LocationLookup {
  /**
   * Where a record belongs, for the date and money helpers: the zone of `zoneFor` and the Location's regional
   * formats. Same fallback as `zoneFor` (first Location, else UTC and the language's own format).
   */
  placeFor: (locationId: string | null | undefined) => Place;
  byId: ReadonlyMap<string, LocationInfo>;
  /**
   * The IANA zone to show a record's times in: its Location's zone; for a record with no Location (or one the
   * caller cannot list) the first Location's zone; with no Locations at all, UTC. Never the browser's zone.
   */
  zoneFor: (locationId: string | null | undefined) => string;
  /** The Location's name, or undefined when the id is empty or unknown (the screen then omits the line). */
  nameOf: (locationId: string | null | undefined) => string | undefined;
  /** The age of majority of the Location (18 in India, 21 in the UAE by default), or undefined when not known. */
  ageOfMajorityFor: (locationId: string | null | undefined) => number | undefined;
}

export function buildLocationLookup(locations: readonly LocationInfo[]): LocationLookup {
  const byId = new Map(locations.map((l) => [l.id, l]));
  const fallback = locations[0]?.time_zone || 'UTC';
  const zoneFor = (id: string | null | undefined) => (id ? byId.get(id)?.time_zone : undefined) || fallback;
  // like the zone, a missing or unknown Location takes the first Location's format; a KNOWN Location with no format
  // tag of its own keeps the language's format (never another Location's)
  const formatLocaleFor = (id: string | null | undefined) => {
    const own = id ? byId.get(id) : undefined;
    return own ? (own.format_locale ?? null) : (locations[0]?.format_locale ?? null);
  };
  return {
    byId,
    placeFor: (id) => ({ timeZone: zoneFor(id), formatLocale: formatLocaleFor(id) }),
    zoneFor,
    nameOf: (id) => (id ? byId.get(id)?.name : undefined),
    ageOfMajorityFor: (id) => (id ? (byId.get(id)?.age_of_majority ?? undefined) : undefined),
  };
}
