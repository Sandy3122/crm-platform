// UI0-09 / PADR-070 §7: route params are IDs only, so no name, phone, e-mail or search text can reach a URL.
// Reads router.tsx as text so every route added later is checked without starting a browser.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./router.tsx', import.meta.url), 'utf8');
const paths = [...source.matchAll(/path:\s*'([^']*)'/g)].map((m) => m[1] ?? '');

describe('route params', () => {
  it('finds the routes (the check is not empty)', () => {
    expect(paths).toEqual(expect.arrayContaining(['sign-in', 'patients', 'today']));
  });

  it('every dynamic segment is an id (:id or :somethingId), with no splats or query-bearing paths', () => {
    for (const p of paths) {
      for (const seg of p.split('/')) {
        if (seg.startsWith(':')) expect(seg, p).toMatch(/^:(id|[a-z][A-Za-z]*Id)$/);
        expect(seg, p).not.toBe('*');
        expect(seg, p).not.toContain('?');
      }
    }
  });
});
