// Script normalization (PADR-053 amended): Arabic and Indic script handling.
// Arabic: diacritics removed, tatweel removed, alef forms unified, taa marbuta and alef maqsura unified.
// Search stays within the script (no cross-script matching). Text that mixes scripts ("Mohammed محمد", a note in
// English with an Arabic name in it) is split into script runs and each run is normalised with its own pack (M8 gap 7),
// so a search in either script finds the part written in it.

// Arabic diacritics (tashkeel) to remove
const ARABIC_DIACRITICS = /[ً-ٰٟ]/g;
// Tatweel (kashida)
const TATWEEL = /ـ/g;

// Alef forms: all map to plain alef ا
const ALEF_FORMS: Record<string, string> = {
  آ: 'ا', // alef with madda
  أ: 'ا', // alef with hamza above
  إ: 'ا', // alef with hamza below
  ٱ: 'ا', // alef wasla
};
const ALEF_RE = /[آأإٱ]/g;

// Taa marbuta → haa; alef maqsura → yaa
const FINAL_FORMS: Record<string, string> = {
  ة: 'ه', // taa marbuta → haa
  ى: 'ي', // alef maqsura → yaa
};
const FINAL_RE = /[ةى]/g;

/** The Arabic pack's letter changes, without trimming (a run inside mixed text keeps its spaces). */
function arabicLetters(text: string): string {
  return text
    .normalize('NFKC')
    .replace(ARABIC_DIACRITICS, '')
    .replace(TATWEEL, '')
    .replace(ALEF_RE, (ch) => ALEF_FORMS[ch] ?? ch)
    .replace(FINAL_RE, (ch) => FINAL_FORMS[ch] ?? ch);
}

/** Normalize Arabic text for indexing and search. */
export function normalizeArabic(text: string): string {
  return arabicLetters(text).trim();
}

// Script detection ranges
const ARABIC_RANGE = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;
const DEVANAGARI_RANGE = /[ऀ-ॿ]/;
const TAMIL_RANGE = /[஀-௿]/;
const TELUGU_RANGE = /[ఀ-౿]/;
const KANNADA_RANGE = /[ಀ-೿]/;
const MALAYALAM_RANGE = /[ഀ-ൿ]/;
const BENGALI_RANGE = /[ঀ-৿]/;
const GUJARATI_RANGE = /[઀-૿]/;
const GURMUKHI_RANGE = /[਀-੿]/;

export type ScriptFamily = 'latin' | 'arabic' | 'indic';

/** Detect the dominant script family in a string. */
export function detectScript(text: string): ScriptFamily {
  if (ARABIC_RANGE.test(text)) return 'arabic';
  if (
    DEVANAGARI_RANGE.test(text) ||
    TAMIL_RANGE.test(text) ||
    TELUGU_RANGE.test(text) ||
    KANNADA_RANGE.test(text) ||
    MALAYALAM_RANGE.test(text) ||
    BENGALI_RANGE.test(text) ||
    GUJARATI_RANGE.test(text) ||
    GURMUKHI_RANGE.test(text)
  )
    return 'indic';
  return 'latin';
}

/** True when the text contains any Indic script characters. */
export function hasIndicScript(text: string): boolean {
  return detectScript(text) === 'indic';
}

/** True when the text contains any Arabic script characters. */
export function hasArabicScript(text: string): boolean {
  return detectScript(text) === 'arabic';
}

const INDIC_RANGES = [
  DEVANAGARI_RANGE,
  TAMIL_RANGE,
  TELUGU_RANGE,
  KANNADA_RANGE,
  MALAYALAM_RANGE,
  BENGALI_RANGE,
  GUJARATI_RANGE,
  GURMUKHI_RANGE,
];
const LETTER = /\p{L}/u;

/** The script of one character, or null for a neutral one (space, digit, punctuation, a combining mark, ZWJ). */
function scriptOfChar(ch: string): ScriptFamily | null {
  if (ARABIC_RANGE.test(ch)) return 'arabic';
  if (INDIC_RANGES.some((r) => r.test(ch))) return 'indic';
  return LETTER.test(ch) ? 'latin' : null;
}

/** One stretch of text in a single script; neutral characters belong to the run they stand in. */
export interface ScriptRun {
  readonly script: ScriptFamily;
  readonly text: string;
}

/**
 * Split text into script runs (M8 gap 7): a new run starts where a letter of another script starts. Spaces, digits and
 * punctuation stay in the run they follow (leading ones join the first run). Text with no letters is one Latin run, as
 * `detectScript` reads it. A single-script text is always exactly one run, so its normalisation is unchanged.
 */
export function scriptRuns(text: string): ScriptRun[] {
  const runs: ScriptRun[] = [];
  let script: ScriptFamily | null = null;
  let current = '';
  for (const ch of text) {
    const s = scriptOfChar(ch);
    if (s !== null && script !== null && s !== script) {
      runs.push({ script, text: current });
      current = '';
      script = s;
    } else if (script === null && s !== null) {
      script = s;
    }
    current += ch;
  }
  if (current.length > 0) runs.push({ script: script ?? 'latin', text: current });
  return runs;
}

/** One run with its own pack, without trimming. */
function normalizeRun(run: ScriptRun): string {
  switch (run.script) {
    case 'arabic':
      return arabicLetters(run.text);
    case 'indic':
      return run.text.normalize('NFKC');
    case 'latin':
      return run.text.normalize('NFKC').toLowerCase();
  }
}

/**
 * Normalize text according to its scripts for search indexing and for the query: each script run with its own pack
 * (Arabic letters unified, Indic NFKC, Latin NFKC + lowercase). Two runs written together without a space
 * ("محمدMohammed") are parted by one, so each is a word of its own.
 */
export function normalizeForScript(text: string): string {
  let out = '';
  for (const run of scriptRuns(text.normalize('NFKC'))) {
    const part = normalizeRun(run);
    if (out.length > 0 && !/\s$/u.test(out) && !/^\s/u.test(part)) out += ' ';
    out += part;
  }
  return out.trim();
}
