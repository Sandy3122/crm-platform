// M16-07s: the production build reads as the development build. `vite build` compiles every message when it builds
// (build/messages.ts), because the production runtime has no ICU parser: without that, a plural or a name shows as raw
// "{count, plural, ...}" text. These specs run against the built app (vite preview on :4175), on four pages whose texts
// carry counts and names, and on the places a message hides: a page title, an aria-label, a toast-like heading, an
// error state. Written for the milestone close (needs `vite build` first, like sw.spec.ts). Synthetic data only.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { mockReports, RANGE } from './support/reports';
import { contact, id, json, mockApi, page1, serverError } from './support/synthetic';

const PREVIEW = 'http://localhost:4175';

/** No ICU syntax and no short id on the page: what a missing compiler would leave behind. */
async function expectNoRawMessage(page: Page): Promise<void> {
  const text = await page.locator('body').innerText();
  expect(text).not.toMatch(/\{\s*\w+\s*(,|\})/); // "{count, plural", "{name}"
  expect(text).not.toMatch(/\bplural\b|\bselect\b.*\bother\b/);
  const labels = await page.locator('[aria-label]').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') ?? ''));
  expect(labels.filter((l) => /[{}]/.test(l))).toEqual([]);
}

test.describe('the production build', () => {
  // lingui warns "Uncompiled message detected" for each message it had to leave as plain text: there must be none
  const warned = new WeakMap<Page, string[]>();
  test.beforeEach(({ page }) => {
    const lines: string[] = [];
    warned.set(page, lines);
    page.on('console', (m) => {
      if (/uncompiled message/i.test(m.text())) lines.push(m.text().slice(0, 120));
    });
  });
  test.afterEach(({ page }) => {
    expect(warned.get(page)).toEqual([]);
  });

  test('a list says how many are loaded, and the page title is a plain sentence', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': page1([contact(1), contact(2)]) });
    await page.goto(`${PREVIEW}/contacts`);
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
    await expect(page.getByText('2 loaded')).toBeVisible();
    await expect(page).toHaveTitle('Contacts · CRM Platform');
    await expectNoRawMessage(page);
  });

  test('a report table has counts and names in its labels and its caption', async ({ page }) => {
    await mockReports(page);
    await page.goto(`${PREVIEW}${RANGE}`);
    const table = page.getByRole('table', { name: 'Leads, bookings and attendance by Location and month' });
    await expect(table).toBeVisible();
    await expect(table.getByRole('button', { name: /^10 leads, Test Location Marina, Jan 2030/ })).toHaveText('10');
    await expectNoRawMessage(page);
  });

  test('a read that fails shows the designed error state in words', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': serverError });
    await page.goto(`${PREVIEW}/contacts`);
    await expect(page.locator('[data-state="error"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: /try again/i })).toBeVisible();
    await expectNoRawMessage(page);
  });

  test('a message with a count in a dialog heading: the plural is the right one', async ({ page }) => {
    await mockApi(page, {
      '/v1/contacts/:id': json(contact(1)),
      '/v1/contacts/:id/erasure': json({ erased_ids: [id('contact', 1), id('contact', 2)], review_record_ids: [] }, 202),
    });
    await page.goto(`${PREVIEW}/contacts/${id('contact', 1)}`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Erase contact' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Test Contact One · Mar 10, 1990 · Test Location Marina');
    await dialog.getByRole('button', { name: 'Erase contact' }).click();
    await expect(page.getByRole('heading', { name: '2 contacts erased', level: 2 })).toBeVisible();
    await expectNoRawMessage(page);
  });
});
