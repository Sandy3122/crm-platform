// M8-04 (PADR-053 amendment: script and language packs, "each proven", "name search proofs per supported script").
// Every pack is versioned data with its own name-search test; a variant belongs to one group of one pack only; the
// index version names every pack, so a change to any pack makes the rebuild job rewrite the rows.
import { describe, expect, it } from 'vitest';
import { INDEX_VERSION, PACKS } from '../src/platform/search/index.ts';
import { normalizeArabic, normalizeForScript } from '../src/platform/search/scripts.ts';
import { expandNameKeys, resolveQueryTerm } from '../src/platform/search/variants.ts';

/** a stored name is found by a query when every query word is a prefix of one of its keys */
const finds = (stored: string, query: string) => {
  const keys = expandNameKeys(stored);
  return resolveQueryTerm(query).every((w) =>
    keys.some((k) => k.split(' ').some((part) => part.startsWith(w))),
  );
};

describe('pack structure', () => {
  it('four packs with an id, a dated version and a script; the index version names each one', () => {
    expect(PACKS.map((p) => p.id)).toEqual(['arabic-latin', 'indian-latin', 'arabic-script', 'devanagari']);
    for (const p of PACKS) {
      expect(p.version).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
      expect(INDEX_VERSION).toContain(`${p.id}@${p.version}`);
    }
    expect(INDEX_VERSION).toMatch(/^engine@/);
  });

  it('every variant is lower case and belongs to exactly one group of one pack', () => {
    const owner = new Map<string, string>();
    for (const p of PACKS) {
      for (const g of p.groups) {
        for (const v of g) {
          expect(v).toBe(v.toLowerCase());
          expect(owner.get(v), `${v} is in two groups`).toBeUndefined();
          owner.set(v, `${p.id}:${g[0]}`);
        }
      }
    }
  });
});

describe('arabic-latin: Arabic names in English letters', () => {
  it.each([
    ['Mohammed Al Noor', 'muhammad'],
    ['Muhammad Haddad', 'mohamed'],
    ['Abdul Rahman Saleh', 'abdulrahman'],
    ['Abdulrahman Saleh', 'abdel rahman'],
    ['Yousef Khoury', 'yusuf'],
    ['Fatimah Nasr', 'fatima'],
  ])('%s is found by %s', (stored, query) => expect(finds(stored, query)).toBe(true));

  it('a plain second part does not find a compound name', () => {
    expect(finds('Abdulrahman Saleh', 'rahman ali')).toBe(false);
  });
});

describe('indian-latin: Indian names in English letters', () => {
  it.each([
    ['Lakshmi Iyer', 'laxmi'],
    ['Krishna Rao', 'krushna'],
    ['Subramaniam Nair', 'subramanian'],
    ['Shrinivas Menon', 'srinivas'],
    ['Siva Pillai', 'shiva'],
  ])('%s is found by %s', (stored, query) => expect(finds(stored, query)).toBe(true));

  it('different names stay different', () => {
    expect(finds('Suresh Patel', 'ramesh')).toBe(false);
  });
});

describe('arabic-script: normalisation only', () => {
  it('hamza forms, diacritics and tatweel do not change the key', () => {
    expect(normalizeArabic('أحمد')).toBe(normalizeArabic('احمد'));
    expect(normalizeArabic('مُحَمَّد')).toBe('محمد');
    expect(normalizeArabic('محـــمد')).toBe('محمد');
    expect(normalizeArabic('فاطمة')).toBe(normalizeArabic('فاطمه'));
  });

  it('there are no cross-script variants (PADR-053): an Arabic name has no Latin key', () => {
    expect(expandNameKeys('محمد').some((k) => /[a-z]/.test(k))).toBe(false);
  });
});

describe('devanagari: normalisation only', () => {
  it('composed and decomposed forms give one key; vowel signs are kept', () => {
    const composed = 'क़'; // U+0958
    const decomposed = 'क़'; // U+0915 U+093C
    expect(normalizeForScript(composed)).toBe(normalizeForScript(decomposed));
    expect(normalizeForScript('सुरेश')).toBe('सुरेश');
  });
});
