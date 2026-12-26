// M17-15: People in a real browser, with the ops API mocked at the network layer. Runs at the milestone close with the
// browser gate. What it guards: the address goes in a request body only (never the URL, the title or storage) and is
// cleared after the answer; a partial address is never sent; an action asks for a reason and a ticket; roles that may
// not open People see the no-permission state.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { mockOpsApi, STAFF_ADDRESS, STAFF_ID } from './mock-api';

/** One accessibility check per screen (light, left to right): no WCAG 2.2 AA violation. */
async function noAxeViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => v.id)).toEqual([]);
}

/** No reason is chosen for the operator: pick one from the list. */
async function chooseReason(scope: Page | ReturnType<Page['getByRole']>, page: Page, name = 'Locked out') {
  await scope.getByRole('button', { name: /Reason$/ }).click();
  await page.getByRole('option', { name }).click();
}

test.describe('people', () => {
  test('support finds a staff user by the full address; the address is kept nowhere', async ({ page }) => {
    const sent = await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
    await page.goto('/people');
    await page.getByLabel('Sign-in address').fill(STAFF_ADDRESS);
    await chooseReason(page, page);
    await page.getByLabel('Ticket').fill('ops-4101');
    await page.getByRole('button', { name: 'Find' }).click();

    // the heading echoes the typed address masked (memory only), and takes focus
    await expect(page.getByRole('heading', { name: 'Staff user f\u2022\u2022\u2022@harbour.example.test' })).toBeFocused();
    await expect(page.getByRole('cell', { name: 'Harbour Dental' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Billing clerk, Reports' })).toBeVisible();
    await expect(page.getByText(STAFF_ID)).toBeVisible();
    // cleared from the form, and nowhere else
    await expect(page.getByLabel('Sign-in address')).toHaveValue('');
    expect(page.url()).not.toContain('harbour');
    expect(await page.title()).not.toContain('harbour');
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    expect(stored).not.toContain('harbour');
    const lookup = sent.find((r) => r.url().endsWith('/staff-users/lookup'));
    expect(lookup?.url()).not.toContain('harbour');
    expect(lookup?.postDataJSON()).toEqual({ email: STAFF_ADDRESS, reason: 'locked_out', ticket: 'OPS-4101' });
    await noAxeViolations(page);
  });

  test('no reason is chosen for the operator: Find without one says so and focuses the list', async ({ page }) => {
    const sent = await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await page.goto('/people');
    await page.getByLabel('Sign-in address').fill(STAFF_ADDRESS);
    await page.getByLabel('Ticket').fill('OPS-1');
    await page.getByRole('button', { name: 'Find' }).click();
    await expect(page.getByText('Choose a reason.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Reason$/ })).toBeFocused();
    expect(sent.filter((r) => r.url().includes('/staff-users'))).toHaveLength(0);
  });

  test('a partial address is refused on the page and never sent', async ({ page }) => {
    const sent = await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await page.goto('/people');
    await page.getByLabel('Sign-in address').fill('front.desk');
    await page.getByLabel('Ticket').fill('OPS-1');
    await page.getByRole('button', { name: 'Find' }).click();
    await expect(page.getByText('Enter their full sign-in address, like', { exact: false })).toBeVisible();
    expect(sent.filter((r) => r.url().includes('/staff-users'))).toHaveLength(0);
  });

  test('an unknown address says so and the field is cleared', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await page.goto('/people');
    await page.getByLabel('Sign-in address').fill('nobody@harbour.example.test');
    await chooseReason(page, page);
    await page.getByLabel('Ticket').fill('OPS-2');
    await page.getByRole('button', { name: 'Find' }).click();
    await expect(page.getByRole('alert')).toContainText('No staff user or operator matches');
    await expect(page.getByLabel('Sign-in address')).toHaveValue('');
  });

  test('block sign-in asks for a reason and a ticket, then shows the block', async ({ page }) => {
    const sent = await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await page.goto('/people');
    await page.getByLabel('Sign-in address').fill(STAFF_ADDRESS);
    await chooseReason(page, page);
    await page.getByLabel('Ticket').fill('OPS-4101');
    await page.getByRole('button', { name: 'Find' }).click();
    await page.getByRole('button', { name: 'Block sign-in' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByRole('heading', { name: 'Block their sign-in?' })).toBeVisible();
    await expect(dialog.getByLabel('Ticket')).toHaveValue('OPS-4101');
    await chooseReason(dialog, page);
    await dialog.getByRole('button', { name: 'Block sign-in' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Sign-in blocked', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Allow sign-in' })).toBeVisible();
    const block = sent.find((r) => r.url().endsWith(`/staff-users/${STAFF_ID}/sign-in-block`));
    expect(block?.postDataJSON()).toEqual({ reason: 'locked_out', ticket: 'OPS-4101' });
  });

  test('billing sees the no-permission state', async ({ page }) => {
    await mockOpsApi(page, { role: 'billing', next: 'totp', signedIn: true });
    await page.goto('/people');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByLabel('Sign-in address')).toHaveCount(0);
  });
});
