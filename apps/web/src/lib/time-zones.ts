// Time zones for a picker (M15-S3), from what the browser already knows: no list of our own, no dependency.
//
// A zone is valid when the browser can format with it. That is the same test as the server's (`isTimeZone` in
// src/platform/locale/settings.ts), so a zone the server accepts is never refused here. It is not the same as being in
// `Intl.supportedValuesOf('timeZone')`: Chrome lists the old name `Asia/Calcutta` and leaves out `Asia/Kolkata`, which
// the country pack sends for India.
//
// Renamed zones are one choice, decided by the table below in both directions (so Chrome, which lists the old names, and
// Firefox, which lists the new ones, give the same choices); what `resolvedOptions` says is only the backup for zones
// the table does not know. The choice sends the modern name (`Asia/Kolkata`); a form that already holds the old name
// keeps it until the person picks another zone.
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
  /** the option's key in the list */
  id: string;
  /** the zone name a form sends: the modern IANA name (Asia/Kolkata, not the browser's Asia/Calcutta) */
  value: string;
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
  /** every choice, by city; the first read builds them all (and the table of countries) */
  readonly options: readonly ZoneOption[];
  /** counts the options made so far: a list built from `options` or `findZones` is stale when it changes */
  readonly version: number;
  /**
   * The option a zone name stands for (an old or a new name alike), or null when the browser cannot use the name. A
   * country the zone is likely in (`hint`) saves building the table of countries to word it.
   */
  optionFor(zone: string, hint?: string): ZoneOption | null;
  /** the options of one country (an upper-case two-letter code), in the browser's order */
  inCountry(code: string): readonly ZoneOption[];
  /** builds everything now (call it when the browser is idle) */
  warm(): void;
}

/**
 * Words are lower-case, without accents, and split at anything that is not a letter, a digit or one of + - : / (so the
 * punctuation of an option's own text, "Kolkata, India · GMT+5:30", reads back as the words it was made of).
 */
export const plain = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+\-:/]+/gu, ' ')
    .trim();

/** The browser's own name for a zone, or null when it cannot use it. */
function resolved(zone: string): string | null {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

let renamedTable: { modern: Map<string, string>; old: Map<string, string> } | null = null;
/** both names of a renamed zone -> the modern one (when the browser can use it, else the old one) */
function renamed() {
  if (renamedTable) return renamedTable;
  const modern = new Map<string, string>();
  const old = new Map<string, string>();
  for (const [a, b] of RENAMED) {
    const use = isValidTimeZone(a) ? a : isValidTimeZone(b) ? b : null;
    if (!use) continue;
    modern.set(a, use);
    modern.set(b, use);
    old.set(use, use === a ? b : a);
  }
  renamedTable = { modern, old };
  return renamedTable;
}

/** The name a zone is known by here: the renamed table first, then what the browser resolves it to. */
function keyOf(zone: string): string | null {
  const { modern } = renamed();
  const hit = modern.get(zone);
  if (hit) return hit;
  const r = resolved(zone);
  return r ? (modern.get(r) ?? r) : null;
}

/** "Asia/Calcutta" -> "Calcutta", "America/Argentina/Buenos_Aires" -> "Buenos Aires". */
const cityOf = (zone: string): string => (zone.split('/').pop() ?? zone).replace(/_/g, ' ');

/** True where the browser can say which zones a country has (Chrome and Safari; Firefox cannot). */
const hasRegionZones = (): boolean =>
  typeof Intl.Locale === 'function' &&
  ('getTimeZones' in Intl.Locale.prototype || 'timeZones' in Intl.Locale.prototype);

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
/** zone name (as the browser's table spells it) -> country code, from every region the browser has zones for. Made once, on demand. */
function countryTableOnce(): Map<string, string> {
  if (countryTable) return countryTable;
  const table = new Map<string, string>();
  if (hasRegionZones()) {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const a of letters)
      for (const b of letters) {
        const code = a + b;
        for (const zone of zonesOfRegion(code)) if (!table.has(zone)) table.set(zone, code);
      }
  }
  countryTable = table;
  return table;
}

/** What one language needs to word the options: made once per language. */
interface Words {
  region: Intl.DisplayNames | null;
  english: Intl.DisplayNames | null;
  collator: Intl.Collator;
}
const wordsCache = new Map<string, Words>();
function wordsFor(locale: string): Words {
  const have = wordsCache.get(locale);
  if (have) return have;
  const names = (l: string): Intl.DisplayNames | null => {
    try {
      return new Intl.DisplayNames([l], { type: 'region' });
    } catch {
      return null;
    }
  };
  const words: Words = {
    region: names(locale),
    english: locale === 'en' ? null : names('en'),
    collator: new Intl.Collator(locale),
  };
  words.english ??= words.region;
  wordsCache.set(locale, words);
  return words;
}
const nameOf = (names: Intl.DisplayNames | null, code: string): string => {
  try {
    return names?.of(code) ?? code;
  } catch {
    return code;
  }
};

/**
 * The browser's own name for a zone and its offset as of `now` ("GMT+5:30"; "GMT" at zero), from one formatter; null when
 * the browser cannot use the zone. The offset is '' where the browser has no offset names.
 */
function probe(zone: string, now: Date): { resolved: string; offset: string } | null {
  for (const style of ['shortOffset', 'longOffset'] as const) {
    try {
      const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: style });
      const part = f.formatToParts(now).find((p) => p.type === 'timeZoneName');
      return { resolved: f.resolvedOptions().timeZone, offset: part?.value ?? '' };
    } catch (e) {
      // a RangeError for the style leaves the next style; an unusable zone fails both
      if (!(e instanceof RangeError)) return null;
    }
  }
  const r = resolved(zone);
  return r ? { resolved: r, offset: '' } : null;
}

/** Isolates the offset so "GMT+5:30" keeps its own order inside a right-to-left sentence. */
const isolated = (s: string): string => (s ? `\u2068${s}\u2069` : '');

/**
 * The choices for one language. Only the zones asked for are built until `options` (or `warm`) is read, so a form that
 * only shows a held zone does not pay for the whole list and the table of countries.
 */
export function createZoneIndex(locale: string, now: Date = new Date()): ZoneIndex {
  const words = wordsFor(locale);
  const byKey = new Map<string, ZoneOption>();
  let sorted: ZoneOption[] | null = null;
  let everything = false;
  let version = 0;

  const countryOf = (key: string, zone: string, hint?: string): string | null => {
    const spellings = [key, zone, renamed().old.get(key)].filter((x): x is string => Boolean(x));
    if (hint && hasRegionZones()) {
      const there = new Set(zonesOfRegion(hint.toUpperCase()));
      if (spellings.some((x) => there.has(x))) return hint.toUpperCase();
    }
    const table = countryTableOnce();
    for (const x of spellings) {
      const code = table.get(x);
      if (code) return code;
    }
    return null;
  };

  const add = (zone: string, hint?: string): ZoneOption | null => {
    const seen = probe(zone, now);
    if (!seen) return null;
    const { modern } = renamed();
    const key = modern.get(zone) ?? modern.get(seen.resolved) ?? seen.resolved;
    const have = byKey.get(key);
    if (have) return have;
    const { offset } = seen;
    const code = countryOf(key, zone, hint);
    const city = cityOf(key);
    const country = code ? nameOf(words.region, code) : '';
    const label = `${city}${country ? `, ${country}` : ''}${offset ? ` · ${isolated(offset)}` : ''}`;
    const haystack = plain(
      [
        city,
        country,
        code ? nameOf(words.english, code) : '',
        key,
        renamed().old.get(key) ?? '',
        offset,
      ].join(' '),
    );
    const option: ZoneOption = {
      id: key,
      value: key,
      label,
      city,
      countryCode: code,
      country,
      offset,
      haystack,
    };
    byKey.set(key, option);
    sorted = null;
    version += 1;
    return option;
  };

  const everyZone = () => {
    if (everything) return;
    everything = true;
    const listed: string[] =
      typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
    // "Etc/GMT+5" and friends have no city: left out
    for (const zone of listed) if (!zone.startsWith('Etc/')) add(zone);
    add('UTC');
  };

  return {
    get options() {
      everyZone();
      sorted ??= [...byKey.values()].sort((a, b) => words.collator.compare(a.city, b.city));
      return sorted;
    },
    get version() {
      return version;
    },
    optionFor: (zone, hint) => {
      const key = keyOf(zone);
      return key ? (byKey.get(key) ?? add(zone, hint)) : null;
    },
    inCountry: (code) => {
      const out: ZoneOption[] = [];
      for (const zone of zonesOfRegion(code.toUpperCase())) {
        const option = add(zone, code);
        if (option && !out.includes(option)) out.push(option);
      }
      return out;
    },
    warm: everyZone,
  };
}

const indexes = new Map<string, ZoneIndex>();
/** The index for a language, made once and kept (the options and the offsets are as of the first use). */
export function zoneIndexFor(locale: string): ZoneIndex {
  let have = indexes.get(locale);
  if (!have) {
    have = createZoneIndex(locale);
    indexes.set(locale, have);
  }
  return have;
}

/** "UTC+5:30" is "GMT+5:30" (the browser says GMT); a word that is only "utc" stays as it is. */
const asGmt = (w: string): string => (/^utc[+\-:\d]/.test(w) ? `gmt${w.slice(3)}` : w);

/**
 * The options for what was typed, best first: every word typed must be somewhere in the option's text; zones of the
 * `country` come before the rest, and a city or country that is what was typed comes before one that starts with it.
 * Nothing typed gives every option, the country's first.
 */
export function findZones(index: ZoneIndex, typed: string, country?: string): ZoneOption[] {
  const words = plain(typed).split(' ').filter(Boolean).map(asGmt);
  const all = words.join(' ');
  const first = new Set(country ? index.inCountry(country) : []);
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

/**
 * The one option that half-typed text means, or null when it could be several (or none). It is the only match, or the
 * only one whose city or country is exactly the text ("india" is one zone; "united states" is several).
 */
export function bestMatch(index: ZoneIndex, typed: string): ZoneOption | null {
  const q = plain(typed);
  if (!q) return null;
  const found = findZones(index, typed);
  if (found.length === 1) return found[0] ?? null;
  const exact = found.filter((o) => plain(o.city) === q || plain(o.country) === q);
  return exact.length === 1 ? (exact[0] ?? null) : null;
}
