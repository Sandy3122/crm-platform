// Local review only (ui-reviewer): sign-in, enrolment and the signed-in layout in light, dark and right-to-left.
// Run with `npm run --workspace apps/ops test:screenshots`; the pictures go to apps/ops/screenshots/ (git-ignored, never
// committed). Excluded from the browser gate by name.
import { expect, test } from '@playwright/test';
import { mockOpsApi, STAFF_ADDRESS } from './mock-api';

const OUT = 'screenshots';
const looks = [
  { name: 'light', scheme: 'light' as const, locale: 'en' },
  { name: 'dark', scheme: 'dark' as const, locale: 'en' },
  { name: 'rtl', scheme: 'light' as const, locale: 'ar' },
];

for (const look of looks) {
  test(`screenshots ${look.name}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: look.scheme });
    await page.addInitScript((locale) => localStorage.setItem('crm-ops-locale', locale), look.locale);
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockOpsApi(page, { role: 'owner', next: 'totp_enrol' });

    await page.goto('/sign-in');
    await expect(page.locator('button[type="submit"]')).toBeEnabled();
    await page.waitForTimeout(300); // the button's change from disabled runs a short transition
    await page.screenshot({ path: `${OUT}/sign-in-${look.name}.png` });
    await page.locator('input[name="email"]').fill('operator@example.test');
    await page.locator('button[type="submit"]').click();
    await page.locator('input[name="code"]').fill('246810');
    await page.screenshot({ path: `${OUT}/sign-in-code-${look.name}.png` });
    await page.locator('button[type="submit"]').click();
    await page.locator('[data-testid="manual-key"]').waitFor();
    await page.screenshot({ path: `${OUT}/enrol-${look.name}.png` });
    await page.locator('input[name="totp"]').fill('135790');
    await page.locator('button[type="submit"]').click();
    await page.locator('[data-state="empty"]').waitFor();
    await page.screenshot({ path: `${OUT}/layout-home-${look.name}.png` });
    await page.goto('/activity');
    await page.locator('[data-state="empty"]').waitFor();
    await page.screenshot({ path: `${OUT}/layout-activity-${look.name}.png` });
  });
}

test('screenshots states and phone', async ({ page }) => {
  await mockOpsApi(page, { role: 'billing', next: 'totp', signedIn: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/people');
  await page.locator('[data-state="not-permitted"]').waitFor();
  await page.screenshot({ path: `${OUT}/state-no-permission.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/money');
  await page.locator('[data-state="empty"]').waitFor();
  await page.screenshot({ path: `${OUT}/layout-phone.png`, fullPage: true });
});

test('screenshots idle warning and idle sign-out', async ({ page }) => {
  await page.clock.install();
  await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await page.locator('[data-state="empty"]').waitFor();
  await page.clock.runFor(28 * 60_000 + 2_000);
  await page.getByRole('alertdialog').waitFor();
  await page.waitForTimeout(400); // the dialog's entrance transition runs on real time
  await page.screenshot({ path: `${OUT}/idle-warning.png` });
  await page.clock.runFor(2 * 60_000);
  await page.locator('input[name="email"]').waitFor();
  await page.screenshot({ path: `${OUT}/idle-signed-out.png` });
});

// M17-15/18: People (with a staff user found), Our team and the activity log, in light, dark and right-to-left.
for (const look of looks) {
  test(`screenshots people-team ${look.name}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: look.scheme });
    await page.addInitScript((locale) => localStorage.setItem('crm-ops-locale', locale), look.locale);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true, activity: 'full' });

    await page.goto('/people');
    await page.locator('[data-state="empty"]').waitFor();
    await page.screenshot({ path: `${OUT}/people-empty-${look.name}.png` });
    await page.locator('input[name="staff-email"]').fill(STAFF_ADDRESS);
    await page.locator('input[name="ticket"]').fill('OPS-4101');
    // no reason is chosen for the operator: pick the first one (language-free: the list's trigger, then its first option)
    await page.locator('form button[aria-haspopup="listbox"]').click();
    await page.getByRole('option').first().click();
    await page.locator('form button[type="submit"]').click();
    await page.locator('#people-result').waitFor();
    await page.screenshot({ path: `${OUT}/people-found-${look.name}.png`, fullPage: true });

    await page.goto('/team');
    await page.locator('table').waitFor();
    await page.screenshot({ path: `${OUT}/team-${look.name}.png` });

    await page.goto('/activity');
    await page.locator('table').waitFor();
    await page.screenshot({ path: `${OUT}/activity-${look.name}.png` });
  });
}
