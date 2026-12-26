// Local review only (ui-reviewer): the money screens in light, dark and right-to-left. Run with
// `npm run --workspace apps/ops test:screenshots`; pictures go to apps/ops/screenshots/ (git-ignored, never committed).
import { test } from '@playwright/test';
import { BUSINESS_B, mockBusinesses } from './business-mock';
import { mockOpsApi } from './mock-api';
import { mockMoney } from './money-mock';

const OUT = 'screenshots';
const looks = [
  { name: 'light', scheme: 'light' as const, locale: 'en' },
  { name: 'dark', scheme: 'dark' as const, locale: 'en' },
  { name: 'rtl', scheme: 'light' as const, locale: 'ar' },
];

for (const look of looks) {
  test(`screenshots money ${look.name}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: look.scheme });
    await page.addInitScript((locale) => localStorage.setItem('crm-ops-locale', locale), look.locale);
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await mockMoney(page);
    await page.goto(`/businesses/${BUSINESS_B}`);
    await page.locator('table').first().waitFor();
    await page.screenshot({ path: `${OUT}/business-billing-${look.name}.png`, fullPage: true });
    await page.goto('/money');
    await page.locator('table').first().waitFor();
    await page.screenshot({ path: `${OUT}/money-${look.name}.png`, fullPage: true });
    await page.goto('/platform/payments');
    await page.getByRole('heading', { level: 2 }).first().waitFor();
    await page.screenshot({ path: `${OUT}/platform-payments-${look.name}.png`, fullPage: true });
    if (look.name === 'light') {
      await page.goto(`/businesses/${BUSINESS_B}`);
      await page.getByRole('button', { name: 'Record a bundle' }).click();
      await page.getByRole('button', { name: 'Check' }).click();
      await page.screenshot({ path: `${OUT}/business-billing-form-errors-light.png`, fullPage: true });
    }
  });
}
