// UI0-09 / PADR-070 §7: route params are IDs only, so no name, phone, e-mail or search text can reach a URL.
// Two sources are checked: the routes written by hand in router.tsx (read as text, so every route added later
// is checked without starting a browser) and every route the navigation config defines (nav/config.ts, M1-18a).
// The catch-all in nav/routes.tsx is deliberately not scanned: it shows a fixed page and never reads the address.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NAV, navRoutes } from './nav/config';

const source = readFileSync(new URL('./router.tsx', import.meta.url), 'utf8');
const handWritten = [...source.matchAll(/path:\s*'([^']*)'/g)].map((m) => m[1] ?? '');
const fromConfig = navRoutes(NAV).map((r) => r.path);
const paths = [...handWritten, ...fromConfig];

describe('route params', () => {
  it('finds the routes (the check is not empty)', () => {
    expect(handWritten).toEqual(expect.arrayContaining(['sign-in']));
    expect(fromConfig).toEqual(expect.arrayContaining(['/today', '/contacts', '/contacts/:id']));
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

  it('the hand-written routes no longer repeat paths the config owns', () => {
    for (const p of handWritten) expect(fromConfig, p).not.toContain(`/${p}`);
  });
});
