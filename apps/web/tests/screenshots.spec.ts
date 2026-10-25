import { test, expect } from '@playwright/test';

const SCREENS = [
  { path: '/_gallery', name: 'gallery' },
  { path: '/_mock/today', name: 'today' },
  { path: '/_mock/inbox', name: 'inbox' },
  { path: '/_mock/patient', name: 'patient' },
];

for (const screen of SCREENS) {
  test(`screenshot: ${screen.name} matches baseline`, async ({ page }) => {
    await page.goto(screen.path, { waitUntil: 'networkidle' });
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot(`${screen.name}.png`, {
      fullPage: true,
      maxDiffPixelRatio: 0.02,
    });
  });
}
