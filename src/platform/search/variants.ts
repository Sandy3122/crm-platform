// Name variant dictionary (PADR-053 amended): maps Arabic and Indian name variants written in English
// letters to one canonical key. Platform-owned, versioned. A change rebuilds the search table.
// The dictionary is used at index time (writeSearchRow) and at query time (findCandidates) so that
// "Mohammed" and "Muhammad" both resolve to the same key and match each other.

export const VARIANT_VERSION = '2026-10-23.1';

type VariantMap = ReadonlyMap<string, string>;

function buildMap(groups: readonly string[][]): VariantMap {
  const m = new Map<string, string>();
  for (const group of groups) {
    const canonical = (group[0] as string).toLowerCase();
    for (const v of group) m.set(v.toLowerCase(), canonical);
  }
  return m;
}

const ARABIC_NAME_GROUPS: readonly string[][] = [
  // Mohammed variants
  ['mohammed', 'muhammad', 'mohamed', 'mohammad', 'muhammed', 'mohamad', 'muhamed'],
  // Ahmed variants
  ['ahmed', 'ahmad', 'ahamed'],
  // Abdul / Abdel / Abd al
  ['abdul', 'abdel', 'abd al', 'abd-al', 'abdal'],
  // Rahman variants
  ['rahman', 'abdulrahman', 'abdel rahman', 'abd al-rahman', 'abdalrahman', 'abdulrahaman'],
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
  // Al- prefix variants (processed separately too)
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
];

const INDIAN_NAME_GROUPS: readonly string[][] = [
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
];

const arabicMap = buildMap(ARABIC_NAME_GROUPS);
const indianMap = buildMap(INDIAN_NAME_GROUPS);

/** Resolve one name token to its canonical variant key, or return it unchanged. */
export function resolveVariant(token: string): string {
  const lower = token.toLowerCase();
  return arabicMap.get(lower) ?? indianMap.get(lower) ?? lower;
}

/**
 * Expand a full name into its variant-resolved keys. Each word is resolved individually;
 * the result is the resolved words joined, plus the original (for prefix matching).
 * Returns an array of keys to store in name_keys.
 */
export function expandNameKeys(name: string): string[] {
  const norm = name.normalize('NFKC').toLowerCase().trim();
  if (norm.length === 0) return [];

  const tokens = norm.split(/[\s\-']+/).filter((t) => t.length > 0);
  const resolved = tokens.map(resolveVariant);

  const keys = new Set<string>();
  keys.add(norm);
  keys.add(resolved.join(' '));
  for (const t of resolved) keys.add(t);
  for (const t of tokens) keys.add(t);

  return [...keys].filter((k) => k.length > 0);
}

/** Resolve a search query term the same way, so a query for "Muhammad" matches "Mohammed". */
export function resolveQueryTerm(term: string): string[] {
  const norm = term.normalize('NFKC').toLowerCase().trim();
  const tokens = norm.split(/[\s\-']+/).filter((t) => t.length > 0);
  const resolved = tokens.map(resolveVariant);

  const terms = new Set<string>();
  terms.add(norm);
  terms.add(resolved.join(' '));
  for (const t of resolved) terms.add(t);

  return [...terms].filter((t) => t.length > 0);
}
