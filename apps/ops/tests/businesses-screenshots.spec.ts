// Local review only (ui-reviewer): the business screens in light, dark and right-to-left. Run with
// `npm run --workspace apps/ops test:screenshots`; pictures go to apps/ops/screenshots/ (git-ignored, never committed).
import { test } from '@playwright/test';
import { BUSINESS_B, mockBusinesses } from './business-mock';
import { mockOpsApi } from './mock-api';

const OUT = 'screenshots';
const looks = [
  { name: 'light', scheme: 'light' as const, locale: 'en' },
  { name: 'dark', scheme: 'dark' as const, locale: 'en' },
  { name: 'rtl', scheme: 'light' as const, locale: 'ar' },
];

for (const look of looks) {
  test(`screenshots businesses ${look.name}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: look.scheme });
    await page.addInitScript((locale) => localStorage.setItem('crm-ops-locale', locale), look.locale);
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await page.goto('/businesses');
    await page.locator('[data-business]').first().waitFor();
    await page.screenshot({ path: `${OUT}/businesses-${look.name}.png`, fullPage: true });
    await page.goto(`/businesses/${BUSINESS_B}`);
    await page.getByRole('heading', { level: 1 }).waitFor();
    await page.screenshot({ path: `${OUT}/business-${look.name}.png`, fullPage: true });
    await page.goto('/businesses/new');
    await page.locator('input[name="name"]').waitFor();
    await page.screenshot({ path: `${OUT}/new-business-${look.name}.png`, fullPage: true });
    if (look.name === 'light') {
      await page.locator('button[type="submit"]').click();
      await page.screenshot({ path: `${OUT}/new-business-errors-light.png`, fullPage: true });
      await page.goto('/businesses/new-test');
      await page.locator('input[name="partner"]').waitFor();
      await page.screenshot({ path: `${OUT}/new-test-business-light.png`, fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto('/businesses');
      await page.locator('[data-business]').first().waitFor();
      await page.screenshot({ path: `${OUT}/businesses-phone.png`, fullPage: true });
    }
  });
}
