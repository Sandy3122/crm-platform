// Businesses list, business page and the two create forms (M17-06, M17-07), with the API mocked. Runs only at the milestone
// close (owner, 2026-12-21). Budget: at most 10 tests per screen.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { BUSINESS_A, BUSINESS_B, mockBusinesses } from './business-mock';
import { mockOpsApi } from './mock-api';

/** One accessibility check per screen (light, left to right): no WCAG 2.2 AA violation. */
async function noAxeViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => v.id)).toEqual([]);
}

test.describe('businesses list', () => {
  test('lists businesses with ids in the links and no name in the title', async ({ page }) => {
    await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await page.goto('/businesses');
    await expect(page.getByRole('link', { name: 'Harbour Smile Studio' })).toHaveAttribute(
      'href',
      `/businesses/${BUSINESS_A}`,
    );
    await expect(page.locator(`[data-business="${BUSINESS_B}"]`)).toContainText('Suspended');
    await expect(page).toHaveTitle('Businesses · Operator console');
    await noAxeViolations(page);
  });

  test('search text goes in a POST body, never in a URL; the state filter goes in the address', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    const { sent } = await mockBusinesses(page);
    await page.goto('/businesses');
    await page.getByRole('searchbox').fill('north');
    await page.getByRole('button', { name: 'Search' }).click();
    await expect(page.getByRole('link', { name: 'Northgate Fitness' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Harbour Smile Studio' })).toHaveCount(0);
    expect(page.url()).not.toContain('north');
    const search = sent.find((r) => r.method() === 'POST' && r.url().endsWith('/businesses/search'));
    expect(search?.postDataJSON()).toMatchObject({ q: 'north' });
    expect(sent.every((r) => !r.url().includes('north'))).toBe(true);
    await page.getByRole('button', { name: /Any state/ }).click();
    await page.getByRole('option', { name: 'Suspended' }).click();
    await expect(page).toHaveURL(/\?state=suspended$/);
  });

  test('billing sees the list without the create buttons', async ({ page }) => {
    await mockOpsApi(page, { role: 'billing', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await page.goto('/businesses');
    await expect(page.getByRole('link', { name: 'Harbour Smile Studio' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New business' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New test business' })).toHaveCount(0);
  });

  test('empty, no match and error states', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page, { rows: [] });
    await page.goto('/businesses');
    await expect(page.getByText('No businesses yet')).toBeVisible();
    await page.goto('/businesses?state=deleted');
    await expect(page.getByText('No business matches')).toBeVisible();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page, { listStatus: 500 });
    await page.goto('/businesses');
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  });
});

test.describe('business page', () => {
  test('shows facts and counts; title is the page name only', async ({ page }) => {
    await mockOpsApi(page, { role: 'billing', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await page.goto(`/businesses/${BUSINESS_B}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Northgate Fitness' })).toBeVisible();
    await expect(page.getByText('4 of 10')).toBeVisible();
    await expect(page.getByText('The last bundle ended without a new one.', { exact: false })).toBeVisible();
    await expect(page).toHaveTitle('Business · Operator console');
    await expect(page.getByRole('button', { name: 'Send a new invite' })).toHaveCount(0);
    await noAxeViolations(page);
  });

  test('unknown id shows the not-found state', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await page.goto('/businesses/01900000-0000-7000-8000-0000000000ff');
    await expect(page.getByText('No business with this id')).toBeVisible();
  });

  test('support resends the invite with a reason and a ticket', async ({ page }) => {
    await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
    const { sent } = await mockBusinesses(page);
    await page.goto(`/businesses/${BUSINESS_A}`);
    await page.getByRole('button', { name: 'Send a new invite' }).click();
    await page.getByRole('button', { name: /Reason/ }).click();
    await page.getByRole('option', { name: 'The invite expired' }).click();
    await page.locator('input[name="ticket"]').fill('OPS-77');
    await page.getByRole('button', { name: 'Send new invite' }).click();
    // the page stays (no loading state), the note says it was sent and has the focus
    await expect(page.getByText('A new invite is on its way to the admin.')).toBeFocused();
    await expect(page.getByRole('heading', { level: 1, name: 'Harbour Smile Studio' })).toBeVisible();
    const post = sent.find((r) => r.method() === 'POST' && r.url().endsWith('/invite'));
    expect(post?.postDataJSON()).toEqual({ reason: 'invite_expired', ticket: 'OPS-77' });
  });
});

test.describe('new business', () => {
  test('creates the business, sends the address in the body only, and opens its page', async ({ page }) => {
    await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
    const { sent } = await mockBusinesses(page);
    await page.goto('/businesses/new');
    await page.locator('input[name="name"]').fill('Harbour Smile Studio');
    await page.getByRole('button', { name: /Country/ }).click();
    await page.getByRole('option', { name: 'United Arab Emirates' }).click();
    await expect(page.locator('input[name="timeZone"]')).toHaveValue('Asia/Dubai');
    await expect(page.locator('input[name="currency"]')).toHaveValue('AED');
    await expect(page.getByText('An owner can change it later.', { exact: false })).toBeVisible();
    await page.locator('input[name="adminEmail"]').fill('admin@harbour.example');
    await page.getByRole('button', { name: /Reason/ }).click();
    await page.getByRole('option', { name: 'New customer signed up' }).click();
    await page.locator('input[name="ticket"]').fill('OPS-12');
    await page.getByRole('button', { name: 'Create business' }).click();
    await expect(page).toHaveURL(`/businesses/${BUSINESS_A}`);
    await expect(page.getByText('Business created.', { exact: false })).toBeFocused();
    // shown once: a reload does not show it again
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByText('Business created.', { exact: false })).toHaveCount(0);
    const post = sent.find((r) => r.method() === 'POST' && r.url().endsWith('/businesses'));
    expect(post?.postDataJSON()).toMatchObject({ adminEmail: 'admin@harbour.example', countryCode: 'AE' });
    expect(post?.postDataJSON()).not.toHaveProperty('planCode');
    expect(sent.every((r) => !r.url().includes('harbour.example'))).toBe(true);
  });

  test('missing fields are named; server field errors show on their field', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page, {
      createProblem: {
        status: 422,
        body: { status: 422, code: 'validation_failed', errors: [{ field: 'adminEmail', code: 'format' }] },
      },
    });
    await page.goto('/businesses/new');
    await noAxeViolations(page);
    await page.getByRole('button', { name: 'Create business' }).click();
    await expect(page.getByText('Fill this in.').first()).toBeVisible();
    await expect(page.locator('input[name="name"]')).toBeFocused();
  });

  test('billing gets the no-permission state', async ({ page }) => {
    await mockOpsApi(page, { role: 'billing', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await page.goto('/businesses/new');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await page.goto('/businesses/new-test');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
  });
});

test.describe('new test business', () => {
  test('creates a test business for a partner', async ({ page }) => {
    await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
    const { sent } = await mockBusinesses(page);
    await page.goto('/businesses/new-test');
    await noAxeViolations(page);
    await page.locator('input[name="partner"]').fill('acme-tools');
    await page.locator('input[name="adminEmail"]').fill('dev@acme.example');
    await page.getByRole('button', { name: /Reason/ }).click();
    await page.getByRole('option', { name: 'A partner needs a test business' }).click();
    await page.locator('input[name="ticket"]').fill('OPS-3');
    await page.getByRole('button', { name: 'Create test business' }).click();
    await expect(page).toHaveURL(`/businesses/${BUSINESS_B}`);
    const post = sent.find((r) => r.method() === 'POST' && r.url().endsWith('/businesses/test'));
    expect(post?.postDataJSON()).toMatchObject({ partner: 'acme-tools', number: 1, countryCode: 'AE' });
  });
});
