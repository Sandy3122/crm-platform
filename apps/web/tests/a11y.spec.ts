import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const ROUTES = [
  { path: '/', name: 'home (today)' },
  { path: '/_gallery', name: 'gallery' },
  { path: '/_mock/today', name: 'mock today' },
  { path: '/_mock/inbox', name: 'mock inbox' },
  { path: '/_mock/patient', name: 'mock patient' },
];

for (const route of ROUTES) {
  test(`a11y: ${route.name} has no serious or critical violations`, async ({ page }) => {
    await page.goto(route.path, { waitUntil: 'networkidle' });
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag22aa'])
      .analyze();

    const serious = results.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(
      serious,
      `${route.name} has ${serious.length} serious/critical a11y violations: ${serious.map((v) => v.id).join(', ')}`,
    ).toHaveLength(0);
  });
}
