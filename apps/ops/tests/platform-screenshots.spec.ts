// Local review only (ui-reviewer): the Platform pages (M17-20, M17-21) in light, dark and right-to-left. The pictures go to
// apps/ops/screenshots/ (git-ignored, never committed). Excluded from the browser gate by name.
import { test } from '@playwright/test';
import { mockOpsApi } from './mock-api';
import { mockPlatformApi } from './platform-mock';

const OUT = 'screenshots';
const looks = [
  { name: 'light', scheme: 'light' as const, locale: 'en' },
  { name: 'dark', scheme: 'dark' as const, locale: 'en' },
  { name: 'rtl', scheme: 'light' as const, locale: 'ar' },
];

for (const look of looks) {
  test(`screenshots platform ${look.name}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: look.scheme });
    await page.addInitScript((locale) => localStorage.setItem('crm-ops-locale', locale), look.locale);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockPlatformApi(page);
    for (const p of ['platform', 'platform/settings', 'platform/maintenance', 'platform/email']) {
      await page.goto(`/${p}`);
      await page.locator('h1').waitFor();
      await page.waitForLoadState('networkidle');
      await page.screenshot({ path: `${OUT}/${p.replace('/', '-')}-${look.name}.png`, fullPage: true });
    }
  });
}

test('screenshots platform dialogs and phone', async ({ page }) => {
  await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
  await mockPlatformApi(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/platform/settings');
  await page.getByRole('button', { name: 'Add Meta app secret' }).click();
  await page.getByRole('dialog').waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/platform-key-dialog.png` });
  await page.keyboard.press('Escape');
  await page.goto('/platform/email');
  await page.getByRole('button', { name: 'Sign-in code', exact: true }).click();
  await page.getByText('123456', { exact: false }).first().waitFor();
  await page.screenshot({ path: `${OUT}/platform-email-preview.png`, fullPage: true });
  await page.goto('/platform/maintenance');
  await page.locator('summary', { hasText: 'Stop ad results for every business' }).click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/platform-maintenance-open.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/platform/maintenance');
  await page.locator('h1').waitFor();
  await page.screenshot({ path: `${OUT}/platform-maintenance-phone.png`, fullPage: true });
});
