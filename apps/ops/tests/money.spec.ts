// Money screens (M17-11 to M17-13) with the API mocked: the billing panel on a business page, the Money page and Platform,
// Payments. Runs only at the milestone close (owner, 2026-12-21). Budget: at most 10 tests per screen.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { BUSINESS_B, mockBusinesses } from './business-mock';
import { mockOpsApi } from './mock-api';
import { mockMoney } from './money-mock';

/** One accessibility check per screen (light, left to right): no WCAG 2.2 AA violation. */
async function noAxeViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => v.id)).toEqual([]);
}

async function open(
  page: Page,
  role: 'owner' | 'support' | 'billing',
  path: string,
  providerEnabled = false,
  slowMs?: number,
) {
  await mockOpsApi(page, { role, next: 'totp', signedIn: true });
  await mockBusinesses(page);
  const m = await mockMoney(page, { providerEnabled, ...(slowMs ? { slowMs } : {}) });
  await page.goto(path);
  return m;
}

test.describe('billing panel on a business page', () => {
  test('billing sees bundles, the due invoice and the payment matter; no axe violation', async ({ page }) => {
    await open(page, 'billing', `/businesses/${BUSINESS_B}`);
    const panel = page.getByRole('region', { name: 'Billing' });
    await expect(panel.getByRole('rowheader', { name: '#42' })).toBeVisible();
    await expect(panel).toContainText('Not paid yet');
    await expect(panel).toContainText('Paid a different amount than the invoice');
    await noAxeViolations(page);
  });

  test('support does not get the billing panel', async ({ page }) => {
    const { sent } = await open(page, 'support', `/businesses/${BUSINESS_B}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Billing' })).toHaveCount(0);
    expect(sent.filter((r) => r.url().includes('/billing'))).toHaveLength(0);
  });

  test('recording a bundle checks first (dry run), then records; no reason is chosen in advance', async ({ page }) => {
    const { sent } = await open(page, 'billing', `/businesses/${BUSINESS_B}`);
    await page.getByRole('button', { name: 'Record a bundle' }).click();
    await page.getByRole('button', { name: 'Check' }).click();
    await expect(page.getByText('Fill this in.').first()).toBeVisible();
    await page.getByRole('button', { name: /Term/ }).click();
    await page.getByRole('option', { name: '12 months' }).click();
    await page.getByLabel('Amount agreed').fill('72000');
    await page.getByRole('button', { name: /Reason/ }).click();
    await page.getByRole('option', { name: 'The business renewed' }).click();
    await page.getByRole('button', { name: 'Check' }).click();
    await expect(page.getByRole('status')).toContainText('issues the next invoice number');
    await page.waitForTimeout(600); // the confirm press counts once the preview has been seen
    await page.getByRole('button', { name: 'Record bundle' }).click();
    await expect(page.locator('[data-money-result]')).toContainText(/Invoice .?#43.? was issued/);
    const posts = sent.filter((r) => r.method() === 'POST' && r.url().endsWith('/billing/bundles'));
    expect(posts.map((r) => (r.postDataJSON() as { confirm: boolean; amountMinor: number }).confirm)).toEqual([false, true]);
    expect((posts[0]?.postDataJSON() as { amountMinor: number }).amountMinor).toBe(7_200_000);
  });

  test('changing a value after Check drops the preview; a double click on Check never confirms', async ({ page }) => {
    const { sent } = await open(page, 'billing', `/businesses/${BUSINESS_B}`);
    await page.getByRole('button', { name: 'Record a bundle' }).click();
    await page.getByRole('button', { name: /Term/ }).click();
    await page.getByRole('option', { name: '6 months' }).click();
    await page.getByLabel('Amount agreed').fill('36000');
    await page.getByRole('button', { name: /Reason/ }).click();
    await page.getByRole('option', { name: 'The business renewed' }).click();
    await page.getByRole('button', { name: 'Check' }).dblclick();
    await expect(page.getByRole('button', { name: 'Record bundle' })).toBeVisible();
    await page.getByText('The payment has been received').click();
    await expect(page.getByRole('button', { name: 'Check' })).toBeVisible();
    const confirms = sent
      .filter((r) => r.method() === 'POST' && r.url().endsWith('/billing/bundles'))
      .map((r) => (r.postDataJSON() as { confirm: boolean }).confirm);
    expect(confirms).not.toContain(true);
  });

  test('Cancel while a request is out drops its late answer and returns focus', async ({ page }) => {
    await open(page, 'billing', `/businesses/${BUSINESS_B}`, true, 1_500);
    await page.getByRole('button', { name: 'Send a payment link' }).click();
    await page.getByRole('button', { name: /Reason/ }).click();
    await page.getByRole('option', { name: 'The payment is due' }).click();
    await page.getByRole('button', { name: 'Send link' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('button', { name: 'Send a payment link' })).toBeFocused();
    await page.waitForTimeout(2_000);
    await expect(page.locator('[data-money-result]')).toHaveText('');
  });

  test('with the provider off, sending a link shows the refusal and keeps manual billing', async ({ page }) => {
    await open(page, 'billing', `/businesses/${BUSINESS_B}`);
    await page.getByRole('button', { name: 'Send a payment link' }).click();
    await page.getByRole('button', { name: /Reason/ }).click();
    await page.getByRole('option', { name: 'The payment is due' }).click();
    await page.getByRole('button', { name: 'Send link' }).click();
    await expect(page.getByRole('alert')).toContainText('Online payments with this provider are off');
    await expect(page.getByRole('button', { name: 'Record the payment' })).toBeVisible();
  });

  test('cancel puts focus back on the button that opened the form', async ({ page }) => {
    await open(page, 'billing', `/businesses/${BUSINESS_B}`);
    await page.getByRole('button', { name: 'Turn on automatic renewal' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('button', { name: 'Turn on automatic renewal' })).toBeFocused();
  });
});

test.describe('money page', () => {
  test('lists every business’s invoices and the payment matters; no axe violation', async ({ page }) => {
    await open(page, 'billing', '/money');
    await expect(page.getByRole('link', { name: 'Harbour Smile Studio' })).toBeVisible();
    await expect(page.getByText('An automatic charge failed')).toBeVisible();
    await expect(page).toHaveTitle('Money · Operator console');
    await noAxeViolations(page);
  });

  test('support sees the no-permission state', async ({ page }) => {
    await open(page, 'support', '/money');
    await expect(page.getByRole('link', { name: 'Harbour Smile Studio' })).toHaveCount(0);
  });
});

test.describe('platform, payments', () => {
  test('owner sees both providers, never a key; no axe violation', async ({ page }) => {
    await open(page, 'owner', '/platform/payments');
    await expect(page.getByRole('heading', { name: 'Razorpay' })).toBeVisible();
    await expect(page.getByText('Entered (never shown again)')).toBeVisible();
    await noAxeViolations(page);
  });

  test('keys go in the request body only and leave the form after saving', async ({ page }) => {
    const { sent } = await open(page, 'owner', '/platform/payments');
    const stripe = page.getByRole('region', { name: 'Stripe' });
    await stripe.getByRole('button', { name: 'Enter keys' }).click();
    await page.getByRole('button', { name: /Mode/ }).click();
    await page.getByRole('option', { name: 'Test' }).click();
    await page.getByLabel('Secret key').fill('sk_test_madeup');
    await page.getByLabel('Callback signing secret').fill('whsec_examplesecretletters');
    await page.getByRole('button', { name: /Reason/ }).click();
    await page.getByRole('option', { name: 'First setup' }).click();
    await page.getByRole('button', { name: 'Save keys' }).click();
    await expect(page.locator('[data-money-result]')).toContainText('They are not shown again');
    const post = sent.find((r) => r.url().endsWith('/keys'));
    expect(post?.url()).not.toContain('sk_test');
    expect(await page.content()).not.toContain('sk_test_madeup');
  });

  test('Cancel forgets typed keys', async ({ page }) => {
    await open(page, 'owner', '/platform/payments');
    const stripe = page.getByRole('region', { name: 'Stripe' });
    await stripe.getByRole('button', { name: 'Enter keys' }).click();
    await page.getByLabel('Secret key').fill('sk_test_madeup');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await stripe.getByRole('button', { name: 'Enter keys' }).click();
    await expect(page.getByLabel('Secret key')).toHaveValue('');
    await expect(page.getByLabel('Secret key')).toHaveAttribute('autocomplete', 'new-password');
  });

  test('billing sees the no-permission state', async ({ page }) => {
    await open(page, 'billing', '/platform/payments');
    await expect(page.getByRole('heading', { name: 'Razorpay' })).toHaveCount(0);
  });
});
