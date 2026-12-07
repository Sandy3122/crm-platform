// Script and language packs (PADR-053 as amended 2026-10-14; M8-04). Each pack is platform-owned data with its own
// version and its own name-search tests (test/search-packs.test.ts). A pack covers one way of writing names:
//   arabic-latin  Arabic names written in English letters (UAE): variant groups, the "Abd" compounds are folded in code
//   indian-latin  Indian names written in English letters (India): variant groups
//   arabic-script Arabic letters: normalisation only (scripts.ts), no cross-script matching (PADR-053)
//   devanagari    Devanagari letters (Hindi and other languages): normalisation only (NFKC)
// The first word of a group is the key every variant is stored and searched under. Changing any pack changes
// INDEX_VERSION; every search row carries the version it was written with, and the rebuild job (contact.search_rebuild)
// rewrites the rows of an older version. The groups are reviewed with the clinic before go-live
// (docs/status/SEARCH-VARIANT-SEED.md).

export type PackScript = 'latin' | 'arabic' | 'devanagari';

export interface NamePack {
  readonly id: string;
  readonly version: string;
  readonly script: PackScript;
  readonly description: string;
  /** variant groups; empty for a normalisation-only pack */
  readonly groups: readonly (readonly string[])[];
}

export const ARABIC_LATIN_PACK: NamePack = {
  id: 'arabic-latin',
  version: '2026-11-02.1',
  script: 'latin',
  description: 'Arabic names written in English letters',
  groups: [
    // Mohammed variants
    ['mohammed', 'muhammad', 'mohamed', 'mohammad', 'muhammed', 'mohamad', 'muhamed'],
    // Ahmed variants
    ['ahmed', 'ahmad', 'ahamed'],
    // Abdul / Abdel / Abdal (a lone first part; compounds are folded by foldCompounds)
    ['abdul', 'abdel', 'abdal', 'abd', 'abdool', 'abdoul'],
    // Rahman variants (second part of Abdul Rahman; compounds are folded, never mapped to the bare part)
    ['rahman', 'rahaman', 'rehman'],
    // Ali variants
    ['ali', 'aly'],
    // Omar variants
    ['omar', 'umar', 'umer'],
    // Yousef variants
    ['yousef', 'yousuf', 'youssef', 'yousif', 'yusuf', 'yussef', 'yosef', 'joseph'],
    // Ibrahim variants
    ['ibrahim', 'ibraheem', 'ebrahim'],
    // Hassan variants
    ['hassan', 'hasan', 'hasen'],
    // Hussein variants
    ['hussein', 'husain', 'hussain', 'husein', 'hossein'],
    // Khalid variants
    ['khalid', 'khaled'],
    // Karim variants
    ['karim', 'kareem', 'kariem'],
    // Nasser / Nasir variants
    ['nasser', 'nasir', 'naseer', 'nasr'],
    // Saleh variants
    ['saleh', 'salih', 'salah'],
    // Tariq variants
    ['tariq', 'tareq', 'tarek'],
    // Rashid variants
    ['rashid', 'rasheed'],
    // Faisal variants
    ['faisal', 'faisel', 'faysal'],
    // Bin / Ibn
    ['bin', 'ibn'],
    // Al- prefix variants
    ['al', 'el'],
    // Fatima variants
    ['fatima', 'fatimah', 'fatema', 'fatemah'],
    // Aisha variants
    ['aisha', 'aysha', 'ayesha', 'aesha'],
    // Khadija variants
    ['khadija', 'khadijah', 'khadeeja'],
    // Maryam variants
    ['maryam', 'mariam', 'maryem'],
    // Layla variants
    ['layla', 'laila', 'leila', 'leyla'],
  ],
};

export const INDIAN_LATIN_PACK: NamePack = {
  id: 'indian-latin',
  version: '2026-11-02.1',
  script: 'latin',
  description: 'Indian names written in English letters',
  groups: [
    // Suresh variants
    ['suresh', 'sureesh'],
    // Rajesh variants
    ['rajesh', 'rajeesh'],
    // Krishna variants
    ['krishna', 'krushna', 'krsna'],
    // Lakshmi variants
    ['lakshmi', 'laxmi', 'lakshamy'],
    // Ganesh variants
    ['ganesh', 'ganesha', 'ganesa'],
    // Vishnu variants
    ['vishnu', 'vishno', 'bisnu'],
    // Shiva variants
    ['shiva', 'shiv', 'siva'],
    // Priya variants
    ['priya', 'priyaa'],
    // Ramesh variants
    ['ramesh', 'rameesh'],
    // Venkatesh variants
    ['venkatesh', 'venkatheesh', 'venkatesa'],
    // Subramanian variants
    ['subramanian', 'subramaniam', 'subrahmaniam', 'subrahmanyam'],
    // Srinivas variants
    ['srinivas', 'shrinivas', 'sreenivas'],
    // Narasimha variants
    ['narasimha', 'narsimha', 'narasimhan'],
    // Anand variants
    ['anand', 'aanand'],
    // Patel variants
    ['patel', 'patil'],
  ],
};

export const ARABIC_SCRIPT_PACK: NamePack = {
  id: 'arabic-script',
  version: '2026-11-16.1',
  script: 'arabic',
  description: 'Arabic letters: diacritics and tatweel removed, alef, taa marbuta and alef maqsura unified',
  groups: [],
};

export const DEVANAGARI_PACK: NamePack = {
  id: 'devanagari',
  version: '2026-11-16.1',
  script: 'devanagari',
  description: 'Devanagari letters: Unicode NFKC, vowel signs kept',
  groups: [],
};

export const PACKS: readonly NamePack[] = [
  ARABIC_LATIN_PACK,
  INDIAN_LATIN_PACK,
  ARABIC_SCRIPT_PACK,
  DEVANAGARI_PACK,
];

/**
 * The engine's own version: raise it when the way rows are written changes (M8-02 added name_text; m8.2, M8 gap 7: mixed
 * scripts normalised per script run, and a Lead's row carries its Contact's hold).
 */
export const ENGINE_VERSION = 'm8.2';
/** The engine version before this one: its rows are still read while the rebuild rewrites them. */
const PREVIOUS_ENGINE_VERSION = 'm8.1';

const indexVersionOf = (engine: string) =>
  [`engine@${engine}`, ...PACKS.map((p) => `${p.id}@${p.version}`)].join('+');

/** What every search row is written with; a row with another value is rewritten by the rebuild job. */
export const INDEX_VERSION = indexVersionOf(ENGINE_VERSION);

/**
 * The versions free text and field filters read (M8 gap 7). Raising the engine version makes every row stale at once;
 * reading only the new version would leave free-text search empty until the rebuild jobs finish. The previous engine's
 * rows store single-script text exactly as this one does, so they keep matching meanwhile (mixed-script text matches
 * once its row is rewritten). A row marked stale (an empty version) matches neither.
 */
export const READABLE_INDEX_VERSIONS: readonly string[] = [
  INDEX_VERSION,
  indexVersionOf(PREVIOUS_ENGINE_VERSION),
];
