// Script normalization (PADR-053 amended): Arabic and Indic script handling.
// Arabic: diacritics removed, tatweel removed, alef forms unified, taa marbuta and alef maqsura unified.
// Search stays within the script (no cross-script matching).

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

/** Normalize Arabic text for indexing and search. */
export function normalizeArabic(text: string): string {
  return text
    .normalize('NFKC')
    .replace(ARABIC_DIACRITICS, '')
    .replace(TATWEEL, '')
    .replace(ALEF_RE, (ch) => ALEF_FORMS[ch] ?? ch)
    .replace(FINAL_RE, (ch) => FINAL_FORMS[ch] ?? ch)
    .trim();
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

/**
 * Normalize text according to its script for search indexing.
 * Arabic text gets Arabic normalization; Latin gets NFKC + lowercase; Indic gets NFKC.
 */
export function normalizeForScript(text: string): string {
  const script = detectScript(text);
  switch (script) {
    case 'arabic':
      return normalizeArabic(text);
    case 'indic':
      return text.normalize('NFKC').trim();
    case 'latin':
      return text.normalize('NFKC').toLowerCase().trim();
  }
}
