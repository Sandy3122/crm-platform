// Website tracking page (M15-S7-5): the two things a wrong word or rule would turn into a silent mistake. Plain node.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkValues,
  EMPTY_VALUES,
  PATTERN_PROBLEMS,
  PRESETS,
  parseNumbers,
  patchOf,
  SITE_ID_SHORT_BELOW,
  type WaValues,
} from './website-tracking-rules';
import { patternProblemWords } from './website-tracking-words';

describe('the words for a refused pattern', () => {
  it('every problem the API can answer has its own plain sentence, never the bare code or a raw placeholder', () => {
    const sentences = PATTERN_PROBLEMS.map((p) => patternProblemWords(p));
    expect(new Set(sentences).size).toBe(PATTERN_PROBLEMS.length);
    PATTERN_PROBLEMS.forEach((code, i) => {
      expect(sentences[i], code).not.toContain(code);
      expect(sentences[i], code).not.toMatch(/\{[a-z]+\}/);
      expect(sentences[i]?.length, code).toBeGreaterThan(20);
    });
  });
});

describe('the setup form rules', () => {
  const site = (over: Partial<WaValues>): WaValues => ({ ...EMPTY_VALUES, ...over });

  it('ask for the ID place only in the mode that uses it, read numbers as typed, send only what changed, and keep the presets the server has', () => {
    // site_id needs a readable name and a pattern; the other modes keep a half-typed place without complaint
    expect(checkValues(site({ mode: 'site_id' })).map((p) => p.field)).toEqual(['name']);
    expect(
      checkValues(site({ mode: 'site_id', source: 'cookie', name: 'visitor id' })).map((p) => p.field),
    ).toEqual(['name']);
    expect(
      checkValues(site({ mode: 'site_id', source: 'cookie', name: '_vid', pattern: '' })).map((p) => p.field),
    ).toEqual(['pattern']);
    expect(checkValues(site({ mode: 'auto', name: 'visitor id' }))).toEqual([]);
    // numbers: a plus, spaces and dashes are read away; a line that is not a number is named back
    expect(parseNumbers('+971 50-123 4567\n971501234567, 0123').numbers).toEqual(['971501234567']);
    expect(checkValues(site({ numbers: '12ab' })).map((p) => p.field)).toEqual(['numbers']);
    expect(
      checkValues(
        site({ numbers: Array.from({ length: 11 }, (_, i) => `97150123${4000 + i}`).join('\n') }),
      ).map((p) => p.field),
    ).toEqual(['numbers']);
    // only the change goes out; nothing changed sends nothing; the saved place is not resent for a mode change
    const base = site({ mode: 'marked' });
    expect(patchOf(base, base)).toBeNull();
    expect(patchOf(site({ mode: 'auto' }), base)).toEqual({ mode: 'auto' });
    expect(patchOf(site({ numbers: '971501234567' }), base)).toEqual({ numbers: ['971501234567'] });
    const saved = site({ mode: 'auto', source: 'cookie', name: '_vid' });
    expect(patchOf({ ...saved, mode: 'site_id' }, saved)).toEqual({ mode: 'site_id' });
    expect(patchOf(site({ mode: 'site_id', name: '_vid' }), base)?.site_id).toEqual({
      source: 'local_storage',
      name: '_vid',
      pattern: PRESETS[0]?.pattern,
    });
    // the presets are the server's (the web app never imports the server, so the file is read)
    const server = readFileSync(
      new URL('../../../../../src/platform/inbound/site-id-pattern.ts', import.meta.url),
      'utf8',
    );
    for (const p of PRESETS)
      expect(server, p.id).toContain(`pattern: '${p.pattern.replaceAll('\\', '\\\\')}'`);
    expect(server).toContain(`export const SITE_ID_SHORT_BELOW = ${SITE_ID_SHORT_BELOW};`);
  });
});
