// Local review only (ui-reviewer): system health in light, dark and right-to-left. Pictures go to apps/ops/screenshots/
// (git-ignored, never committed).
import { test } from '@playwright/test';
import { BUSINESS_B, mockBusinesses } from './business-mock';
import { CALM, mockHealth } from './health-mock';
import { mockOpsApi } from './mock-api';

const OUT = 'screenshots';
const looks = [
  { name: 'light', scheme: 'light' as const, locale: 'en' },
  { name: 'dark', scheme: 'dark' as const, locale: 'en' },
  { name: 'rtl', scheme: 'light' as const, locale: 'ar' },
];

for (const look of looks) {
  test(`screenshots health ${look.name}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: look.scheme });
    await page.addInitScript((locale) => localStorage.setItem('crm-ops-locale', locale), look.locale);
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await mockHealth(page);
    await page.goto('/health');
    await page.locator('table').nth(1).waitFor();
    await page.screenshot({ path: `${OUT}/health-${look.name}.png`, fullPage: true });
    await page.goto(`/businesses/${BUSINESS_B}`);
    await page.getByText('Checked at').waitFor();
    await page.screenshot({ path: `${OUT}/business-health-${look.name}.png`, fullPage: true });
  });
}

test('screenshots health empty and error', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
  await mockBusinesses(page);
  await mockHealth(page, { system: CALM });
  await page.goto('/health');
  await page.getByText('Every business is running smoothly').waitFor();
  await page.screenshot({ path: `${OUT}/health-empty-light.png`, fullPage: true });
});

test('screenshots health error and phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
  await mockBusinesses(page);
  await mockHealth(page, { status: 500 });
  await page.goto('/health');
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  await page.screenshot({ path: `${OUT}/health-error-phone.png`, fullPage: true });
});
