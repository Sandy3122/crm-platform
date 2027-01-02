import { expect, mockSignedIn, test } from './fixtures';
import AxeBuilder from '@axe-core/playwright';

const ROUTES = [
  { path: '/', name: 'home (today)' },
  { path: '/_gallery', name: 'gallery' },
  { path: '/_mock/today', name: 'mock today' },
  { path: '/_mock/inbox', name: 'mock inbox' },
  { path: '/_mock/patient', name: 'mock patient' },
  { path: '/reports', name: 'reports' },
  { path: '/settings/data/lead-log', name: 'lead log' },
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

for (const route of ROUTES) {
  test(`a11y dark: ${route.name} has no serious or critical violations`, async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: 'dark' });
    await mockSignedIn(context);
    const page = await context.newPage();
    await page.goto(route.path, { waitUntil: 'networkidle' });
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag22aa'])
      .analyze();

    const serious = results.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(
      serious,
      `${route.name} dark has ${serious.length} serious/critical violations: ${serious.map((v) => v.id).join(', ')}`,
    ).toHaveLength(0);
    await context.close();
  });
}

const RTL_ROUTES = [
  { path: '/', name: 'home (today)' },
  { path: '/_mock/today', name: 'mock today' },
  { path: '/_mock/inbox', name: 'mock inbox' },
];

for (const route of RTL_ROUTES) {
  test(`a11y rtl: ${route.name} has no serious or critical violations`, async ({ page }) => {
    await page.goto(route.path, { waitUntil: 'networkidle' });
    await page.evaluate(() => {
      document.documentElement.dir = 'rtl';
      document.documentElement.lang = 'ar';
    });
    await page.waitForTimeout(300);
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag22aa'])
      .analyze();

    const serious = results.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(
      serious,
      `${route.name} RTL has ${serious.length} serious/critical violations: ${serious.map((v) => v.id).join(', ')}`,
    ).toHaveLength(0);
  });
}
