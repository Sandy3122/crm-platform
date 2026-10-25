import { test, expect } from '@playwright/test';

function luminance(r: number, g: number, b: number): number {
  const [rs, gs, bs] = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

function contrastRatio(l1: number, l2: number): number {
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseRgb(val: string): [number, number, number] | null {
  const m = val.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

const PAIRS = [
  { name: 'ink on canvas', fg: '--color-ink', bg: '--color-canvas', min: 4.5 },
  { name: 'muted on canvas', fg: '--color-muted', bg: '--color-canvas', min: 4.5 },
  { name: 'on-accent on accent', fg: '--color-on-accent', bg: '--color-accent', min: 4.5 },
  { name: 'control-border on surface', fg: '--color-control-border', bg: '--color-surface', min: 3 },
  { name: 'control-border on canvas', fg: '--color-control-border', bg: '--color-canvas', min: 3 },
  { name: 'success on surface', fg: '--color-success', bg: '--color-surface', min: 3 },
  { name: 'danger on surface', fg: '--color-danger', bg: '--color-surface', min: 3 },
  { name: 'warning on surface', fg: '--color-warning', bg: '--color-surface', min: 3 },
];

async function resolveColor(page: import('@playwright/test').Page, raw: string, varName: string): Promise<string> {
  return page.evaluate((c) => {
    const el = document.createElement('div');
    el.style.color = c;
    document.body.appendChild(el);
    const resolved = getComputedStyle(el).color;
    el.remove();
    return resolved;
  }, raw || `var(${varName})`);
}

for (const scheme of ['light', 'dark'] as const) {
  for (const pair of PAIRS) {
    test(`contrast ${scheme}: ${pair.name} >= ${pair.min}:1`, async ({ browser }) => {
      const context = await browser.newContext({
        colorScheme: scheme,
      });
      const page = await context.newPage();
      await page.goto('/_gallery', { waitUntil: 'networkidle' });

      const colors = await page.evaluate(
        ({ fg, bg }) => {
          const el = document.documentElement;
          const style = getComputedStyle(el);
          return {
            fg: style.getPropertyValue(fg).trim(),
            bg: style.getPropertyValue(bg).trim(),
          };
        },
        { fg: pair.fg, bg: pair.bg },
      );

      const fgResolved = await resolveColor(page, colors.fg, pair.fg);
      const bgResolved = await resolveColor(page, colors.bg, pair.bg);

      const fgRgb = parseRgb(fgResolved);
      const bgRgb = parseRgb(bgResolved);
      expect(fgRgb, `Could not parse fg color: ${fgResolved}`).not.toBeNull();
      expect(bgRgb, `Could not parse bg color: ${bgResolved}`).not.toBeNull();

      const ratio = contrastRatio(
        luminance(fgRgb![0], fgRgb![1], fgRgb![2]),
        luminance(bgRgb![0], bgRgb![1], bgRgb![2]),
      );
      expect(ratio, `${pair.name} contrast ${ratio.toFixed(2)}:1 < ${pair.min}:1`).toBeGreaterThanOrEqual(pair.min);

      await context.close();
    });
  }
}
