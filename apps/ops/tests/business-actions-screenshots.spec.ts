// Local review only (ui-reviewer): Home's Needs a decision, the business page's action panels and the plan editor in light,
// dark and right-to-left (M17-08 to M17-10). Run with `npm run --workspace apps/ops test:screenshots`; pictures go to
// apps/ops/screenshots/ (git-ignored, never committed).
import { test } from '@playwright/test';
import { BUSINESS_A, BUSINESS_B, CLOSING_ROWS, mockBusinessActions } from './business-actions-mock';
import { mockBusinesses } from './business-mock';
import { mockOpsApi } from './mock-api';

const OUT = 'screenshots';
const looks = [
  { name: 'light', scheme: 'light' as const, locale: 'en' },
  { name: 'dark', scheme: 'dark' as const, locale: 'en' },
  { name: 'rtl', scheme: 'light' as const, locale: 'ar' },
];

for (const look of looks) {
  test(`screenshots business actions ${look.name}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: look.scheme });
    await page.addInitScript((locale) => localStorage.setItem('crm-ops-locale', locale), look.locale);
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await mockBusinessActions(page, {
      decisionDue: [
        { businessId: BUSINESS_B, name: 'Northgate Fitness', state: 'suspended' },
        { businessId: BUSINESS_A, name: 'Harbour Smile Studio', state: 'active' },
      ],
    });
    await page.goto('/');
    await page.locator('[data-decision]').first().waitFor();
    await page.screenshot({ path: `${OUT}/home-decision-due-${look.name}.png`, fullPage: true });

    await page.goto(`/businesses/${BUSINESS_A}`);
    await page.getByRole('heading', { name: 'Close account' }).waitFor();
    await page.getByText('Steps that run on the operations host').click();
    await page.screenshot({ path: `${OUT}/business-actions-${look.name}.png`, fullPage: true });

    await page.goto('/platform/plans');
    await page.locator('#plans-overview').waitFor();
    await page.locator('button', { hasText: 'Plan 1' }).first().click();
    await page.screenshot({ path: `${OUT}/plans-editor-${look.name}.png`, fullPage: true });

    if (look.name === 'light') {
      await page.goto(`/businesses/${BUSINESS_A}`);
      await page.getByRole('button', { name: 'Change plan or overrides' }).click();
      await page.locator('input[name="staff"]').fill('99');
      await page.getByRole('button', { name: 'Preview' }).first().click();
      await page.screenshot({ path: `${OUT}/business-plan-errors-light.png`, fullPage: true });
      await page.getByRole('button', { name: 'Cancel' }).first().click();
      await page.getByRole('button', { name: 'Suspend' }).click();
      await page.getByRole('button', { name: 'Preview' }).first().click();
      await page.getByText('What will happen').waitFor();
      await page.screenshot({ path: `${OUT}/business-suspend-preview-light.png`, fullPage: true });
      await page.goto(`/businesses/${BUSINESS_B}`);
      await page.getByRole('button', { name: 'Extend the suspension' }).waitFor();
      await page.screenshot({ path: `${OUT}/business-suspended-light.png`, fullPage: true });
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
      await mockBusinesses(page, { rows: CLOSING_ROWS });
      await mockBusinessActions(page, { closeStep: 4 });
      await page.goto(`/businesses/${BUSINESS_A}`);
      await page.getByRole('heading', { name: /5\. / }).waitFor();
      await page.screenshot({ path: `${OUT}/business-close-delete-light.png`, fullPage: true });
    }
  });
}
