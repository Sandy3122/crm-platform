// Time zones for a picker (M15-S3), from what the browser already knows: no list of our own, no dependency.
//
// A zone is valid when the browser can format with it. That is the same test as the server's (`isTimeZone` in
// src/platform/locale/settings.ts), so a zone the server accepts is never refused here. It is not the same as being in
// `Intl.supportedValuesOf('timeZone')`: Chrome lists the old name `Asia/Calcutta` and leaves out `Asia/Kolkata`, which
// the country pack sends for India.
//
// Renamed zones are one choice. Every zone is keyed by the name the browser resolves it to (`resolvedOptions`), so
// `Asia/Kolkata` and `Asia/Calcutta` meet in one option; the value a form holds is never rewritten.
//
// Each option reads "Kolkata, India · GMT+5:30": the city from the zone's name (the modern spelling when the browser
// lists the old one), the country from `Intl.Locale#getTimeZones` and `Intl.DisplayNames`, and the offset as of today.
// Search matches all of that plus the zone's name and its old names ("calcutta", "gmt+5", "asia/kol").
// Kept free of React and of words, so it is easy to read and to test.

/** True when the browser can format dates with this zone (the server's own check). */
export function isValidTimeZone(zone: unknown): boolean {
  if (typeof zone !== 'string' || zone === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** [modern spelling, old spelling]: zones the standard renamed, which some browsers still list under the old name. */
const RENAMED: ReadonlyArray<readonly [string, string]> = [
  ['Asia/Kolkata', 'Asia/Calcutta'],
  ['Asia/Kathmandu', 'Asia/Katmandu'],
  ['Asia/Ho_Chi_Minh', 'Asia/Saigon'],
  ['Asia/Yangon', 'Asia/Rangoon'],
  ['Europe/Kyiv', 'Europe/Kiev'],
  ['America/Argentina/Buenos_Aires', 'America/Buenos_Aires'],
  ['America/Indiana/Indianapolis', 'America/Indianapolis'],
  ['America/Kentucky/Louisville', 'America/Louisville'],
  ['America/Nuuk', 'America/Godthab'],
  ['Atlantic/Faroe', 'Atlantic/Faeroe'],
  ['Africa/Asmara', 'Africa/Asmera'],
  ['Pacific/Chuuk', 'Pacific/Truk'],
  ['Pacific/Pohnpei', 'Pacific/Ponape'],
  ['Pacific/Kanton', 'Pacific/Enderbury'],
];

export interface ZoneOption {
  /** the browser's own name for the zone: the option's key */
  id: string;
  /** "Kolkata, India · GMT+5:30" */
  label: string;
  city: string;
  countryCode: string | null;
  /** the country's name in the active language, or '' */
  country: string;
  /** "GMT+5:30" */
  offset: string;
  /** lower-case, accent-free words the search looks in */
  haystack: string;
}

export interface ZoneIndex {
  /** every choice, by city (a zone the browser accepts but did not list joins when asked for with `optionFor`) */
  readonly options: readonly ZoneOption[];
  /** the option a zone name stands for (an old or a new name alike), or null when the browser cannot use the name */
  optionFor(zone: string): ZoneOption | null;
  /** the options of one country (an upper-case two-letter code), first the way the browser orders them */
  inCountry(code: string): readonly ZoneOption[];
}

const plain = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[_\s]+/g, ' ')
    .trim();

/** The browser's own name for a zone, or null when it cannot use it. */
function resolved(zone: string): string | null {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** "Asia/Calcutta" -> "Calcutta", "America/Argentina/Buenos_Aires" -> "Buenos Aires". */
const cityOf = (zone: string): string => (zone.split('/').pop() ?? zone).replace(/_/g, ' ');

/** The time zones of one region, by the browser's own table; empty where the browser does not have it. */
function zonesOfRegion(code: string): string[] {
  try {
    const locale = new Intl.Locale(`und-${code}`) as Intl.Locale & {
      getTimeZones?: () => string[] | undefined;
      timeZones?: string[];
    };
    const found = typeof locale.getTimeZones === 'function' ? locale.getTimeZones() : locale.timeZones;
    return Array.isArray(found) ? found : [];
  } catch {
    return [];
  }
}

let countryTable: Map<string, string> | null = null;
/** zone (the browser's name) -> country code, from every two-letter region the browser has zones for. Made once. */
function countryOfZone(): Map<string, string> {
  if (countryTable) return countryTable;
  const table = new Map<string, string>();
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (const a of letters)
    for (const b of letters) {
      const code = a + b;
      for (const zone of zonesOfRegion(code)) {
        const key = resolved(zone);
        if (key && !table.has(key)) table.set(key, code);
      }
    }
  countryTable = table;
  return table;
}

function regionName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * The browser's own name for a zone and its offset as of `now` ("GMT+5:30"; "GMT" at zero), from one formatter; null when
 * the browser cannot use the zone. The offset is '' where the browser has no offset names.
 */
function probe(zone: string, now: Date): { key: string; offset: string } | null {
  for (const style of ['shortOffset', 'longOffset'] as const) {
    try {
      const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: style });
      const part = f.formatToParts(now).find((p) => p.type === 'timeZoneName');
      return { key: f.resolvedOptions().timeZone, offset: part?.value ?? '' };
    } catch (e) {
      // a RangeError for the style leaves the next style; an unusable zone fails both
      if (!(e instanceof RangeError)) return null;
    }
  }
  const key = resolved(zone);
  return key ? { key, offset: '' } : null;
}

/** Isolates the offset so "GMT+5:30" keeps its own order inside a right-to-left sentence. */
const isolated = (s: string): string => (s ? `\u2068${s}\u2069` : '');

/**
 * Every choice the browser can offer, with the zones it does not list but accepts (a renamed zone, `extra`) folded into
 * the option they stand for. `locale` words the country names; `extra` are zones to make sure are choosable (the one a
 * form already holds, a country's zones).
 */
export function createZoneIndex(
  locale: string,
  now: Date = new Date(),
  extra: readonly string[] = [],
): ZoneIndex {
  const listed: string[] =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const countries = countryOfZone();
  const names = new Map<string, string>();
  const byKey = new Map<string, ZoneOption>();
  const olds = new Map<string, string[]>();
  for (const [modern, old] of RENAMED) {
    const key = resolved(old);
    if (!key) continue;
    names.set(key, modern);
    olds.set(key, [modern, old]);
  }

  let sorted: ZoneOption[] | null = null;
  const add = (zone: string): ZoneOption | null => {
    const seen = probe(zone, now);
    if (!seen) return null;
    const { key, offset } = seen;
    const have = byKey.get(key);
    if (have) return have;
    const code = countries.get(key) ?? null;
    const nice = names.get(key) ?? key;
    const city = cityOf(nice);
    const country = code ? regionName(code, locale) : '';
    const label = `${city}${country ? `, ${country}` : ''}${offset ? ` · ${isolated(offset)}` : ''}`;
    const haystack = plain(
      [city, country, code ? regionName(code, 'en') : '', key, nice, ...(olds.get(key) ?? []), offset].join(
        ' ',
      ),
    );
    const option: ZoneOption = { id: key, label, city, countryCode: code, country, offset, haystack };
    byKey.set(key, option);
    sorted = null;
    return option;
  };

  // "Etc/GMT+5" and friends have no city: left out, unless a form already holds one (`extra`)
  for (const zone of listed) if (!zone.startsWith('Etc/')) add(zone);
  add('UTC');
  for (const zone of extra) add(zone);

  return {
    get options() {
      sorted ??= [...byKey.values()].sort((a, b) => a.city.localeCompare(b.city, locale));
      return sorted;
    },
    optionFor: (zone) => {
      const key = resolved(zone);
      return key ? (byKey.get(key) ?? add(zone)) : null;
    },
    inCountry: (code) => {
      const out: ZoneOption[] = [];
      for (const zone of zonesOfRegion(code)) {
        const option = byKey.get(resolved(zone) ?? '');
        if (option && !out.includes(option)) out.push(option);
      }
      return out;
    },
  };
}

/**
 * The options for what was typed, best first: every word typed must be somewhere in the option's text; zones of the
 * `country` come before the rest, and a city that starts with the first word before one that only contains it.
 * Nothing typed gives every option, the country's first.
 */
export function findZones(index: ZoneIndex, typed: string, country?: string): ZoneOption[] {
  const words = plain(typed).split(' ').filter(Boolean);
  const all = words.join(' ');
  const first = new Set(country ? index.inCountry(country.toUpperCase()) : []);
  const hits = index.options.filter((o) => words.every((w) => o.haystack.includes(w)));
  // the whole text is the city or the country (0), starts either (1), or is only somewhere in the option (2)
  const fit = (o: ZoneOption): number => {
    if (!all) return 0;
    const city = plain(o.city);
    const named = plain(o.country);
    if (city === all || named === all) return 0;
    return city.startsWith(all) || named.startsWith(all) ? 1 : 2;
  };
  return hits
    .map((o, i) => ({ o, i, r: fit(o) + (first.has(o) ? 0 : 3) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.o);
}
