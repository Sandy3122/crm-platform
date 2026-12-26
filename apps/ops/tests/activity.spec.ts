// M17-18: the activity log in a real browser, with the ops API mocked. Runs at the milestone close with the browser
// gate. What it guards: filters go to the server as ids, codes and dates; older entries load a page at a time; owners
// download the CSV; a bad filter is said on the page and not sent.
import { expect, test } from '@playwright/test';
import { mockOpsApi } from './mock-api';

test.describe('activity log', () => {
  test('owners see entries and filter them; the filters are sent as a query, not kept in the address', async ({
    page,
  }) => {
    const sent = await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true, activity: 'full' });
    await page.goto('/activity');
    await expect(page.getByRole('row')).toHaveCount(51);
    await page.getByLabel('Action').fill('staff.read');
    await page.getByLabel('From').fill('2026-12-01');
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
    expect(sent.some((r) => r.url().includes('businessId'))).toBe(false);
  });
});
