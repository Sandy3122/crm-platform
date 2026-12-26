// System health (M17-19) with the API mocked: the page and the section on a business's page. Runs only at the milestone
// close (owner, 2026-12-21). Budget: at most 10 tests per screen.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { BUSINESS_B, mockBusinesses } from './business-mock';
import { CALM, mockHealth } from './health-mock';
import { mockOpsApi } from './mock-api';

/** One accessibility check per screen (light, left to right): no WCAG 2.2 AA violation. */
async function noAxeViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => v.id)).toEqual([]);
}

async function open(
  page: Page,
  role: 'owner' | 'support' | 'billing',
  path: string,
  opts: Parameters<typeof mockHealth>[1] = {},
) {
  await mockOpsApi(page, { role, next: 'totp', signedIn: true });
  await mockBusinesses(page);
  const m = await mockHealth(page, opts);
  await page.goto(path);
  return m;
}

test.describe('system health page', () => {
  test('support sees totals and the businesses that need a look, counts and ages as words; no axe violation', async ({
    page,
  }) => {
    await open(page, 'support', '/health');
    await expect(page.getByRole('heading', { level: 1, name: 'System health' })).toBeVisible();
    await expect(page.getByRole('status')).toContainText('2 businesses need a look');
    const totals = page.getByRole('region', { name: 'In total' });
    await expect(totals.getByRole('row', { name: /Failed and given up/ })).toContainText('9 days');
    const list = page.getByRole('region', { name: 'Businesses that need a look' });
    await expect(list.getByRole('rowheader', { name: 'Northgate Fitness' })).toBeVisible();
    await expect(list).toContainText('5 background tasks failed and gave up');
    await expect(list).toContainText('1 WhatsApp connection needs a look');
    await expect(list).toContainText('last heard 3 hours ago');
    await noAxeViolations(page);
  });

  test('a business row links to its page by id', async ({ page }) => {
    await open(page, 'owner', '/health');
    await page.getByRole('link', { name: 'Northgate Fitness' }).click();
    await expect(page).toHaveURL(new RegExp(`/businesses/${BUSINESS_B}$`));
  });

  test('scrolling tables can be reached by keyboard', async ({ page }) => {
    await open(page, 'owner', '/health');
    for (const name of ['In total', 'Businesses that need a look'])
      await expect(page.getByRole('region', { name })).toHaveAttribute('tabindex', '0');
  });

  test('nothing in trouble: the empty state, not an error', async ({ page }) => {
    await open(page, 'owner', '/health', { system: CALM });
    await expect(page.getByRole('status')).toContainText('Nothing needs a look');
    await expect(page.getByText('Every business is running smoothly')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  });

  test('a partial read says Partly checked, never that every business is fine', async ({ page }) => {
    await open(page, 'owner', '/health', { system: { ...CALM, complete: false, opened: 500, notOpened: 3 } });
    await expect(page.getByRole('status')).toContainText('Partly checked');
    await expect(page.getByText('No business that was checked needs a look').first()).toBeVisible();
    await expect(page.getByText('Every business is running smoothly')).toHaveCount(0);
    await expect(page.getByText('3 more businesses were not checked this time.')).toBeVisible();
  });

  test('the server fails: an error with Try again, the focus on it, not the empty state', async ({ page }) => {
    await open(page, 'owner', '/health', { status: 500 });
    const retry = page.getByRole('button', { name: 'Try again' });
    await expect(retry).toBeVisible();
    await expect(page.getByText('Every business is running smoothly')).toHaveCount(0);
    await expect(page.locator(':focus')).toContainText('Try again');
  });

  test('while it loads, a loading state; Check again moves the focus to the result', async ({ page }) => {
    await open(page, 'owner', '/health', { slowMs: 600 });
    await expect(page.locator('[data-state="loading"]')).toBeVisible();
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByRole('status')).toBeFocused();
  });

  test('billing gets the no-permission state and no health request; the menu has no entry for it', async ({ page }) => {
    const { sent } = await open(page, 'billing', '/health');
    await expect(page.getByText('Your role does not include this page.', { exact: false })).toBeVisible();
    expect(sent).toHaveLength(0);
    await expect(page.getByRole('link', { name: 'System health' })).toHaveCount(0);
  });
});

test.describe('health section on a business page', () => {
  test('owner sees what needs a look in this business with the check time and zone', async ({ page }) => {
    await open(page, 'owner', `/businesses/${BUSINESS_B}`);
    const section = page.getByRole('region', { name: 'System health' });
    await expect(section).toContainText('6 messages have been held for over an hour');
    await expect(section).toContainText('Checked at');
    await expect(section.getByRole('link', { name: 'Open System health' })).toHaveAttribute('href', '/health');
  });

  test('billing does not get the section', async ({ page }) => {
    const { sent } = await open(page, 'billing', `/businesses/${BUSINESS_B}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'System health' })).toHaveCount(0);
    expect(sent).toHaveLength(0);
  });
});
