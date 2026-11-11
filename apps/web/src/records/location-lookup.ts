// The pure part of the Locations lookup (lookups.ts): an id-to-Location map and the time zone a screen uses for a
// record's Location. Relative imports only, so it runs in plain node (location-lookup.test.ts).

export interface LocationInfo {
  id: string;
  name: string;
  country_code: string;
  time_zone: string;
  phone_country: string;
}

export interface LocationLookup {
  byId: ReadonlyMap<string, LocationInfo>;
  /**
   * The IANA zone to show a record's times in: its Location's zone; for a record with no Location (or one the
   * caller cannot list) the first Location's zone; with no Locations at all, UTC. Never the browser's zone.
   */
  zoneFor: (locationId: string | null | undefined) => string;
  /** The Location's name, or undefined when the id is empty or unknown (the screen then omits the line). */
  nameOf: (locationId: string | null | undefined) => string | undefined;
}

export function buildLocationLookup(locations: readonly LocationInfo[]): LocationLookup {
  const byId = new Map(locations.map((l) => [l.id, l]));
  const fallback = locations[0]?.time_zone || 'UTC';
  return {
    byId,
    zoneFor: (id) => (id ? byId.get(id)?.time_zone : undefined) || fallback,
    nameOf: (id) => (id ? byId.get(id)?.name : undefined),
  };
}
