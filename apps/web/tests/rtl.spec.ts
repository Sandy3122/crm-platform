import { expect, test } from './fixtures';

const ROUTES = [
  { path: '/', name: 'home (today)' },
  { path: '/_mock/today', name: 'mock today' },
  { path: '/_mock/inbox', name: 'mock inbox' },
  { path: '/_mock/patient', name: 'mock patient' },
  { path: '/reports', name: 'reports' },
];

for (const route of ROUTES) {
  test(`rtl: ${route.name} renders without overflow in RTL`, async ({ page }) => {
    await page.goto(route.path, { waitUntil: 'networkidle' });
    await page.evaluate(() => {
      document.documentElement.dir = 'rtl';
      document.documentElement.lang = 'ar';
    });
    await page.waitForTimeout(500);

    const hasOverflow = await page.evaluate(() => {
      return document.documentElement.scrollWidth > document.documentElement.clientWidth;
    });
    expect(hasOverflow, `${route.name} overflows horizontally in RTL`).toBe(false);
  });
}
