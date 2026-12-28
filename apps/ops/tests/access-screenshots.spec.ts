// Local review only (ui-reviewer): the access panels in light, dark and right-to-left. Pictures go to apps/ops/screenshots/
// (git-ignored, never committed).
import { test } from '@playwright/test';
import { mockAccess } from './access-mock';
import { BUSINESS_A, mockBusinesses } from './business-mock';
import { mockOpsApi } from './mock-api';

const looks = [
  { name: 'light', scheme: 'light' as const, locale: 'en' },
  { name: 'dark', scheme: 'dark' as const, locale: 'en' },
  { name: 'rtl', scheme: 'light' as const, locale: 'ar' },
];

for (const look of looks) {
  test(`screenshots access ${look.name}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: look.scheme });
    await page.addInitScript((locale) => localStorage.setItem('crm-ops-locale', locale), look.locale);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await mockAccess(page, { approved: true, lookOpen: look.name !== 'light' });
    await page.goto(`/businesses/${BUSINESS_A}`);
    await page.getByRole('heading', { name: /Support access|Look inside/ }).first().waitFor();
    if (look.name === 'light') {
      await page.getByRole('button', { name: 'Start a look' }).click();
      await page.getByRole('button', { name: 'Start look' }).click();
    }
    const panel = page.locator('section', { has: page.getByRole('heading', { name: /Support access/ }) });
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `screenshots/access-${look.name}.png`, fullPage: true });
  });
}
