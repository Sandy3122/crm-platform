// M17-18: the activity log in a real browser, with the ops API mocked. Runs at the milestone close with the browser
// gate. What it guards: filters go to the server as ids, codes and dates; older entries load a page at a time; owners
// download the CSV; a bad filter is said on the page and not sent.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { mockOpsApi } from './mock-api';

/** One accessibility check per screen (light, left to right): no WCAG 2.2 AA violation. */
async function noAxeViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => v.id)).toEqual([]);
}

test.describe('activity log', () => {
  test('owners see entries and filter them; the filters are sent as a query, not kept in the address', async ({
    page,
  }) => {
    const sent = await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true, activity: 'full' });
    await page.goto('/activity');
    await expect(page.getByRole('row')).toHaveCount(51);
    // business names, and actions in words
    await expect(page.getByRole('cell', { name: 'Harbour Dental' }).first()).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Looked up a staff user' }).first()).toBeVisible();
    await noAxeViolations(page);
    await page.getByRole('button', { name: /Action$/ }).click();
    await page.getByRole('option', { name: 'Looked up a staff user' }).click();
    await page.getByLabel('From (UTC)').fill('2026-12-01');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await expect
      .poll(() => sent.some((r) => r.url().includes('/activity?action=staff.read&from=2026-12-01')))
      .toBe(true);
    expect(page.url()).toMatch(/\/activity$/);
  });

  test('older entries load a page at a time', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true, activity: 'full' });
    await page.goto('/activity');
    await page.getByRole('button', { name: 'Show older entries' }).click();
    await expect(page.getByRole('row')).toHaveCount(61);
    await expect(page.getByRole('button', { name: 'Show older entries' })).toHaveCount(0);
  });

  test('owners download the CSV', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true, activity: 'full' });
    await page.goto('/activity');
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download CSV' }).click();
    expect((await download).suggestedFilename()).toBe('activity-log.csv');
  });

  test('a business filter that is not an id is said on the page and not sent', async ({ page }) => {
    const sent = await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true, activity: 'full' });
    await page.goto('/activity');
    await page.getByLabel('Business ID').fill('Harbour Dental');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await expect(page.getByRole('alert')).toContainText('The business ID is not right');
    await expect(page.getByRole('alert')).toBeFocused();
    expect(sent.some((r) => r.url().includes('businessId'))).toBe(false);
  });
});
