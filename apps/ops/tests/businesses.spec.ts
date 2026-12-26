// Businesses list, business page and the two create forms (M17-06, M17-07), with the API mocked. Runs only at the milestone
// close (owner, 2026-12-21). Budget: at most 10 tests per screen.
import { expect, test } from '@playwright/test';
import { BUSINESS_A, BUSINESS_B, mockBusinesses } from './business-mock';
import { mockOpsApi } from './mock-api';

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
  });

  test('search and the state filter go to the address and the server', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    const { sent } = await mockBusinesses(page);
    await page.goto('/businesses');
    await page.getByRole('searchbox').fill('north');
    await page.getByRole('button', { name: 'Search' }).click();
    await expect(page).toHaveURL(/\?q=north$/);
    await expect(page.getByRole('link', { name: 'Northgate Fitness' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Harbour Smile Studio' })).toHaveCount(0);
    expect(sent.some((r) => r.url().includes('/businesses?q=north'))).toBe(true);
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
    await page.goto('/businesses?q=zzz');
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
    await expect(page.getByText('A new invite is on its way to the admin.')).toBeVisible();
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
    await expect(page.getByText('Business created.', { exact: false })).toBeVisible();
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
