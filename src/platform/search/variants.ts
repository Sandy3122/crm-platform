// Name variant dictionary (PADR-053 amended): maps Arabic and Indian name variants written in English
// letters to one canonical key. Platform-owned, versioned. A change rebuilds the search table.
// The dictionary is used at index time (writeSearchRow) and at query time (findCandidates) so that
// "Mohammed" and "Muhammad" both resolve to the same key and match each other.
//
// Compound "Abd" names (S17-30): "Abdul Rahman", "Abdulrahman", "Abdel Rahman", "Abd al-Rahman" are one name
// written four ways. Both sides fold them into one token, `abdul` + the resolved second part ("abdulrahman"), so
// they find each other and a plain "Rahman" does not match a query for "Abdulrahman".

export const VARIANT_VERSION = '2026-11-02.1';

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

/**
 * Particles: joining words that are part of a name but say nothing about who it is. The erasure sweep
 * (`%term%`) skips them as stand-alone terms, or a sweep for "Al Noor" would list every record with "al" in it.
 */
export const PARTICLES: ReadonlySet<string> = new Set(['al', 'el', 'ul', 'bin', 'ibn', 'bint', 'abu']);

/** Resolve one name token to its canonical variant key, or return it unchanged. */
export function resolveVariant(token: string): string {
  const lower = token.toLowerCase();
  return arabicMap.get(lower) ?? indianMap.get(lower) ?? lower;
}

const ABD_FIRST = new Set(['abd', 'abdul', 'abdel', 'abdal', 'abdool', 'abdoul']);
const ABD_LINK = new Set(['al', 'el', 'ul']);
// one written-together compound: abd/abdul/abdel/abdal (+ optional al/el/ul) + a second part of 3+ letters
const ABD_JOINED = /^(?:abdul|abdel|abdal|abdool|abdoul|abd)(?:al|el|ul)?([a-z]{3,})$/;

/** Split a name into tokens (spaces, hyphens, apostrophes). */
function splitTokens(norm: string): string[] {
  return norm.split(/[\s\-']+/).filter((t) => t.length > 0);
}

/**
 * Fold "Abd" compounds into one canonical token `abdul<second part>`, whichever way they are written
 * ("abdul rahman", "abd al-rahman", "abdelrahman"); other tokens pass through unchanged.
 */
export function foldCompounds(tokens: readonly string[]): { tokens: string[]; compounds: string[] } {
  const out: string[] = [];
  const compounds: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (ABD_FIRST.has(t)) {
      let j = i + 1;
      if (j < tokens.length && ABD_LINK.has(tokens[j] as string)) j++;
      const second = tokens[j];
      if (second !== undefined && !ABD_FIRST.has(second)) {
        const c = `abdul${resolveVariant(second)}`;
        out.push(c);
        compounds.push(c);
        i = j;
        continue;
      }
    }
    const m = ABD_JOINED.exec(t);
    if (m && !ABD_FIRST.has(t)) {
      const c = `abdul${resolveVariant(m[1] as string)}`;
      out.push(c);
      compounds.push(c);
      continue;
    }
    out.push(t);
  }
  return { tokens: out, compounds };
}

/**
 * Expand a full name into its variant-resolved keys. Each word is resolved individually;
 * the result is the resolved words joined, plus the original (for prefix matching), plus each folded
 * compound and its two parts (so "abdul" and "rahman" still find an "Abdulrahman").
 * Returns an array of keys to store in name_keys.
 */
export function expandNameKeys(name: string): string[] {
  const norm = name.normalize('NFKC').toLowerCase().trim();
  if (norm.length === 0) return [];

  const tokens = splitTokens(norm);
  const folded = foldCompounds(tokens);
  const resolved = folded.tokens.map(resolveVariant);

  const keys = new Set<string>();
  keys.add(norm);
  keys.add(resolved.join(' '));
  for (const t of resolved) keys.add(t);
  for (const t of tokens) keys.add(resolveVariant(t));
  for (const t of tokens) keys.add(t);
  for (const c of folded.compounds) {
    keys.add('abdul');
    keys.add(c.slice('abdul'.length));
  }

  return [...keys].filter((k) => k.length > 0);
}

/**
 * Resolve a search query into the tokens that must ALL match (each as a prefix of some stored key), so
 * "mohammed ali" finds only records holding both names and "Muhammad" matches "Mohammed".
 */
export function resolveQueryTerm(term: string): string[] {
  const norm = term.normalize('NFKC').toLowerCase().trim();
  const folded = foldCompounds(splitTokens(norm));
  return [...new Set(folded.tokens.map(resolveVariant))].filter((t) => t.length > 0);
}
